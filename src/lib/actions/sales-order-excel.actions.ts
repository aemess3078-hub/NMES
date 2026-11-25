"use server"

/**
 * 수주 엑셀 일괄 등록. 흐름: 양식 다운로드 → 업로드 → 서버 검증·미리보기 → 오류 확인 → 사용자 확정 → 등록 → 결과.
 *
 *  - 한 수주 문서 = 같은 문서키의 모든 행(수주 헤더 + 품목들). 검증·등록·실패·재시도의 단위가 문서다.
 *  - 오류가 있는 문서가 하나라도 있으면 사용자가 "정상 문서만 등록"을 명시적으로 확인했을 때만 정상 문서를 등록한다.
 *  - 등록은 기존 수주 생성(createSalesOrder)을 그대로 호출한다 → 권한, 번호 규칙, 자동 확정, 감사로그가 우회되지 않는다.
 *  - 중복 방지: 문서키를 ExcelImportRecord 로 먼저 선점한다. 이미 등록된 문서키는 건너뛰고(같은 내용) 또는 충돌로 거부한다(다른 내용).
 *    문서 생성이 실패하면 선점을 풀어 그 문서만 다시 올릴 수 있다. 서버는 미리보기를 믿지 않고 등록 시 다시 검증한다.
 */
import { prisma } from "@/lib/db/prisma"
import { requireRole } from "@/lib/auth"
import { requireResourcePermission } from "@/lib/auth/role-permissions"
import { actionError, actionOk, type ActionResult } from "@/lib/errors/action-result"
import { UserError } from "@/lib/errors/user-error"
import { createSalesOrder } from "@/lib/actions/sales-order.actions"
import { isStaleClaim, runImportDocument } from "@/lib/excel/import-runner.server"
import {
  IMPORT_MAX_DOCUMENTS,
  IMPORT_MAX_TEXT_LENGTH,
  cellText,
  checkImportLimits,
  groupByDocumentKey,
  hashContent,
  parseDateCell,
  parseOptionalAmount,
  parsePositiveQty,
  type RawImportRow,
  type RowIssue,
} from "@/lib/excel/import-engine"

const KIND = "SALES_ORDER"

export type SalesOrderImportItem = { itemCode: string; itemName: string | null; qty: number; unitPrice?: number; itemDeliveryDate?: string }
export type SalesOrderImportDoc = {
  documentKey: string
  rowNums: number[]
  customerCode: string
  customerName: string | null
  orderDate: string | null
  deliveryDate: string | null
  note: string | null
  items: SalesOrderImportItem[]
  /** VALID 등록 가능 · INVALID 오류 있음 · DUPLICATE 이미 등록된 문서(건너뜀) */
  status: "VALID" | "INVALID" | "DUPLICATE"
  issues: RowIssue[]
  existingOrderNo?: string | null
}
export type SalesOrderImportPreview = {
  docs: SalesOrderImportDoc[]
  summary: { total: number; valid: number; invalid: number; duplicate: number; rowCount: number }
  /** 문서키 없는 행 등 문서에 속하지 않는 오류 */
  fileIssues: RowIssue[]
}
export type SalesOrderImportOutcome = {
  documentKey: string
  status: "CREATED" | "SKIPPED_DUPLICATE" | "FAILED" | "EXCLUDED"
  orderNo?: string
  message?: string
}

async function validateDocuments(tenantId: string, rows: RawImportRow[]): Promise<SalesOrderImportPreview> {
  const { groups, emptyKeyRows } = groupByDocumentKey(rows)
  const fileIssues: RowIssue[] = emptyKeyRows.map((rowNum) => ({ rowNum, column: "문서키", message: "문서키가 비어 있습니다. 같은 수주의 행은 같은 문서키를 입력해 주세요." }))
  if (groups.length > IMPORT_MAX_DOCUMENTS) {
    fileIssues.push({ rowNum: 0, column: "파일", message: `한 번에 최대 ${IMPORT_MAX_DOCUMENTS}건의 수주 문서까지 등록할 수 있습니다. (현재 ${groups.length}건)` })
  }
  const targetGroups = groups.slice(0, IMPORT_MAX_DOCUMENTS)

  const customerCodes = Array.from(new Set(targetGroups.flatMap((g) => g.rows.map((r) => cellText(r.row["고객코드"]).slice(0, IMPORT_MAX_TEXT_LENGTH)).filter(Boolean))))
  const itemCodes = Array.from(new Set(targetGroups.flatMap((g) => g.rows.map((r) => cellText(r.row["품목코드"]).slice(0, IMPORT_MAX_TEXT_LENGTH)).filter(Boolean))))
  const [customers, items, records] = await Promise.all([
    prisma.businessPartner.findMany({ where: { tenantId, code: { in: customerCodes }, partnerType: { in: ["CUSTOMER", "BOTH"] } }, select: { code: true, name: true, status: true } }),
    prisma.item.findMany({ where: { tenantId, code: { in: itemCodes } }, select: { code: true, name: true, status: true } }),
    prisma.excelImportRecord.findMany({ where: { tenantId, kind: KIND, documentKey: { in: targetGroups.map((g) => g.key) } } }),
  ])
  const customerByCode = new Map(customers.map((c) => [c.code, c]))
  const itemByCode = new Map(items.map((i) => [i.code, i]))
  const recordByKey = new Map(records.map((r) => [r.documentKey, r]))

  const docs: SalesOrderImportDoc[] = targetGroups.map((group) => {
    const issues: RowIssue[] = []
    const first = group.rows[0]
    const customerCode = cellText(first.row["고객코드"]).slice(0, IMPORT_MAX_TEXT_LENGTH)
    const orderDateRaw = first.row["수주일"]
    const deliveryRaw = first.row["납기일"]
    const orderDate = parseDateCell(orderDateRaw)
    const deliveryDate = parseDateCell(deliveryRaw)
    const note = cellText(first.row["비고"]).slice(0, 500) || null
    const customer = customerByCode.get(customerCode)

    if (!customerCode) issues.push({ rowNum: first.rowNum, column: "고객코드", message: "고객코드를 입력해 주세요." })
    else if (!customer) issues.push({ rowNum: first.rowNum, column: "고객코드", message: `등록된 고객을 찾을 수 없습니다: ${customerCode}` })
    else if (customer.status !== "ACTIVE") issues.push({ rowNum: first.rowNum, column: "고객코드", message: `사용 중이 아닌 고객입니다: ${customerCode}` })
    if (!orderDate) issues.push({ rowNum: first.rowNum, column: "수주일", message: "수주일을 YYYY-MM-DD 형식의 실제 날짜로 입력해 주세요." })
    if (!deliveryDate) issues.push({ rowNum: first.rowNum, column: "납기일", message: "납기일을 YYYY-MM-DD 형식의 실제 날짜로 입력해 주세요." })
    if (orderDate && deliveryDate && deliveryDate < orderDate) issues.push({ rowNum: first.rowNum, column: "납기일", message: "납기일은 수주일보다 빠를 수 없습니다." })

    // 같은 문서의 헤더 값은 모든 행에서 같아야 한다(다르면 어느 값이 맞는지 알 수 없으므로 오류)
    for (const { rowNum, row } of group.rows.slice(1)) {
      for (const column of ["고객코드", "수주일", "납기일"]) {
        const a = column === "수주일" ? parseDateCell(row[column]) : column === "납기일" ? parseDateCell(row[column]) : cellText(row[column])
        const b = column === "수주일" ? orderDate : column === "납기일" ? deliveryDate : customerCode
        if (cellText(row[column]) !== "" && a !== b) issues.push({ rowNum, column, message: `같은 문서키의 행은 ${column} 이(가) 같아야 합니다.` })
      }
    }

    const docItems: SalesOrderImportItem[] = []
    const seenItems = new Set<string>()
    for (const { rowNum, row } of group.rows) {
      const itemCode = cellText(row["품목코드"]).slice(0, IMPORT_MAX_TEXT_LENGTH)
      const qty = parsePositiveQty(row["수량"])
      const price = parseOptionalAmount(row["단가"])
      const itemDelivery = cellText(row["품목납기"]) ? parseDateCell(row["품목납기"]) : undefined
      const item = itemByCode.get(itemCode)
      if (!itemCode) issues.push({ rowNum, column: "품목코드", message: "품목코드를 입력해 주세요." })
      else if (!item) issues.push({ rowNum, column: "품목코드", message: `등록된 품목을 찾을 수 없습니다: ${itemCode}` })
      else if (item.status !== "ACTIVE") issues.push({ rowNum, column: "품목코드", message: `사용 중이 아닌 품목입니다: ${itemCode}` })
      else if (seenItems.has(itemCode)) issues.push({ rowNum, column: "품목코드", message: `같은 수주에 같은 품목이 중복으로 입력되었습니다: ${itemCode}` })
      seenItems.add(itemCode)
      if (qty === null) issues.push({ rowNum, column: "수량", message: "수량은 0보다 큰 숫자(소수 6자리 이내)로 입력해 주세요." })
      if (price === null) issues.push({ rowNum, column: "단가", message: "단가는 0 이상의 숫자로 입력해 주세요." })
      if (itemDelivery === null) issues.push({ rowNum, column: "품목납기", message: "품목납기는 YYYY-MM-DD 형식의 실제 날짜로 입력해 주세요." })
      if (item && qty !== null) {
        docItems.push({ itemCode, itemName: item.name, qty, unitPrice: price ?? undefined, itemDeliveryDate: itemDelivery ?? undefined })
      }
    }

    const doc: SalesOrderImportDoc = {
      documentKey: group.key, rowNums: group.rows.map((r) => r.rowNum), customerCode, customerName: customer?.name ?? null,
      orderDate, deliveryDate, note, items: docItems, status: issues.length > 0 ? "INVALID" : "VALID", issues,
    }
    // 이미 등록된 문서키: 같은 내용이면 건너뜀(중복 등록 방지), 다른 내용이면 충돌 오류
    const record = recordByKey.get(group.key)
    if (record) {
      const hash = hashContent({ customerCode, orderDate, deliveryDate, note, items: docItems.map((i) => [i.itemCode, i.qty, i.unitPrice ?? null, i.itemDeliveryDate ?? null]) })
      doc.existingOrderNo = record.entityNo
      // 같은 내용이면 이미 등록(DONE)됐거나 다른 업로드가 지금 처리 중(CLAIMED)이다 → 둘 다 건너뛴다(중복 생성 방지, 오류 아님)
      if (record.contentHash === hash) doc.status = record.status === "CLAIMED" && isStaleClaim(record.updatedAt) ? "VALID" : "DUPLICATE"
      else {
        doc.status = "INVALID"
        doc.issues.push({ rowNum: first.rowNum, column: "문서키", message: `이 문서키는 이미 다른 내용으로 등록되었습니다${record.entityNo ? ` (${record.entityNo})` : ""}. 새 문서키를 사용해 주세요.` })
      }
    }
    return doc
  })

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

function contentHashOf(doc: SalesOrderImportDoc): string {
  return hashContent({ customerCode: doc.customerCode, orderDate: doc.orderDate, deliveryDate: doc.deliveryDate, note: doc.note, items: doc.items.map((i) => [i.itemCode, i.qty, i.unitPrice ?? null, i.itemDeliveryDate ?? null]) })
}

export async function previewSalesOrderImport(rows: RawImportRow[]): Promise<ActionResult<SalesOrderImportPreview>> {
  try {
    await requireResourcePermission("SALES_ORDER", "CREATE")
    const actor = await requireRole("OPERATOR")
    const limit = checkImportLimits(rows)
    if (limit) throw new UserError(limit, "IMPORT_LIMIT")
    return actionOk(await validateDocuments(actor.tenantId, rows))
  } catch (e) {
    return actionError(e, "엑셀 파일을 검증하지 못했습니다. 파일 형식을 확인해 주세요.", "previewSalesOrderImport")
  }
}

export async function importSalesOrders(input: { rows: RawImportRow[]; acceptPartial?: boolean }): Promise<ActionResult<{ outcomes: SalesOrderImportOutcome[]; created: number; skipped: number; failed: number }>> {
  try {
    await requireResourcePermission("SALES_ORDER", "CREATE")
    const actor = await requireRole("OPERATOR")
    const tenantId = actor.tenantId
    const limit = checkImportLimits(input.rows)
    if (limit) throw new UserError(limit, "IMPORT_LIMIT")
    const preview = await validateDocuments(tenantId, input.rows)
    if (preview.fileIssues.length > 0 && !input.acceptPartial) {
      throw new UserError("문서키가 없는 행 등 오류가 있어 등록하지 않았습니다. 오류를 수정하거나 '정상 문서만 등록'을 확인해 주세요.", "IMPORT_HAS_ERRORS")
    }
    if (preview.summary.invalid > 0 && !input.acceptPartial) {
      throw new UserError("오류가 있는 문서가 있어 등록하지 않았습니다. 오류를 수정하거나 '정상 문서만 등록'을 확인해 주세요.", "IMPORT_HAS_ERRORS")
    }

    const sites = await prisma.site.findMany({ where: { tenantId }, select: { id: true }, orderBy: { code: "asc" }, take: 2 })
    if (sites.length === 0) throw new UserError("사업장이 등록되어 있지 않습니다.", "IMPORT_SITE")
    const siteId = sites[0].id

    const outcomes: SalesOrderImportOutcome[] = []
    for (const doc of preview.docs) {
      if (doc.status === "INVALID") {
        outcomes.push({ documentKey: doc.documentKey, status: "EXCLUDED", message: doc.issues.map((i) => `${i.rowNum}행 ${i.column}: ${i.message}`).slice(0, 3).join(" / ") })
        continue
      }
      if (doc.status === "DUPLICATE") {
        outcomes.push({ documentKey: doc.documentKey, status: "SKIPPED_DUPLICATE", orderNo: doc.existingOrderNo ?? undefined, message: "이미 등록된 문서입니다." })
        continue
      }
      // 문서 단위 실행: 문서키 선점 → 수주 생성과 완료 기록을 같은 트랜잭션에서 처리 → 중단·응답 유실 시 재업로드로 안전하게 복구(import-runner 참고)
      const run = await runImportDocument({
        tenantId, kind: KIND, documentKey: doc.documentKey, contentHash: contentHashOf(doc),
        actor: { profileId: actor.profileId, name: actor.name }, strategy: "ATOMIC_AUDIT", auditEntityType: "SalesOrder",
        execute: async (recordId) => {
          const itemRows = await prisma.item.findMany({ where: { tenantId, code: { in: doc.items.map((i) => i.itemCode) } }, select: { id: true, code: true } })
          const itemIdByCode = new Map(itemRows.map((i) => [i.code, i.id]))
          const customer = await prisma.businessPartner.findFirstOrThrow({ where: { tenantId, code: doc.customerCode }, select: { id: true } })
          const order = await createSalesOrder(
            tenantId,
            siteId,
            {
              customerId: customer.id,
              orderDate: new Date(`${doc.orderDate}T00:00:00.000`),
              deliveryDate: new Date(`${doc.deliveryDate}T00:00:00.000`),
              status: "CONFIRMED",
              note: doc.note ?? undefined,
              items: doc.items.map((i) => ({
                itemId: itemIdByCode.get(i.itemCode)!,
                qty: i.qty,
                unitPrice: i.unitPrice,
                deliveryDate: i.itemDeliveryDate ? new Date(`${i.itemDeliveryDate}T00:00:00.000`) : undefined,
              })),
            },
            { importRecordId: recordId },
          )
          return { entityId: order.id, entityNo: order.orderNo }
        },
      })
      if (run.status === "CREATED" || run.status === "RECOVERED") outcomes.push({ documentKey: doc.documentKey, status: "CREATED", orderNo: run.entityNo ?? undefined, message: run.status === "RECOVERED" ? run.message : undefined })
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
    return actionError(e, "수주를 일괄 등록하지 못했습니다. 잠시 후 다시 시도해 주세요.", "importSalesOrders")
  }
}
