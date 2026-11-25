"use server"

/**
 * 외주출고 엑셀 일괄 등록 (D-13). 흐름·문서 단위·장애 복구는 수주 일괄 등록과 같다(import-runner 참고).
 *
 *  - 한 문서 = 같은 문서키의 모든 행 = **한 외주발주**에 대한 여러 재공 출고. 문서 전체가 한 트랜잭션이라 한 줄이라도 실패하면 그 문서는 통째로 롤백된다.
 *  - 행: 제조번호 * · 공정순서(선택) · 출고수량 * · 외주발주번호 * (문서 안에서 모두 같아야 함).
 *    재공은 제조번호(+공정순서)로 찾고 출고수량이 그 재공 수량과 같아야 한다. 외주출고는 재공 단위(전량)이므로 일부 수량 출고는 지원하지 않는다.
 *    재공이 하나로 정해지지 않으면 추정하지 않고 오류로 알린다.
 *  - 등록은 화면의 개별 외주출고와 **같은 코드**(outsourcing-issue.server)를 쓴다 → 재공 상태·공정 완료·POP 실적·발주수량 초과 검증과 외주 LOT 추적(재공 이동 이력)을 우회하지 않는다.
 */
import { getErrorMessage } from "@/lib/utils"
import { prisma } from "@/lib/db/prisma"
import { requireRole } from "@/lib/auth"
import { requireResourcePermission } from "@/lib/auth/role-permissions"
import { actionError, actionOk, type ActionResult } from "@/lib/errors/action-result"
import { UserError } from "@/lib/errors/user-error"
import { applyWipIssueInTx, isOutsourcingPurchaseOrder, prepareWipIssue } from "@/lib/outsourcing-issue.server"
import { isStaleClaim, markImportRecordDone, runImportDocument } from "@/lib/excel/import-runner.server"
import { withQuantityTransactionRetry } from "@/lib/quantity-concurrency"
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

const KIND = "OUTSOURCE_ISSUE"
const ELIGIBLE = ["IN_PROCESS", "WAITING", "REWORK"] as const

export type OutsourceIssueLine = { rowNum: number; manufacturingNo: string; operationSeq: number | null; qty: number | null; wipUnitId?: string }
export type OutsourceIssueImportDoc = {
  documentKey: string
  orderNo: string
  supplierName: string | null
  lines: OutsourceIssueLine[]
  status: "VALID" | "INVALID" | "DUPLICATE"
  issues: RowIssue[]
  existingOrderNo?: string | null
}
export type OutsourceIssueImportPreview = {
  docs: OutsourceIssueImportDoc[]
  fileIssues: RowIssue[]
  summary: { total: number; valid: number; invalid: number; duplicate: number; rowCount: number }
}
export type OutsourceIssueOutcome = { documentKey: string; status: "CREATED" | "SKIPPED_DUPLICATE" | "FAILED" | "EXCLUDED"; orderNo?: string; message?: string }

function contentHashOf(doc: OutsourceIssueImportDoc) {
  return hashContent({ orderNo: doc.orderNo, lines: doc.lines.map((l) => [l.manufacturingNo, l.operationSeq, l.qty]) })
}

async function validateDocuments(tenantId: string, rows: RawImportRow[]): Promise<OutsourceIssueImportPreview> {
  const { groups, emptyKeyRows } = groupByDocumentKey(rows)
  const fileIssues: RowIssue[] = emptyKeyRows.map((rowNum) => ({ rowNum, column: "문서키", message: "문서키가 비어 있습니다. 같은 외주발주의 행은 같은 문서키를 입력해 주세요." }))
  if (groups.length > IMPORT_MAX_DOCUMENTS) fileIssues.push({ rowNum: 0, column: "파일", message: `한 번에 최대 ${IMPORT_MAX_DOCUMENTS}건의 문서까지 등록할 수 있습니다. (현재 ${groups.length}건)` })
  const target = groups.slice(0, IMPORT_MAX_DOCUMENTS)

  const orderNos = Array.from(new Set(target.flatMap((g) => g.rows.map((r) => cellText(r.row["외주발주번호"]).slice(0, IMPORT_MAX_TEXT_LENGTH)).filter(Boolean))))
  const orders = await prisma.purchaseOrder.findMany({
    where: { tenantId, orderNo: { in: orderNos } },
    select: { id: true, orderNo: true, note: true, status: true, supplier: { select: { name: true } }, items: { select: { id: true, itemId: true, qty: true, workOrderOperationId: true } } },
  })
  const orderByNo = new Map(orders.map((o) => [o.orderNo, o]))
  const records = await prisma.excelImportRecord.findMany({ where: { tenantId, kind: KIND, documentKey: { in: target.map((g) => g.key) } } })
  const recordByKey = new Map(records.map((r) => [r.documentKey, r]))
  const claimedWip = new Map<string, string>() // 같은 파일 안에서 같은 재공을 두 문서가 쓰는 경쟁 방지

  const docs: OutsourceIssueImportDoc[] = []
  for (const group of target) {
    const issues: RowIssue[] = []
    const first = group.rows[0]
    const orderNo = cellText(first.row["외주발주번호"]).slice(0, IMPORT_MAX_TEXT_LENGTH)
    const order = orderByNo.get(orderNo)
    if (!orderNo) issues.push({ rowNum: first.rowNum, column: "외주발주번호", message: "외주발주번호를 입력해 주세요." })
    else if (!order || !isOutsourcingPurchaseOrder(order)) issues.push({ rowNum: first.rowNum, column: "외주발주번호", message: `외주발주를 찾을 수 없습니다: ${orderNo}` })
    else if (["RECEIVED", "CLOSED", "CANCELLED"].includes(order.status)) issues.push({ rowNum: first.rowNum, column: "외주발주번호", message: `입고완료·종료·취소된 외주발주에는 출고할 수 없습니다: ${orderNo}` })

    const lines: OutsourceIssueLine[] = []
    const issuedInDocByOp = new Map<string, number>()
    const opOfItemInDoc = new Map<string, string>() // 같은 외주발주의 같은 품목은 한 공정에만 연결된다
    for (const { rowNum, row } of group.rows) {
      if (cellText(row["외주발주번호"]) !== orderNo) issues.push({ rowNum, column: "외주발주번호", message: "같은 문서키의 행은 외주발주번호가 같아야 합니다." })
      const manufacturingNo = cellText(row["제조번호"]).slice(0, IMPORT_MAX_TEXT_LENGTH)
      const qty = parsePositiveQty(row["출고수량"])
      const seqText = cellText(row["공정순서"])
      const seq = seqText ? Number(seqText) : null
      if (!manufacturingNo) issues.push({ rowNum, column: "제조번호", message: "제조번호를 입력해 주세요." })
      if (qty === null) issues.push({ rowNum, column: "출고수량", message: "출고수량은 0보다 큰 숫자(소수 6자리 이내)로 입력해 주세요." })
      if (seqText && (seq === null || !Number.isInteger(seq) || seq <= 0)) issues.push({ rowNum, column: "공정순서", message: "공정순서는 1 이상의 정수로 입력해 주세요." })
      const line: OutsourceIssueLine = { rowNum, manufacturingNo, operationSeq: seq, qty }
      lines.push(line)
      if (!manufacturingNo || qty === null || !order) continue

      const candidates = await prisma.wipUnit.findMany({
        where: { tenantId, manufacturingNo, status: { in: [...ELIGIBLE] }, ...(seq ? { workOrderOperation: { seq } } : {}) },
        select: { id: true, qty: true, workOrderOperationId: true, itemId: true, workOrderOperation: { select: { seq: true } } },
      })
      const sameQty = candidates.filter((c) => Math.abs(Number(c.qty) - qty) < 1e-9)
      if (candidates.length === 0) { issues.push({ rowNum, column: "제조번호", message: `출고 가능한 재공이 없습니다(대기·진행·재작업 상태만 가능): ${manufacturingNo}${seq ? ` / ${seq}공정` : ""}` }); continue }
      if (sameQty.length === 0) { issues.push({ rowNum, column: "출고수량", message: `출고수량이 재공 수량과 다릅니다(외주출고는 재공 전량 단위). 재공 수량: ${candidates.map((c) => Number(c.qty)).join(", ")}` }); continue }
      if (sameQty.length > 1) { issues.push({ rowNum, column: "공정순서", message: `조건에 맞는 재공이 ${sameQty.length}개라 특정할 수 없습니다. 공정순서를 입력해 주세요: ${manufacturingNo}` }); continue }
      const wip = sameQty[0]
      line.wipUnitId = wip.id
      if (claimedWip.has(wip.id)) { issues.push({ rowNum, column: "제조번호", message: `같은 재공이 이 파일의 다른 행(문서 ${claimedWip.get(wip.id)})에서도 출고됩니다.` }); continue }
      claimedWip.set(wip.id, group.key)
      // 사전 검증(저장 없음): 외주발주·재공 조합 — 사업장, 상태 등 실제 출고와 같은 검증
      try {
        await prepareWipIssue(tenantId, wip.id, order.id)
      } catch (e) {
        issues.push({ rowNum, column: "외주발주번호", message: getErrorMessage(e) })
        continue
      }
      const seenOp = opOfItemInDoc.get(wip.itemId)
      if (seenOp && seenOp !== wip.workOrderOperationId) {
        issues.push({ rowNum, column: "제조번호", message: "같은 외주발주에 동일 품목의 다른 공정을 함께 연결할 수 없습니다. 공정별로 문서(외주발주)를 나눠 주세요." })
        continue
      }
      opOfItemInDoc.set(wip.itemId, wip.workOrderOperationId)
      // 발주 품목 연결·미출고 발주수량
      const orderItem = order.items.find((i) => i.itemId === wip.itemId)
      if (orderItem && orderItem.workOrderOperationId !== wip.workOrderOperationId) {
        issues.push({ rowNum, column: "공정순서", message: "이 외주발주는 같은 품목의 다른 공정에 연결되어 있습니다." })
      } else if (orderItem) {
        const issued = await prisma.wipMovement.aggregate({ where: { tenantId, movementType: "OUTSOURCED", sourceType: "PurchaseOrderItem", sourceId: orderItem.id }, _sum: { qty: true } })
        const planned = (issuedInDocByOp.get(orderItem.id) ?? 0) + qty
        issuedInDocByOp.set(orderItem.id, planned)
        const remaining = Number(orderItem.qty) - Number(issued._sum.qty ?? 0)
        if (planned - remaining > 1e-9) issues.push({ rowNum, column: "출고수량", message: `외주발주수량을 초과합니다. 미출고 발주수량: ${Math.max(0, remaining)}` })
      }
    }

    const doc: OutsourceIssueImportDoc = { documentKey: group.key, orderNo, supplierName: order?.supplier.name ?? null, lines, status: issues.length > 0 ? "INVALID" : "VALID", issues }
    const record = recordByKey.get(group.key)
    if (record) {
      doc.existingOrderNo = record.entityNo
      if (record.contentHash === contentHashOf(doc)) doc.status = record.status === "CLAIMED" && isStaleClaim(record.updatedAt) ? "VALID" : "DUPLICATE"
      else {
        doc.status = "INVALID"
        doc.issues.push({ rowNum: first.rowNum, column: "문서키", message: `이 문서키는 이미 다른 내용으로 처리되었습니다${record.entityNo ? ` (${record.entityNo})` : ""}. 새 문서키를 사용해 주세요.` })
      }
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

export async function previewOutsourceIssueImport(rows: RawImportRow[]): Promise<ActionResult<OutsourceIssueImportPreview>> {
  try {
    await requireResourcePermission("PURCHASE_ORDER", "UPDATE")
    const actor = await requireRole("OPERATOR")
    const limit = checkImportLimits(rows)
    if (limit) throw new UserError(limit, "IMPORT_LIMIT")
    return actionOk(await validateDocuments(actor.tenantId, rows))
  } catch (e) {
    return actionError(e, "엑셀 파일을 검증하지 못했습니다. 파일 형식을 확인해 주세요.", "previewOutsourceIssueImport")
  }
}

export async function importOutsourceIssues(input: { rows: RawImportRow[]; acceptPartial?: boolean }): Promise<ActionResult<{ outcomes: OutsourceIssueOutcome[]; created: number; skipped: number; failed: number }>> {
  try {
    await requireResourcePermission("PURCHASE_ORDER", "UPDATE")
    const actor = await requireRole("OPERATOR")
    const tenantId = actor.tenantId
    const limit = checkImportLimits(input.rows)
    if (limit) throw new UserError(limit, "IMPORT_LIMIT")
    const preview = await validateDocuments(tenantId, input.rows)
    if ((preview.summary.invalid > 0 || preview.fileIssues.length > 0) && !input.acceptPartial) {
      throw new UserError("오류가 있는 문서가 있어 등록하지 않았습니다. 오류를 수정하거나 '정상 문서만 등록'을 확인해 주세요.", "IMPORT_HAS_ERRORS")
    }
    const outcomes: OutsourceIssueOutcome[] = []
    for (const doc of preview.docs) {
      if (doc.status === "INVALID") {
        outcomes.push({ documentKey: doc.documentKey, status: "EXCLUDED", message: doc.issues.map((i) => `${i.rowNum}행 ${i.column}: ${i.message}`).slice(0, 3).join(" / ") })
        continue
      }
      if (doc.status === "DUPLICATE") {
        outcomes.push({ documentKey: doc.documentKey, status: "SKIPPED_DUPLICATE", orderNo: doc.existingOrderNo ?? undefined, message: "이미 등록된 문서입니다." })
        continue
      }
      const run = await runImportDocument({
        tenantId, kind: KIND, documentKey: doc.documentKey, contentHash: contentHashOf(doc),
        actor: { profileId: actor.profileId, name: actor.name }, strategy: "ATOMIC_AUDIT", auditEntityType: "WipMovement", auditAction: "UPDATE",
        execute: async (recordId) => {
          const order = await prisma.purchaseOrder.findFirstOrThrow({ where: { tenantId, orderNo: doc.orderNo }, select: { id: true, orderNo: true } })
          const prepared = await Promise.all(doc.lines.map((l) => prepareWipIssue(tenantId, l.wipUnitId!, order.id)))
          // 한 외주 문서 = 한 트랜잭션: 한 줄이라도 실패하면 전체 롤백, 완료 기록도 같은 트랜잭션
          await withQuantityTransactionRetry(() => prisma.$transaction(async (tx) => {
            for (const p of prepared) await applyWipIssueInTx(tx, { tenantId, actor, prepared: p, extraAudit: { importRecordId: recordId, orderNo: order.orderNo } })
            await markImportRecordDone(tx, { importRecordId: recordId, tenantId, actorProfileId: actor.profileId, kind: KIND, entityId: order.id, entityNo: order.orderNo })
          }, { timeout: 30_000 }))
          return { entityId: order.id, entityNo: order.orderNo }
        },
      })
      if (run.status === "CREATED" || run.status === "RECOVERED") outcomes.push({ documentKey: doc.documentKey, status: "CREATED", orderNo: run.entityNo ?? doc.orderNo, message: run.status === "RECOVERED" ? run.message : undefined })
      else if (run.status === "SKIPPED_DUPLICATE") outcomes.push({ documentKey: doc.documentKey, status: "SKIPPED_DUPLICATE", orderNo: run.entityNo ?? undefined, message: run.message })
      else outcomes.push({ documentKey: doc.documentKey, status: "FAILED", message: run.message })
    }
    return actionOk({
      outcomes,
      created: outcomes.filter((o) => o.status === "CREATED").length,
      skipped: outcomes.filter((o) => o.status === "SKIPPED_DUPLICATE").length,
      failed: outcomes.filter((o) => o.status === "FAILED").length,
    })
  } catch (e) {
    return actionError(e, "외주출고를 일괄 등록하지 못했습니다. 잠시 후 다시 시도해 주세요.", "importOutsourceIssues")
  }
}
