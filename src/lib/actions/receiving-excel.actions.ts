"use server"

/**
 * 자재입고 엑셀 일괄 등록. 한 문서 = 같은 문서키의 행 = 한 발주에 대한 여러 품목·LOT 입고.
 *
 *  - 입고 처리는 화면의 자재입고(createReceivingInspection)를 **그대로 호출**한다 → 발주 상태·잔량·LOT 정책·재고·입고거래·감사로그가 같은 코드로 처리된다.
 *  - 각 줄의 요청 ID(requestId)는 (테넌트, 문서키, 줄 번호)에서 결정적으로 만든다(내용은 넣지 않는다 — Phase 6).
 *    같은 파일을 다시 올리면(응답 유실·중단 뒤 재시도) 이미 처리된 줄은 같은 결과로 건너뛰고 남은 줄만 이어서 처리한다 → 이중 입고가 생기지 않는다.
 *    일부 줄만 입고된 뒤 **수정한 파일을 같은 문서키로 다시 올려도** 이미 입고된 줄은 새 요청이 되지 않는다:
 *      · 이미 입고된 줄의 내용이 그대로면 건너뛰고, 실패했던 줄(수정 포함)만 처리한다.
 *      · 이미 입고된 줄의 내용(수량·LOT·창고 등)이 달라졌으면 문서 전체를 오류로 막고(어떤 줄도 처리하지 않음) 안내한다.
 *    새 문서키를 만들어 복구하지 않는다.
 *  - 입고는 줄마다 하나의 트랜잭션이다. 미리보기에서 줄 단위 검증(상태·잔량·LOT 정책·중복 LOT·창고)을 모두 마치므로 정상 문서는 끝까지 처리되지만,
 *    실행 중 다른 사용자가 같은 발주를 먼저 입고하는 경우처럼 중간에 실패하면 앞 줄은 입고된 채로 남고 그 사실과 "다시 올리면 남은 줄만 처리됨"을 안내한다.
 */
import { getErrorMessage } from "@/lib/utils"
import { createHash } from "node:crypto"
import { prisma } from "@/lib/db/prisma"
import { requireRole } from "@/lib/auth"
import { requireResourcePermission } from "@/lib/auth/role-permissions"
import { actionError, actionOk, type ActionResult } from "@/lib/errors/action-result"
import { UserError } from "@/lib/errors/user-error"
import { runImportDocument } from "@/lib/excel/import-runner.server"
import { assertWithinRemaining, validateReceivingQuantities } from "@/lib/receiving-quantity"
import { formatScaledQty, toScaledQty } from "@/lib/quantity-scale"
import { createReceivingInspection } from "@/lib/actions/receiving.actions"
import { computeReceivingRequestHash } from "@/lib/services/receiving-request.service"
import {
  IMPORT_MAX_DOCUMENTS,
  IMPORT_MAX_TEXT_LENGTH,
  cellText,
  checkImportLimits,
  groupByDocumentKey,
  hashContent,
  type RawImportRow,
  type RowIssue,
} from "@/lib/excel/import-engine"

const KIND = "MATERIAL_RECEIPT"

export type ReceiptImportLine = {
  rowNum: number
  itemCode: string
  itemName: string | null
  receivedQty: string | null
  acceptedQty: string | null
  rejectedQty: string | null
  warehouseCode: string
  lotNo: string
  /** 이미 처리된 줄(같은 요청 ID 로 입고됨) — 다시 처리하지 않는다 */
  done: boolean
  lotMode: "NONE" | "MANUAL" | "AUTO"
}
export type ReceiptImportDoc = {
  documentKey: string
  orderNo: string
  supplierName: string | null
  lines: ReceiptImportLine[]
  /** 사용자가 입력한 원본 값으로 만든 문서 해시(요청 ID·중복 판단의 기준). 기본값 채우기 전에 계산한다. */
  docHash: string
  status: "VALID" | "INVALID" | "DUPLICATE"
  issues: RowIssue[]
  existingOrderNo?: string | null
}
export type ReceiptImportPreview = {
  docs: ReceiptImportDoc[]
  fileIssues: RowIssue[]
  summary: { total: number; valid: number; invalid: number; duplicate: number; rowCount: number }
}
export type ReceiptOutcome = { documentKey: string; status: "CREATED" | "SKIPPED_DUPLICATE" | "FAILED" | "EXCLUDED"; orderNo?: string; message?: string }

function lineRequestId(tenantId: string, documentKey: string, lineIndex: number) {
  return "xl" + createHash("sha256").update(`${tenantId}|${KIND}|${documentKey}|${lineIndex}`).digest("hex").slice(0, 40)
}
function lineResultOf(line: { acceptedQty: string | null; rejectedQty: string | null }): "PASS" | "FAIL" | "CONDITIONAL" {
  const accepted = toScaledQty(line.acceptedQty ?? "0")
  const rejected = toScaledQty(line.rejectedQty ?? "0")
  return accepted === BigInt(0) ? "FAIL" : rejected > BigInt(0) ? "CONDITIONAL" : "PASS"
}
function docHashOf(orderNo: string, lines: ReceiptImportLine[]) {
  return hashContent({ orderNo, lines: lines.map((l) => [l.itemCode, l.receivedQty, l.acceptedQty, l.rejectedQty, l.warehouseCode, l.lotNo]) })
}

function parseQty(value: unknown): { ok: true; text: string | null } | { ok: false } {
  const text = cellText(value)
  if (text === "") return { ok: true, text: null }
  try {
    return { ok: true, text: formatScaledQty(toScaledQty(text)) }
  } catch {
    return { ok: false }
  }
}

async function validateDocuments(tenantId: string, rows: RawImportRow[]): Promise<ReceiptImportPreview> {
  const { groups, emptyKeyRows } = groupByDocumentKey(rows)
  const fileIssues: RowIssue[] = emptyKeyRows.map((rowNum) => ({ rowNum, column: "문서키", message: "문서키가 비어 있습니다. 같은 발주의 행은 같은 문서키를 입력해 주세요." }))
  if (groups.length > IMPORT_MAX_DOCUMENTS) fileIssues.push({ rowNum: 0, column: "파일", message: `한 번에 최대 ${IMPORT_MAX_DOCUMENTS}건의 문서까지 등록할 수 있습니다. (현재 ${groups.length}건)` })
  const target = groups.slice(0, IMPORT_MAX_DOCUMENTS)

  const orderNos = Array.from(new Set(target.flatMap((g) => g.rows.map((r) => cellText(r.row["발주번호"]).slice(0, IMPORT_MAX_TEXT_LENGTH)).filter(Boolean))))
  const orders = await prisma.purchaseOrder.findMany({
    where: { tenantId, orderNo: { in: orderNos } },
    select: {
      id: true, orderNo: true, status: true, siteId: true, supplier: { select: { name: true } },
      items: {
        select: {
          id: true, qty: true, receivedQty: true, itemId: true,
          item: { select: { code: true, name: true, uom: true, isLotTracked: true, lotNumberingType: true, manualLotPolicy: true } },
        },
      },
    },
  })
  const orderByNo = new Map(orders.map((o) => [o.orderNo, o]))
  const warehouses = await prisma.warehouse.findMany({ where: { tenantId }, select: { id: true, code: true, siteId: true } })
  const records = await prisma.excelImportRecord.findMany({ where: { tenantId, kind: KIND, documentKey: { in: target.map((g) => g.key) } } })
  const recordByKey = new Map(records.map((r) => [r.documentKey, r]))

  const cumulativeByPoItem = new Map<string, bigint>() // 파일 전체에서 같은 발주 품목에 입고하려는 누적 수량
  const lotSeen = new Map<string, string>() // `${itemCode}|${lotNo}` → 문서키

  const docs: ReceiptImportDoc[] = []
  for (const group of target) {
    const issues: RowIssue[] = []
    const first = group.rows[0]
    const orderNo = cellText(first.row["발주번호"]).slice(0, IMPORT_MAX_TEXT_LENGTH)
    const order = orderByNo.get(orderNo)
    if (!orderNo) issues.push({ rowNum: first.rowNum, column: "발주번호", message: "발주번호를 입력해 주세요." })
    else if (!order) issues.push({ rowNum: first.rowNum, column: "발주번호", message: `발주를 찾을 수 없습니다: ${orderNo}` })
    else if (order.orderNo.startsWith("OS-")) issues.push({ rowNum: first.rowNum, column: "발주번호", message: "외주발주는 자재입고 엑셀로 등록할 수 없습니다. 외주입고 화면을 사용해 주세요." })
    else if (order.status !== "ORDERED" && order.status !== "PARTIAL_RECEIVED") issues.push({ rowNum: first.rowNum, column: "발주번호", message: `입고할 수 없는 발주 상태입니다(발주완료·부분입고만 가능): ${orderNo}` })
    const usable = !!order && !order.orderNo.startsWith("OS-") && (order.status === "ORDERED" || order.status === "PARTIAL_RECEIVED")

    const lines: ReceiptImportLine[] = []
    // 먼저 줄을 읽고 요청 ID 를 만들어 이미 처리된 줄을 구분한다
    const parsed: Array<{ rowNum: number; row: RawImportRow; line: ReceiptImportLine }> = []
    for (const { rowNum, row } of group.rows) {
      const received = parseQty(row["입고수량"])
      const accepted = parseQty(row["합격수량"])
      const rejected = parseQty(row["불합격수량"])
      const line: ReceiptImportLine = {
        rowNum,
        itemCode: cellText(row["품목코드"]).slice(0, IMPORT_MAX_TEXT_LENGTH),
        itemName: null,
        receivedQty: received.ok ? received.text : null,
        acceptedQty: accepted.ok ? accepted.text : null,
        rejectedQty: rejected.ok ? rejected.text : null,
        warehouseCode: cellText(row["창고코드"]).slice(0, IMPORT_MAX_TEXT_LENGTH),
        lotNo: cellText(row["LOT번호"]).slice(0, IMPORT_MAX_TEXT_LENGTH),
        done: false,
        lotMode: "NONE",
      }
      if (cellText(row["발주번호"]) !== orderNo) issues.push({ rowNum, column: "발주번호", message: "같은 문서키의 행은 발주번호가 같아야 합니다." })
      if (!received.ok) issues.push({ rowNum, column: "입고수량", message: "입고수량은 0 이상의 숫자(소수 6자리 이내)로 입력해 주세요." })
      if (!accepted.ok) issues.push({ rowNum, column: "합격수량", message: "합격수량은 0 이상의 숫자(소수 6자리 이내)로 입력해 주세요." })
      if (!rejected.ok) issues.push({ rowNum, column: "불합격수량", message: "불합격수량은 0 이상의 숫자(소수 6자리 이내)로 입력해 주세요." })
      lines.push(line)
      parsed.push({ rowNum, row, line })
    }

    const docHash = docHashOf(orderNo, lines)
    // 합격/불합격 기본값(합격 = 입고수량, 불합격 = 입고 - 합격)은 해시 계산 뒤에, 이미 처리된 줄 포함 모든 줄에 채운다(재실행 때 같은 수량으로 보내기 위해)
    for (const l of lines) {
      if (l.receivedQty === null) continue
      const rec = toScaledQty(l.receivedQty)
      try {
        if (l.acceptedQty === null) l.acceptedQty = l.rejectedQty === null ? l.receivedQty : formatScaledQty(rec - toScaledQty(l.rejectedQty))
        if (l.rejectedQty === null) l.rejectedQty = formatScaledQty(rec - toScaledQty(l.acceptedQty))
      } catch { /* 형식 오류는 아래 줄별 검증에서 알린다 */ }
    }
    // 이미 입고된 줄(같은 요청 ID)은 다시 검증·처리하지 않는다
    const requestIds = lines.map((_, i) => lineRequestId(tenantId, group.key, i))
    const doneRows = await prisma.receivingRequest.findMany({ where: { tenantId, requestId: { in: requestIds } }, select: { requestId: true, requestHash: true } })
    const doneByRequestId = new Map(doneRows.map((r) => [r.requestId, r.requestHash]))
    lines.forEach((l, i) => { l.done = doneByRequestId.has(requestIds[i]) })

    // 이미 입고된 줄이 수정되었는지 확인한다(요청 해시 = 처리 당시 내용). 달라졌으면 문서 전체를 막는다.
    let processedChanged = false
    if (usable && order) {
      for (let i = 0; i < lines.length; i++) {
        const l = lines[i]
        if (!l.done) continue
        const rowNum = parsed[i].rowNum
        const candidates = order.items.filter((p) => p.item.code === l.itemCode)
        const wh = warehouses.find((w) => w.code === l.warehouseCode && w.siteId === order.siteId)
        let changed = candidates.length !== 1 || !wh || l.receivedQty === null
        if (!changed) {
          try {
            const q = validateReceivingQuantities({ receivedQty: l.receivedQty, acceptedQty: l.acceptedQty, rejectedQty: l.rejectedQty })
            const expected = computeReceivingRequestHash({
              purchaseOrderId: order.id, purchaseOrderItemId: candidates[0].id, warehouseId: wh!.id,
              receivedQty: formatScaledQty(q.received), acceptedQty: formatScaledQty(q.accepted), rejectedQty: formatScaledQty(q.rejected),
              result: lineResultOf(l), note: `엑셀 일괄 등록 (${group.key})`, lotNo: l.lotNo.trim(), lotReservationId: "", inspectorId: "",
            })
            changed = expected !== doneByRequestId.get(requestIds[i])
          } catch { changed = true }
        }
        if (changed) {
          processedChanged = true
          issues.push({ rowNum, column: "문서키", message: `${rowNum}행은 이미 입고된 줄인데 내용(품목·수량·LOT·창고)이 달라졌습니다. 이미 입고된 줄은 수정할 수 없습니다. 수정하지 않은 원래 내용으로 올리거나, 추가 입고는 새 문서키로 올려 주세요.` })
        }
      }
    }

    for (const { rowNum, line } of parsed) {
      if (line.done || !usable || !order) continue
      if (!line.itemCode) { issues.push({ rowNum, column: "품목코드", message: "품목코드를 입력해 주세요." }); continue }
      const candidates = order.items.filter((i) => i.item.code === line.itemCode)
      if (candidates.length === 0) { issues.push({ rowNum, column: "품목코드", message: `이 발주에 없는 품목입니다: ${line.itemCode}` }); continue }
      if (candidates.length > 1) { issues.push({ rowNum, column: "품목코드", message: `이 발주에 같은 품목이 여러 줄이라 엑셀로 특정할 수 없습니다. 화면에서 입고해 주세요: ${line.itemCode}` }); continue }
      const poItem = candidates[0]
      line.itemName = poItem.item.name
      if (line.receivedQty === null) { issues.push({ rowNum, column: "입고수량", message: "입고수량을 입력해 주세요." }); continue }
      // 합격/불합격 기본값: 합격 = 입고수량, 불합격 = 입고 - 합격
      const receivedScaled = toScaledQty(line.receivedQty)
      if (line.acceptedQty === null) line.acceptedQty = line.rejectedQty === null ? line.receivedQty : formatScaledQty(receivedScaled - toScaledQty(line.rejectedQty))
      if (line.rejectedQty === null) line.rejectedQty = formatScaledQty(receivedScaled - toScaledQty(line.acceptedQty))
      try {
        validateReceivingQuantities({ receivedQty: line.receivedQty, acceptedQty: line.acceptedQty, rejectedQty: line.rejectedQty })
        const cumulative = (cumulativeByPoItem.get(poItem.id) ?? BigInt(0)) + receivedScaled
        assertWithinRemaining(cumulative, poItem.qty, poItem.receivedQty, poItem.item.uom)
        cumulativeByPoItem.set(poItem.id, cumulative)
      } catch (e) {
        issues.push({ rowNum, column: "입고수량", message: getErrorMessage(e) })
        continue
      }
      const wh = warehouses.find((w) => w.code === line.warehouseCode && w.siteId === order.siteId)
      if (!line.warehouseCode) issues.push({ rowNum, column: "창고코드", message: "창고코드를 입력해 주세요." })
      else if (!wh) issues.push({ rowNum, column: "창고코드", message: `발주 사업장에 없는 창고입니다: ${line.warehouseCode}` })

      // LOT 정책(화면 입고와 같은 규칙)
      const it = poItem.item
      if (!it.isLotTracked) {
        if (line.lotNo) issues.push({ rowNum, column: "LOT번호", message: "LOT를 관리하지 않는 품목입니다. LOT번호를 비워 주세요." })
        line.lotMode = "NONE"
      } else if (line.lotNo) {
        line.lotMode = "MANUAL"
        const policy = it.manualLotPolicy ?? "ALLOWED"
        if (policy === "DISABLED") issues.push({ rowNum, column: "LOT번호", message: "LOT번호를 직접 입력할 수 없는 품목입니다(자동 채번). LOT번호를 비워 주세요." })
        const key = `${line.itemCode}|${line.lotNo}`
        if (lotSeen.has(key)) issues.push({ rowNum, column: "LOT번호", message: `이 파일에서 같은 LOT가 중복됩니다: ${line.lotNo}${lotSeen.get(key) !== group.key ? ` (문서 ${lotSeen.get(key)})` : ""}` })
        else lotSeen.set(key, group.key)
        const existing = await prisma.lot.findFirst({ where: { tenantId, lotNo: line.lotNo }, select: { itemId: true } })
        if (existing) issues.push({ rowNum, column: "LOT번호", message: existing.itemId === poItem.itemId ? `이미 등록된 LOT번호입니다: ${line.lotNo}` : `다른 품목에서 이미 사용 중인 LOT번호입니다: ${line.lotNo}` })
      } else {
        line.lotMode = "AUTO"
        if ((it.lotNumberingType ?? "DEFAULT") === "MANUAL" || (it.manualLotPolicy ?? "ALLOWED") === "REQUIRED") {
          issues.push({ rowNum, column: "LOT번호", message: "LOT번호를 직접 입력해야 하는 품목입니다." })
        }
      }
    }

    const doc: ReceiptImportDoc = {
      documentKey: group.key, orderNo, supplierName: order?.supplier.name ?? null, lines, docHash,
      status: issues.length > 0 ? "INVALID" : "VALID", issues,
    }
    // 모든 줄이 이미 입고된 문서(마지막 입고로 발주가 입고완료가 된 경우 포함)는 오류가 아니라 '이미 등록'이다
    if (lines.length > 0 && lines.every((l) => l.done) && !processedChanged) {
      issues.length = 0
      doc.status = "DUPLICATE"
    }
    const record = recordByKey.get(group.key)
    if (record && record.contentHash !== hashContent({ docHash })) {
      // 문서키는 같지만 내용이 다르다 → 다른 문서로 처리하지 않는다
      doc.status = "INVALID"
      doc.issues.push({ rowNum: first.rowNum, column: "문서키", message: `이 문서키는 이미 다른 내용으로 처리되었습니다. 새 문서키를 사용해 주세요.` })
    } else if (record?.status === "DONE" && doc.status === "VALID") {
      doc.status = "DUPLICATE"
      doc.existingOrderNo = record.entityNo
    }
    docs.push(doc)
  }
  return {
    docs,
    fileIssues,
    summary: {
      total: docs.length,
      valid: docs.filter((d) => d.status === "VALID").length,
      invalid: docs.filter((d) => d.status === "INVALID").length + (fileIssues.length > 0 && docs.length === 0 ? 1 : 0),
      duplicate: docs.filter((d) => d.status === "DUPLICATE").length,
      rowCount: rows.length,
    },
  }
}

export async function previewReceiptImport(rows: RawImportRow[]): Promise<ActionResult<ReceiptImportPreview>> {
  try {
    await requireResourcePermission("PURCHASE_ORDER", "CREATE")
    const actor = await requireRole("OPERATOR")
    const limit = checkImportLimits(rows)
    if (limit) throw new UserError(limit, "IMPORT_LIMIT")
    return actionOk(await validateDocuments(actor.tenantId, rows))
  } catch (e) {
    return actionError(e, "엑셀 파일을 검증하지 못했습니다. 파일 형식을 확인해 주세요.", "previewReceiptImport")
  }
}

export async function importReceipts(input: { rows: RawImportRow[]; acceptPartial?: boolean }): Promise<ActionResult<{ outcomes: ReceiptOutcome[]; created: number; skipped: number; failed: number }>> {
  try {
    await requireResourcePermission("PURCHASE_ORDER", "CREATE")
    const actor = await requireRole("OPERATOR")
    const tenantId = actor.tenantId
    const limit = checkImportLimits(input.rows)
    if (limit) throw new UserError(limit, "IMPORT_LIMIT")
    const preview = await validateDocuments(tenantId, input.rows)
    if ((preview.summary.invalid > 0 || preview.fileIssues.length > 0) && !input.acceptPartial) {
      throw new UserError("오류가 있는 문서가 있어 등록하지 않았습니다. 오류를 수정하거나 '정상 문서만 등록'을 확인해 주세요.", "IMPORT_HAS_ERRORS")
    }
    const outcomes: ReceiptOutcome[] = []
    for (const doc of preview.docs) {
      if (doc.status === "INVALID") {
        outcomes.push({ documentKey: doc.documentKey, status: "EXCLUDED", message: doc.issues.map((i) => `${i.rowNum}행 ${i.column}: ${i.message}`).slice(0, 3).join(" / ") })
        continue
      }
      if (doc.status === "DUPLICATE") {
        outcomes.push({ documentKey: doc.documentKey, status: "SKIPPED_DUPLICATE", orderNo: doc.orderNo, message: "이미 등록된 문서입니다." })
        continue
      }
      const docHash = doc.docHash
      const run = await runImportDocument({
        tenantId, kind: KIND, documentKey: doc.documentKey, contentHash: hashContent({ docHash }),
        actor: { profileId: actor.profileId, name: actor.name }, strategy: "IDEMPOTENT_RERUN",
        execute: async () => {
          const order = await prisma.purchaseOrder.findFirstOrThrow({ where: { tenantId, orderNo: doc.orderNo }, select: { id: true, siteId: true, orderNo: true, items: { select: { id: true, item: { select: { code: true } } } } } })
          const warehouses = await prisma.warehouse.findMany({ where: { tenantId, siteId: order.siteId }, select: { id: true, code: true } })
          let processed = 0
          for (let i = 0; i < doc.lines.length; i++) {
            const line = doc.lines[i]
            const poItem = order.items.find((p) => p.item.code === line.itemCode)
            const wh = warehouses.find((w) => w.code === line.warehouseCode)
            if (!poItem || !wh) throw new UserError(`${line.rowNum}행: 발주 품목 또는 창고를 찾을 수 없습니다.`)
            const result = await createReceivingInspection({
              requestId: lineRequestId(tenantId, doc.documentKey, i),
              purchaseOrderItemId: poItem.id,
              purchaseOrderId: order.id,
              warehouseId: wh.id,
              siteId: order.siteId,
              receivedQty: line.receivedQty ?? "0",
              acceptedQty: line.acceptedQty ?? "0",
              rejectedQty: line.rejectedQty ?? "0",
              result: lineResultOf(line),
              lotNo: line.lotNo || undefined,
              note: `엑셀 일괄 등록 (${doc.documentKey})`,
            })
            if (!result.success) {
              throw new UserError(
                `${line.rowNum}행 입고 실패: ${result.message}` +
                (processed > 0 || doc.lines.slice(0, i).some((l) => l.done) ? " 앞의 줄은 이미 입고되었습니다. 문제를 해결한 뒤 같은 파일을 다시 올리면 남은 줄만 처리합니다." : ""),
              )
            }
            processed++
          }
          return { entityId: order.id, entityNo: order.orderNo }
        },
      })
      if (run.status === "CREATED" || run.status === "RECOVERED") outcomes.push({ documentKey: doc.documentKey, status: "CREATED", orderNo: run.entityNo ?? doc.orderNo, message: run.status === "RECOVERED" ? run.message : undefined })
      else if (run.status === "SKIPPED_DUPLICATE") outcomes.push({ documentKey: doc.documentKey, status: "SKIPPED_DUPLICATE", orderNo: run.entityNo ?? doc.orderNo, message: run.message })
      else outcomes.push({ documentKey: doc.documentKey, status: "FAILED", message: run.message })
    }
    return actionOk({
      outcomes,
      created: outcomes.filter((o) => o.status === "CREATED").length,
      skipped: outcomes.filter((o) => o.status === "SKIPPED_DUPLICATE").length,
      failed: outcomes.filter((o) => o.status === "FAILED").length,
    })
  } catch (e) {
    return actionError(e, "자재입고를 일괄 등록하지 못했습니다. 잠시 후 다시 시도해 주세요.", "importReceipts")
  }
}
