"use server"

/**
 * 작업지시 엑셀 일괄 등록 (흐름·문서 단위·멱등성은 수주 일괄 등록과 같다).
 *
 *  - 한 문서 = 작업지시 1건(문서키 1개). 작업지시번호·제조번호는 기존 자동 채번을 그대로 쓴다(엑셀로 번호를 지정하지 않는다).
 *  - BOM 은 품목의 기본(없으면 사용 중인 BOM 이 하나일 때), 라우팅은 품목 기본(없으면 사용 가능한 라우팅이 하나일 때)으로 정한다.
 *    하나로 정할 수 없으면 추정하지 않고 오류로 알린다. 공정은 라우팅의 공정 그대로 만든다.
 *  - 등록은 기존 작업지시 생성(createWorkOrder)을 호출한다 → 권한·라우팅 검증·번호 규칙·감사로그를 우회하지 않는다. 상태는 작성중(DRAFT)이다.
 */
import { prisma } from "@/lib/db/prisma"
import { requireRole } from "@/lib/auth"
import { requireResourcePermission } from "@/lib/auth/role-permissions"
import { actionError, actionOk, type ActionResult } from "@/lib/errors/action-result"
import { UserError, toUserMessage } from "@/lib/errors/user-error"
import { createWorkOrder, getRoutingsForItem } from "@/lib/actions/work-order.actions"
import {
  IMPORT_MAX_DOCUMENTS,
  IMPORT_MAX_TEXT_LENGTH,
  cellText,
  checkImportLimits,
  groupByDocumentKey,
  hashContent,
  parseDateCell,
  parsePositiveQty,
  type RawImportRow,
  type RowIssue,
} from "@/lib/excel/import-engine"

const KIND = "WORK_ORDER"

export type WorkOrderImportDoc = {
  documentKey: string
  rowNum: number
  itemCode: string
  itemName: string | null
  qty: number | null
  dueDate: string | null
  bomVersion: string | null
  routingCode: string | null
  status: "VALID" | "INVALID" | "DUPLICATE"
  issues: RowIssue[]
  existingOrderNo?: string | null
}
export type WorkOrderImportPreview = {
  docs: WorkOrderImportDoc[]
  summary: { total: number; valid: number; invalid: number; duplicate: number; rowCount: number }
  fileIssues: RowIssue[]
}
export type WorkOrderImportOutcome = { documentKey: string; status: "CREATED" | "SKIPPED_DUPLICATE" | "FAILED" | "EXCLUDED"; orderNo?: string; message?: string }

type Resolved = WorkOrderImportDoc & { itemId?: string; bomId?: string; routingId?: string; operations?: Array<{ routingOperationId: string; seq: number }> }

async function validateDocuments(tenantId: string, rows: RawImportRow[]): Promise<{ preview: WorkOrderImportPreview; resolved: Resolved[] }> {
  const { groups, emptyKeyRows } = groupByDocumentKey(rows)
  const fileIssues: RowIssue[] = emptyKeyRows.map((rowNum) => ({ rowNum, column: "문서키", message: "문서키가 비어 있습니다. 작업지시마다 문서키를 입력해 주세요." }))
  if (groups.length > IMPORT_MAX_DOCUMENTS) fileIssues.push({ rowNum: 0, column: "파일", message: `한 번에 최대 ${IMPORT_MAX_DOCUMENTS}건의 작업지시까지 등록할 수 있습니다. (현재 ${groups.length}건)` })
  const target = groups.slice(0, IMPORT_MAX_DOCUMENTS)

  const itemCodes = Array.from(new Set(target.map((g) => cellText(g.rows[0].row["품목코드"]).slice(0, IMPORT_MAX_TEXT_LENGTH)).filter(Boolean)))
  const [items, records] = await Promise.all([
    prisma.item.findMany({ where: { tenantId, code: { in: itemCodes } }, select: { id: true, code: true, name: true, status: true } }),
    prisma.excelImportRecord.findMany({ where: { tenantId, kind: KIND, documentKey: { in: target.map((g) => g.key) } } }),
  ])
  const itemByCode = new Map(items.map((i) => [i.code, i]))
  const recordByKey = new Map(records.map((r) => [r.documentKey, r]))
  const boms = await prisma.bOM.findMany({ where: { tenantId, itemId: { in: items.map((i) => i.id) }, status: "ACTIVE" }, select: { id: true, itemId: true, version: true, isDefault: true } })

  const resolved: Resolved[] = []
  for (const group of target) {
    const issues: RowIssue[] = []
    const { rowNum, row } = group.rows[0]
    if (group.rows.length > 1) issues.push({ rowNum: group.rows[1].rowNum, column: "문서키", message: "작업지시는 문서키마다 한 행만 입력할 수 있습니다." })
    const itemCode = cellText(row["품목코드"]).slice(0, IMPORT_MAX_TEXT_LENGTH)
    const qty = parsePositiveQty(row["수량"])
    const dueDate = cellText(row["납기일"]) ? parseDateCell(row["납기일"]) : null
    const item = itemByCode.get(itemCode)
    let bomId: string | undefined
    let bomVersion: string | null = null
    let routingId: string | undefined
    let routingCode: string | null = null
    let operations: Resolved["operations"]

    if (!itemCode) issues.push({ rowNum, column: "품목코드", message: "품목코드를 입력해 주세요." })
    else if (!item) issues.push({ rowNum, column: "품목코드", message: `등록된 품목을 찾을 수 없습니다: ${itemCode}` })
    else if (item.status !== "ACTIVE") issues.push({ rowNum, column: "품목코드", message: `사용 중이 아닌 품목입니다: ${itemCode}` })
    if (qty === null) issues.push({ rowNum, column: "수량", message: "수량은 0보다 큰 숫자(소수 6자리 이내)로 입력해 주세요." })
    if (cellText(row["납기일"]) && dueDate === null) issues.push({ rowNum, column: "납기일", message: "납기일은 YYYY-MM-DD 형식의 실제 날짜로 입력해 주세요." })

    if (item && item.status === "ACTIVE") {
      const itemBoms = boms.filter((b) => b.itemId === item.id)
      const defaultBom = itemBoms.find((b) => b.isDefault) ?? (itemBoms.length === 1 ? itemBoms[0] : undefined)
      if (!defaultBom) issues.push({ rowNum, column: "품목코드", message: itemBoms.length === 0 ? `사용 중인 BOM 이 없습니다: ${itemCode}` : `기본 BOM 이 지정되어 있지 않아 BOM 을 하나로 정할 수 없습니다: ${itemCode}` })
      else { bomId = defaultBom.id; bomVersion = defaultBom.version }
      const routings = await getRoutingsForItem(item.id)
      const defaultRouting = routings.find((r) => r.isDefault) ?? (routings.length === 1 ? routings[0] : undefined)
      if (!defaultRouting) issues.push({ rowNum, column: "품목코드", message: routings.length === 0 ? `사용 가능한 라우팅이 없습니다: ${itemCode}` : `기본 라우팅이 지정되어 있지 않아 라우팅을 하나로 정할 수 없습니다: ${itemCode}` })
      else if (defaultRouting.operations.length === 0) issues.push({ rowNum, column: "품목코드", message: `라우팅에 공정이 없습니다: ${defaultRouting.code}` })
      else { routingId = defaultRouting.id; routingCode = defaultRouting.code; operations = defaultRouting.operations.map((o) => ({ routingOperationId: o.id, seq: o.seq })) }
    }

    const doc: Resolved = {
      documentKey: group.key, rowNum, itemCode, itemName: item?.name ?? null, qty, dueDate, bomVersion, routingCode,
      status: issues.length > 0 ? "INVALID" : "VALID", issues, itemId: item?.id, bomId, routingId, operations,
    }
    const record = recordByKey.get(group.key)
    if (record) {
      const hash = hashContent({ itemCode, qty, dueDate })
      doc.existingOrderNo = record.entityNo
      // 같은 내용이면 이미 등록(DONE)됐거나 다른 업로드가 지금 처리 중(CLAIMED)이다 → 둘 다 건너뛴다(중복 생성 방지, 오류 아님)
      if (record.contentHash === hash) doc.status = "DUPLICATE"
      else {
        doc.status = "INVALID"
        doc.issues.push({ rowNum, column: "문서키", message: record.status === "CLAIMED" ? "같은 문서키가 처리 중입니다. 잠시 뒤 다시 확인해 주세요." : `이 문서키는 이미 다른 내용으로 등록되었습니다${record.entityNo ? ` (${record.entityNo})` : ""}. 새 문서키를 사용해 주세요.` })
      }
    }
    resolved.push(doc)
  }
  const docs: WorkOrderImportDoc[] = resolved.map(({ itemId: _i, bomId: _b, routingId: _r, operations: _o, ...rest }) => rest)
  return {
    resolved,
    preview: {
      docs, fileIssues,
      summary: {
        total: docs.length,
        valid: docs.filter((d) => d.status === "VALID").length,
        invalid: docs.filter((d) => d.status === "INVALID").length + (fileIssues.length > 0 && docs.length === 0 ? 1 : 0),
        duplicate: docs.filter((d) => d.status === "DUPLICATE").length,
        rowCount: rows.length,
      },
    },
  }
}

export async function previewWorkOrderImport(rows: RawImportRow[]): Promise<ActionResult<WorkOrderImportPreview>> {
  try {
    await requireResourcePermission("WORK_ORDER", "CREATE")
    const actor = await requireRole("OPERATOR")
    const limit = checkImportLimits(rows)
    if (limit) throw new UserError(limit, "IMPORT_LIMIT")
    return actionOk((await validateDocuments(actor.tenantId, rows)).preview)
  } catch (e) {
    return actionError(e, "엑셀 파일을 검증하지 못했습니다. 파일 형식을 확인해 주세요.", "previewWorkOrderImport")
  }
}

export async function importWorkOrders(input: { rows: RawImportRow[]; acceptPartial?: boolean }): Promise<ActionResult<{ outcomes: WorkOrderImportOutcome[]; created: number; skipped: number; failed: number }>> {
  try {
    await requireResourcePermission("WORK_ORDER", "CREATE")
    const actor = await requireRole("OPERATOR")
    const tenantId = actor.tenantId
    const limit = checkImportLimits(input.rows)
    if (limit) throw new UserError(limit, "IMPORT_LIMIT")
    const { preview, resolved } = await validateDocuments(tenantId, input.rows)
    if ((preview.summary.invalid > 0 || preview.fileIssues.length > 0) && !input.acceptPartial) {
      throw new UserError("오류가 있는 문서가 있어 등록하지 않았습니다. 오류를 수정하거나 '정상 문서만 등록'을 확인해 주세요.", "IMPORT_HAS_ERRORS")
    }
    const site = await prisma.site.findFirst({ where: { tenantId }, select: { id: true }, orderBy: { code: "asc" } })
    if (!site) throw new UserError("사업장이 등록되어 있지 않습니다.", "IMPORT_SITE")

    const outcomes: WorkOrderImportOutcome[] = []
    for (const doc of resolved) {
      if (doc.status === "INVALID") {
        outcomes.push({ documentKey: doc.documentKey, status: "EXCLUDED", message: doc.issues.map((i) => `${i.rowNum}행 ${i.column}: ${i.message}`).slice(0, 3).join(" / ") })
        continue
      }
      if (doc.status === "DUPLICATE") {
        outcomes.push({ documentKey: doc.documentKey, status: "SKIPPED_DUPLICATE", orderNo: doc.existingOrderNo ?? undefined, message: "이미 등록된 문서입니다." })
        continue
      }
      let claimId: string
      try {
        const claim = await prisma.excelImportRecord.create({
          data: { tenantId, kind: KIND, documentKey: doc.documentKey, contentHash: hashContent({ itemCode: doc.itemCode, qty: doc.qty, dueDate: doc.dueDate }), status: "CLAIMED", createdById: actor.profileId, createdByName: actor.name },
        })
        claimId = claim.id
      } catch {
        outcomes.push({ documentKey: doc.documentKey, status: "SKIPPED_DUPLICATE", message: "같은 문서키가 이미 처리되었거나 처리 중입니다." })
        continue
      }
      try {
        const created = await createWorkOrder(
          {
            siteId: site.id, itemId: doc.itemId!, bomId: doc.bomId!, routingId: doc.routingId!, orderNo: "AUTO",
            plannedQty: doc.qty!, status: "DRAFT", dueDate: doc.dueDate, productionPlanItemId: null,
            operations: doc.operations!.map((o) => ({ routingOperationId: o.routingOperationId, seq: o.seq, plannedQty: doc.qty! })),
          },
          tenantId,
        )
        await prisma.excelImportRecord.update({ where: { id: claimId }, data: { status: "DONE", entityId: created?.id ?? null, entityNo: created?.orderNo ?? null } })
        outcomes.push({ documentKey: doc.documentKey, status: "CREATED", orderNo: created?.orderNo })
      } catch (e) {
        await prisma.excelImportRecord.delete({ where: { id: claimId } }).catch(() => undefined)
        outcomes.push({ documentKey: doc.documentKey, status: "FAILED", message: toUserMessage(e, "작업지시를 등록하지 못했습니다. 잠시 후 다시 시도해 주세요.") })
      }
    }
    return actionOk({
      outcomes,
      created: outcomes.filter((o) => o.status === "CREATED").length,
      skipped: outcomes.filter((o) => o.status === "SKIPPED_DUPLICATE").length,
      failed: outcomes.filter((o) => o.status === "FAILED").length,
    })
  } catch (e) {
    return actionError(e, "작업지시를 일괄 등록하지 못했습니다. 잠시 후 다시 시도해 주세요.", "importWorkOrders")
  }
}
