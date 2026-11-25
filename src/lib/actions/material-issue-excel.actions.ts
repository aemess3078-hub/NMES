"use server"

/**
 * 자재출고 엑셀 일괄 등록. 한 문서 = 같은 문서키의 행 = 한 작업지시에 대한 출고.
 *
 *  - 출고는 화면의 자재출고(issueMaterialsForWorkOrder)를 **그대로 호출**한다. 그 함수가 한 작업지시 출고를 한 트랜잭션으로 처리하므로
 *    LOT 한 줄이라도 실패하면 문서 전체가 롤백된다(BOM 구성품·필요량·LOT 적격성·재고 부족·이중 출고·재공 연결 검증도 같은 코드).
 *  - LOT 관리 품목은 **LOT번호와 창고를 엑셀에 지정**해야 한다. 자동으로 FIFO 출고하지 않는다.
 *    LOT를 비우면 오류로 알리되 FIFO 기준 "제안"(LOT·가용수량)만 보여 준다. 사용자가 확인해 파일을 고쳐 올려야 출고된다.
 *    같은 자재의 여러 LOT 는 같은 문서키 안에 여러 행으로 입력하면 다중 LOT 분할 출고가 된다.
 *  - 요청 ID 는 (테넌트, 문서키, 내용)에서 결정적으로 만든다 → 응답 유실·중단 뒤 같은 파일을 다시 올려도 이미 출고된 문서는 다시 출고하지 않는다.
 *    미리보기는 이미 처리된 문서(출고 원장의 요청 ID)를 먼저 알아보고 "이미 등록"으로 표시한다.
 */
import { createHash } from "node:crypto"
import { prisma } from "@/lib/db/prisma"
import { requireRole } from "@/lib/auth"
import { requireResourcePermission } from "@/lib/auth/role-permissions"
import { actionError, actionOk, type ActionResult } from "@/lib/errors/action-result"
import { UserError } from "@/lib/errors/user-error"
import { runImportDocument } from "@/lib/excel/import-runner.server"
import { issueMaterialsForWorkOrder } from "@/lib/actions/material-issue.actions"
import { evaluateLotIssueEligibility, lotIssueBlockedMessage } from "@/lib/material-issue/lot-eligibility"
import {
  findIssueQuantityViolation,
  issueQuantityViolationMessage,
  issueRequestTxPrefix,
  netIssuedScaledByItem,
  requiredScaledByItem,
  toScaledQuantity,
} from "@/lib/material-issue/issue-quantity"
import { formatScaledQty } from "@/lib/quantity-scale"
import {
  IMPORT_MAX_DOCUMENTS,
  IMPORT_MAX_TEXT_LENGTH,
  cellText,
  checkImportLimits,
  groupByDocumentKey,
  hashContent,
  parsePositiveQty,
  type RawImportRow,
  type RowIssue,
} from "@/lib/excel/import-engine"

const KIND = "MATERIAL_ISSUE"

export type IssueImportLine = {
  rowNum: number
  itemCode: string
  itemName: string | null
  warehouseCode: string
  lotNo: string
  qty: number | null
  /** 출고 직전 해당 LOT·창고의 가용수량(미리보기 시점) */
  availableQty: number | null
}
export type IssueImportDoc = {
  documentKey: string
  orderNo: string
  lines: IssueImportLine[]
  docHash: string
  status: "VALID" | "INVALID" | "DUPLICATE"
  issues: RowIssue[]
  existingOrderNo?: string | null
}
export type IssueImportPreview = {
  docs: IssueImportDoc[]
  fileIssues: RowIssue[]
  summary: { total: number; valid: number; invalid: number; duplicate: number; rowCount: number }
}
export type IssueOutcome = { documentKey: string; status: "CREATED" | "SKIPPED_DUPLICATE" | "FAILED" | "EXCLUDED"; orderNo?: string; message?: string }

function requestIdOf(tenantId: string, documentKey: string, docHash: string) {
  return "xli" + createHash("sha256").update(`${tenantId}|${KIND}|${documentKey}|${docHash}`).digest("hex").slice(0, 40)
}

async function validateDocuments(tenantId: string, rows: RawImportRow[]): Promise<IssueImportPreview> {
  const { groups, emptyKeyRows } = groupByDocumentKey(rows)
  const fileIssues: RowIssue[] = emptyKeyRows.map((rowNum) => ({ rowNum, column: "문서키", message: "문서키가 비어 있습니다. 같은 작업지시의 행은 같은 문서키를 입력해 주세요." }))
  if (groups.length > IMPORT_MAX_DOCUMENTS) fileIssues.push({ rowNum: 0, column: "파일", message: `한 번에 최대 ${IMPORT_MAX_DOCUMENTS}건의 문서까지 등록할 수 있습니다. (현재 ${groups.length}건)` })
  const target = groups.slice(0, IMPORT_MAX_DOCUMENTS)

  const orderNos = Array.from(new Set(target.flatMap((g) => g.rows.map((r) => cellText(r.row["작업지시번호"]).slice(0, IMPORT_MAX_TEXT_LENGTH)).filter(Boolean))))
  const workOrders = await prisma.workOrder.findMany({
    where: { tenantId, orderNo: { in: orderNos } },
    select: { id: true, orderNo: true, siteId: true, status: true, plannedQty: true, bom: { select: { bomItems: { select: { componentItemId: true, qtyPer: true, scrapRate: true } } } } },
  })
  const woByNo = new Map(workOrders.map((w) => [w.orderNo, w]))
  const warehouses = await prisma.warehouse.findMany({ where: { tenantId }, select: { id: true, code: true, siteId: true } })
  const records = await prisma.excelImportRecord.findMany({ where: { tenantId, kind: KIND, documentKey: { in: target.map((g) => g.key) } } })
  const recordByKey = new Map(records.map((r) => [r.documentKey, r]))

  const requestedAcrossFile = new Map<string, bigint>() // `${woId}|${itemId}` → 이 파일의 누적 출고 요청(같은 작업지시를 여러 문서가 쓸 때)
  const stockClaimed = new Map<string, bigint>() // `${itemId}|${lotId}|${warehouseId}` → 이 파일의 누적 출고 요청

  const docs: IssueImportDoc[] = []
  for (const group of target) {
    const snapStock = new Map(stockClaimed)
    const snapRequested = new Map(requestedAcrossFile)
    const issues: RowIssue[] = []
    const first = group.rows[0]
    const orderNo = cellText(first.row["작업지시번호"]).slice(0, IMPORT_MAX_TEXT_LENGTH)
    const wo = woByNo.get(orderNo)
    const lines: IssueImportLine[] = group.rows.map(({ rowNum, row }) => ({
      rowNum,
      itemCode: cellText(row["자재코드"]).slice(0, IMPORT_MAX_TEXT_LENGTH),
      itemName: null,
      warehouseCode: cellText(row["창고코드"]).slice(0, IMPORT_MAX_TEXT_LENGTH),
      lotNo: cellText(row["LOT번호"]).slice(0, IMPORT_MAX_TEXT_LENGTH),
      qty: parsePositiveQty(row["출고수량"]),
      availableQty: null,
    }))
    const docHash = hashContent({ orderNo, lines: lines.map((l) => [l.itemCode, l.warehouseCode, l.lotNo, l.qty]) })
    const doc: IssueImportDoc = { documentKey: group.key, orderNo, lines, docHash, status: "VALID", issues }

    // 이미 처리된 문서(요청 ID 가 출고 원장에 있음)는 재고가 줄어든 상태에서 다시 검증하지 않는다
    const requestId = requestIdOf(tenantId, group.key, docHash)
    const processed = await prisma.inventoryTransaction.findFirst({ where: { tenantId, txNo: { startsWith: issueRequestTxPrefix(requestId) } }, select: { id: true } })
    const record = recordByKey.get(group.key)
    if (processed) {
      doc.status = "DUPLICATE"
      doc.existingOrderNo = orderNo
      docs.push(doc)
      continue
    }
    if (record && record.contentHash !== docHash) {
      issues.push({ rowNum: first.rowNum, column: "문서키", message: "이 문서키는 이미 다른 내용으로 처리되었습니다. 새 문서키를 사용해 주세요." })
    }

    if (!orderNo) issues.push({ rowNum: first.rowNum, column: "작업지시번호", message: "작업지시번호를 입력해 주세요." })
    else if (!wo) issues.push({ rowNum: first.rowNum, column: "작업지시번호", message: `작업지시를 찾을 수 없습니다: ${orderNo}` })
    else if (wo.status !== "RELEASED" && wo.status !== "IN_PROGRESS") issues.push({ rowNum: first.rowNum, column: "작업지시번호", message: `출고 가능한 상태(발행·진행중)의 작업지시가 아닙니다: ${orderNo}` })

    if (wo && (wo.status === "RELEASED" || wo.status === "IN_PROGRESS")) {
      const bomIds = new Set(wo.bom.bomItems.map((b) => b.componentItemId))
      const codes = Array.from(new Set(lines.map((l) => l.itemCode).filter(Boolean)))
      const items = await prisma.item.findMany({ where: { tenantId, code: { in: codes } }, select: { id: true, code: true, name: true, isLotTracked: true } })
      const itemByCode = new Map(items.map((i) => [i.code, i]))
      const requestedByItem = new Map<string, bigint>()
      const lotKeysInDoc = new Set<string>()
      for (const line of lines) {
        const { rowNum } = line
        const raw = group.rows.find((r) => r.rowNum === rowNum)!.row
        if (cellText(raw["작업지시번호"]) !== orderNo) issues.push({ rowNum, column: "작업지시번호", message: "같은 문서키의 행은 작업지시번호가 같아야 합니다." })
        if (!line.itemCode) { issues.push({ rowNum, column: "자재코드", message: "자재코드를 입력해 주세요." }); continue }
        if (line.qty === null) { issues.push({ rowNum, column: "출고수량", message: "출고수량은 0보다 큰 숫자(소수 6자리 이내)로 입력해 주세요." }); continue }
        const item = itemByCode.get(line.itemCode)
        if (!item) { issues.push({ rowNum, column: "자재코드", message: `등록되지 않은 자재입니다: ${line.itemCode}` }); continue }
        line.itemName = item.name
        if (!bomIds.has(item.id)) { issues.push({ rowNum, column: "자재코드", message: `이 작업지시의 BOM 구성품이 아닙니다: ${line.itemCode}` }); continue }
        const wh = warehouses.find((w) => w.code === line.warehouseCode && w.siteId === wo.siteId)
        if (!line.warehouseCode) { issues.push({ rowNum, column: "창고코드", message: "창고코드를 입력해 주세요." }); continue }
        if (!wh) { issues.push({ rowNum, column: "창고코드", message: `작업지시 사업장에 없는 창고입니다: ${line.warehouseCode}` }); continue }
        const qtyScaled = toScaledQuantity(line.qty)
        if (qtyScaled === null) { issues.push({ rowNum, column: "출고수량", message: "출고수량이 올바르지 않습니다." }); continue }

        let lotId: string | null = null
        if (item.isLotTracked) {
          if (!line.lotNo) {
            // 자동 FIFO 출고는 하지 않는다. FIFO 기준 제안만 보여 준다.
            const proposal = await prisma.inventoryBalance.findMany({
              where: { tenantId, itemId: item.id, warehouseId: wh.id, lotId: { not: null }, qtyAvailable: { gt: 0 } },
              include: { lot: { select: { lotNo: true, status: true, expiryDate: true, createdAt: true } } },
              orderBy: { lot: { createdAt: "asc" } },
              take: 10,
            })
            const eligible = proposal.filter((b) => b.lot && evaluateLotIssueEligibility(b.lot).eligible).slice(0, 3)
            issues.push({
              rowNum, column: "LOT번호",
              message: `LOT 관리 품목은 LOT번호를 지정해야 합니다(자동 FIFO 출고 안 함).${eligible.length ? ` FIFO 기준 제안: ${eligible.map((b) => `${b.lot!.lotNo}(가용 ${Number(b.qtyAvailable)})`).join(", ")}` : " 이 창고에 출고 가능한 LOT가 없습니다."}`,
            })
            continue
          }
          const lot = await prisma.lot.findFirst({ where: { tenantId, itemId: item.id, lotNo: line.lotNo }, select: { id: true, lotNo: true, status: true, expiryDate: true } })
          if (!lot) { issues.push({ rowNum, column: "LOT번호", message: `이 자재의 LOT를 찾을 수 없습니다: ${line.lotNo}` }); continue }
          const eligibility = evaluateLotIssueEligibility(lot)
          if (!eligibility.eligible) { issues.push({ rowNum, column: "LOT번호", message: lotIssueBlockedMessage(lot.lotNo, eligibility) }); continue }
          lotId = lot.id
        } else if (line.lotNo) {
          issues.push({ rowNum, column: "LOT번호", message: "LOT를 관리하지 않는 자재입니다. LOT번호를 비워 주세요." })
          continue
        }

        const lotKey = `${item.id}|${lotId ?? ""}|${wh.id}`
        if (lotKeysInDoc.has(lotKey)) { issues.push({ rowNum, column: "LOT번호", message: "같은 자재·LOT·창고가 문서 안에 중복됩니다. 한 줄로 합쳐 주세요." }); continue }
        lotKeysInDoc.add(lotKey)

        const balance = await prisma.inventoryBalance.findFirst({ where: { tenantId, itemId: item.id, warehouseId: wh.id, lotId }, select: { qtyAvailable: true } })
        const available = balance ? toScaledQuantity(String(balance.qtyAvailable)) ?? BigInt(0) : BigInt(0)
        line.availableQty = Number(formatScaledQty(available))
        const claimedBefore = stockClaimed.get(lotKey) ?? BigInt(0)
        if (claimedBefore + qtyScaled > available) {
          issues.push({ rowNum, column: "출고수량", message: `가용재고가 부족합니다. ${line.lotNo ? `LOT ${line.lotNo} ` : ""}가용 ${formatScaledQty(available)}${claimedBefore > BigInt(0) ? `, 이 파일의 앞선 문서가 ${formatScaledQty(claimedBefore)} 사용` : ""}` })
          continue
        }
        stockClaimed.set(lotKey, claimedBefore + qtyScaled)
        requestedByItem.set(item.id, (requestedByItem.get(item.id) ?? BigInt(0)) + qtyScaled)
      }

      // 필요량 초과(누적·다른 문서 포함) — 서버 출고와 같은 계산
      if (requestedByItem.size > 0) {
        const ledger = await prisma.inventoryTransaction.findMany({
          where: { tenantId, refType: "WORK_ORDER", refId: wo.id, itemId: { in: Array.from(requestedByItem.keys()) }, txType: { in: ["ISSUE", "RETURN"] } },
          select: { itemId: true, txType: true, qty: true },
        })
        const issuedNet = netIssuedScaledByItem(ledger)
        const withFile = new Map<string, bigint>()
        for (const [itemId, qty] of Array.from(requestedByItem.entries())) {
          const k = `${wo.id}|${itemId}`
          withFile.set(itemId, (requestedAcrossFile.get(k) ?? BigInt(0)) + qty)
        }
        const violation = findIssueQuantityViolation(withFile, requiredScaledByItem(wo.bom.bomItems, wo.plannedQty), issuedNet)
        if (violation) {
          const code = items.find((i) => i.id === violation.itemId)?.code ?? violation.itemId
          issues.push({ rowNum: first.rowNum, column: "출고수량", message: issueQuantityViolationMessage(code, violation) })
        } else if (issues.length === 0) {
          for (const [itemId, qty] of Array.from(requestedByItem.entries())) {
            const k = `${wo.id}|${itemId}`
            requestedAcrossFile.set(k, (requestedAcrossFile.get(k) ?? BigInt(0)) + qty)
          }
        }
      }
    }
    // 오류가 난 문서가 차지한 재고 선점은 되돌린다(다음 문서가 쓸 수 있게)
    if (issues.length > 0) {
      stockClaimed.clear(); snapStock.forEach((v, k) => stockClaimed.set(k, v))
      requestedAcrossFile.clear(); snapRequested.forEach((v, k) => requestedAcrossFile.set(k, v))
    }
    doc.status = issues.length > 0 ? "INVALID" : "VALID"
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

export async function previewIssueImport(rows: RawImportRow[]): Promise<ActionResult<IssueImportPreview>> {
  try {
    await requireResourcePermission("PURCHASE_ORDER", "CREATE")
    const actor = await requireRole("OPERATOR")
    const limit = checkImportLimits(rows)
    if (limit) throw new UserError(limit, "IMPORT_LIMIT")
    return actionOk(await validateDocuments(actor.tenantId, rows))
  } catch (e) {
    return actionError(e, "엑셀 파일을 검증하지 못했습니다. 파일 형식을 확인해 주세요.", "previewIssueImport")
  }
}

export async function importIssues(input: { rows: RawImportRow[]; acceptPartial?: boolean }): Promise<ActionResult<{ outcomes: IssueOutcome[]; created: number; skipped: number; failed: number }>> {
  try {
    await requireResourcePermission("PURCHASE_ORDER", "CREATE")
    const actor = await requireRole("OPERATOR")
    const tenantId = actor.tenantId
    const limit = checkImportLimits(input.rows)
    if (limit) throw new UserError(limit, "IMPORT_LIMIT")
    // 사용자가 확인한 미리보기 이후 서버가 다시 검증한다(재고·상태가 바뀌었을 수 있다)
    const preview = await validateDocuments(tenantId, input.rows)
    if ((preview.summary.invalid > 0 || preview.fileIssues.length > 0) && !input.acceptPartial) {
      throw new UserError("오류가 있는 문서가 있어 등록하지 않았습니다. 오류를 수정하거나 '정상 문서만 등록'을 확인해 주세요.", "IMPORT_HAS_ERRORS")
    }
    const outcomes: IssueOutcome[] = []
    for (const doc of preview.docs) {
      if (doc.status === "INVALID") {
        outcomes.push({ documentKey: doc.documentKey, status: "EXCLUDED", message: doc.issues.map((i) => `${i.rowNum}행 ${i.column}: ${i.message}`).slice(0, 3).join(" / ") })
        continue
      }
      if (doc.status === "DUPLICATE") {
        outcomes.push({ documentKey: doc.documentKey, status: "SKIPPED_DUPLICATE", orderNo: doc.orderNo, message: "이미 등록된 문서입니다." })
        continue
      }
      const requestId = requestIdOf(tenantId, doc.documentKey, doc.docHash)
      const run = await runImportDocument({
        tenantId, kind: KIND, documentKey: doc.documentKey, contentHash: doc.docHash,
        actor: { profileId: actor.profileId, name: actor.name }, strategy: "IDEMPOTENT_RERUN",
        execute: async () => {
          const wo = await prisma.workOrder.findFirstOrThrow({ where: { tenantId, orderNo: doc.orderNo }, select: { id: true, siteId: true, orderNo: true } })
          const warehouses = await prisma.warehouse.findMany({ where: { tenantId, siteId: wo.siteId }, select: { id: true, code: true } })
          const items = await prisma.item.findMany({ where: { tenantId, code: { in: doc.lines.map((l) => l.itemCode) } }, select: { id: true, code: true, isLotTracked: true } })
          const lots = await prisma.lot.findMany({ where: { tenantId, itemId: { in: items.map((i) => i.id) }, lotNo: { in: doc.lines.map((l) => l.lotNo).filter(Boolean) } }, select: { id: true, lotNo: true, itemId: true } })
          // 같은 자재의 줄은 하나의 항목(다중 LOT 는 lots 로 분할)으로 묶는다
          const byItem = new Map<string, { itemId: string; tracked: boolean; lines: Array<{ lotId: string | null; warehouseId: string; qty: number }> }>()
          for (const line of doc.lines) {
            const item = items.find((i) => i.code === line.itemCode)!
            const wh = warehouses.find((w) => w.code === line.warehouseCode)!
            const lot = item.isLotTracked ? lots.find((l) => l.itemId === item.id && l.lotNo === line.lotNo) ?? null : null
            if (item.isLotTracked && !lot) throw new UserError(`${line.rowNum}행: LOT를 찾을 수 없습니다.`)
            const entry = byItem.get(item.id) ?? { itemId: item.id, tracked: item.isLotTracked, lines: [] }
            entry.lines.push({ lotId: lot?.id ?? null, warehouseId: wh.id, qty: line.qty ?? 0 })
            byItem.set(item.id, entry)
          }
          const result = await issueMaterialsForWorkOrder({
            workOrderId: wo.id,
            siteId: wo.siteId,
            requestId,
            items: Array.from(byItem.values()).map((e) => {
              const total = e.lines.reduce((s, l) => s + l.qty, 0)
              return e.tracked
                ? { itemId: e.itemId, issueQty: total, requiredQty: 0, reservationId: null, lots: e.lines.map((l) => ({ lotId: l.lotId!, warehouseId: l.warehouseId, quantity: l.qty })) }
                : { itemId: e.itemId, issueQty: total, requiredQty: 0, reservationId: null, warehouseId: e.lines[0].warehouseId, lotId: null }
            }),
          }, tenantId)
          if (!result.ok) throw new UserError(result.error ?? "자재출고에 실패했습니다.")
          return { entityId: wo.id, entityNo: wo.orderNo }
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
    return actionError(e, "자재출고를 일괄 등록하지 못했습니다. 잠시 후 다시 시도해 주세요.", "importIssues")
  }
}
