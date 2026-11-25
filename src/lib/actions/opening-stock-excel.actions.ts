"use server"

/**
 * 기초재고 엑셀 등록 (D-14 / H-09). **개발자(로그인 ID test) 또는 소유자(OWNER)만** 사용할 수 있다.
 *
 *  - 현재고를 덮어쓰지 않는다. 품목·창고·LOT 조합마다 **새 재고 잔고 + 입고(RECEIPT) 재고 거래(refType OPENING_STOCK)** 를 만들고 감사로그를 남긴다.
 *    기초재고용 가짜 작업지시·생산실적·입고검사를 만들지 않는다.
 *  - 재등록 방지(중복 방지가 핵심):
 *      1) 같은 문서키 + 같은 내용은 건너뛴다(완료 기록). 같은 문서키에 다른 내용은 오류.
 *      2) 해당 품목이 그 창고에서 이미 **어떤 재고 거래든 가진 적이 있으면**(이전 기초재고 포함) 등록하지 않는다.
 *         이미 있는 잔고를 덮어쓰는 대신 재고실사(조정)로 바로잡는다.
 *      3) 같은 파일에서 같은 품목·창고·LOT 조합이 두 번 나오면 오류.
 *      4) 트랜잭션 안에서 품목·창고 단위 잠금 후 2)를 다시 확인한다(동시 등록 방지).
 *  - 문서(문서키) 1건 = 한 트랜잭션: 한 줄이라도 실패하면 그 문서는 하나도 등록되지 않는다. 오류가 있으면 문서 단위로 보류한다.
 *  - 정정 절차: 잘못 등록한 기초재고는 지우지 않고 재고실사 확정(ADJUST 거래)으로 차이만큼 조정한다(감사 추적 유지).
 *  - 대상: 모든 품목 유형을 받되 완제품 우선 사용을 권장한다. LOT 관리 품목은 LOT번호가 필수이며 이미 존재하는 LOT번호는 거부한다.
 */
import { prisma } from "@/lib/db/prisma"
import { requireRole } from "@/lib/auth"
import { requireResourcePermission } from "@/lib/auth/role-permissions"
import { canAccessFullUserManagement } from "@/lib/developer"
import { actionError, actionOk, type ActionResult } from "@/lib/errors/action-result"
import { UserError } from "@/lib/errors/user-error"
import { recordAuditLog } from "@/lib/audit-log"
import { kstDateParts } from "@/lib/business-numbering"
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

const KIND = "OPENING_STOCK"
const OPENING_STOCK_REF_TYPE = "OPENING_STOCK"

export type OpeningStockLine = { rowNum: number; itemCode: string; itemName: string | null; itemType: string | null; warehouseCode: string; lotNo: string; qty: number | null }
export type OpeningStockDoc = {
  documentKey: string
  lines: OpeningStockLine[]
  status: "VALID" | "INVALID" | "DUPLICATE"
  issues: RowIssue[]
  existingOrderNo?: string | null
}
export type OpeningStockPreview = {
  docs: OpeningStockDoc[]
  fileIssues: RowIssue[]
  summary: { total: number; valid: number; invalid: number; duplicate: number; rowCount: number }
}
export type OpeningStockOutcome = { documentKey: string; status: "CREATED" | "SKIPPED_DUPLICATE" | "FAILED" | "EXCLUDED"; orderNo?: string; message?: string }

const FORBIDDEN_MESSAGE = "기초재고 등록은 개발자 또는 소유자만 사용할 수 있습니다."

async function requireOpeningStockActor() {
  await requireResourcePermission("INVENTORY", "UPDATE")
  const actor = await requireRole("OPERATOR")
  if (!canAccessFullUserManagement(actor)) throw new UserError(FORBIDDEN_MESSAGE, "FORBIDDEN")
  return actor
}

function docHashOf(doc: Pick<OpeningStockDoc, "lines">) {
  return hashContent({ lines: doc.lines.map((l) => [l.itemCode, l.warehouseCode, l.lotNo, l.qty]) })
}

/** 품목이 그 창고에서 재고 거래를 가진 적이 있는지(기초재고 포함) */
async function hasBusinessTransactions(db: Pick<typeof prisma, "inventoryTransaction">, tenantId: string, itemId: string, warehouseId: string) {
  const count = await db.inventoryTransaction.count({ where: { tenantId, itemId, OR: [{ toLocationId: warehouseId }, { fromLocationId: warehouseId }] } })
  return count > 0
}

async function validateDocuments(tenantId: string, rows: RawImportRow[]): Promise<OpeningStockPreview> {
  const { groups, emptyKeyRows } = groupByDocumentKey(rows)
  const fileIssues: RowIssue[] = emptyKeyRows.map((rowNum) => ({ rowNum, column: "문서키", message: "문서키가 비어 있습니다." }))
  if (groups.length > IMPORT_MAX_DOCUMENTS) fileIssues.push({ rowNum: 0, column: "파일", message: `한 번에 최대 ${IMPORT_MAX_DOCUMENTS}건의 문서까지 등록할 수 있습니다. (현재 ${groups.length}건)` })
  const target = groups.slice(0, IMPORT_MAX_DOCUMENTS)

  const warehouses = await prisma.warehouse.findMany({ where: { tenantId }, select: { id: true, code: true } })
  const records = await prisma.excelImportRecord.findMany({ where: { tenantId, kind: KIND, documentKey: { in: target.map((g) => g.key) } } })
  const recordByKey = new Map(records.map((r) => [r.documentKey, r]))
  const comboSeen = new Map<string, string>() // `${item}|${wh}|${lot}` → 문서키(같은 파일 중복)
  const itemWhSeen = new Map<string, string>() // `${item}|${wh}` → 문서키

  const docs: OpeningStockDoc[] = []
  for (const group of target) {
    const issues: RowIssue[] = []
    const lines: OpeningStockLine[] = group.rows.map(({ rowNum, row }) => ({
      rowNum,
      itemCode: cellText(row["품목코드"]).slice(0, IMPORT_MAX_TEXT_LENGTH),
      itemName: null,
      itemType: null,
      warehouseCode: cellText(row["창고코드"]).slice(0, IMPORT_MAX_TEXT_LENGTH),
      lotNo: cellText(row["LOT번호"]).slice(0, IMPORT_MAX_TEXT_LENGTH),
      qty: parsePositiveQty(row["수량"]),
    }))
    const doc: OpeningStockDoc = { documentKey: group.key, lines, status: "VALID", issues }
    const hash = docHashOf(doc)
    const record = recordByKey.get(group.key)
    if (record) {
      doc.existingOrderNo = record.entityNo
      if (record.contentHash === hash) {
        doc.status = record.status === "CLAIMED" && isStaleClaim(record.updatedAt) ? "VALID" : "DUPLICATE"
        if (doc.status === "DUPLICATE") { docs.push(doc); continue }
      } else {
        issues.push({ rowNum: group.rows[0].rowNum, column: "문서키", message: "이 문서키는 이미 다른 내용으로 처리되었습니다. 새 문서키를 사용해 주세요." })
      }
    }

    const items = await prisma.item.findMany({ where: { tenantId, code: { in: lines.map((l) => l.itemCode).filter(Boolean) } }, select: { id: true, code: true, name: true, itemType: true, isLotTracked: true, status: true } })
    const itemByCode = new Map(items.map((i) => [i.code, i]))
    for (const line of lines) {
      const { rowNum } = line
      if (!line.itemCode) { issues.push({ rowNum, column: "품목코드", message: "품목코드를 입력해 주세요." }); continue }
      if (line.qty === null) { issues.push({ rowNum, column: "수량", message: "수량은 0보다 큰 숫자(소수 6자리 이내)로 입력해 주세요." }); continue }
      const item = itemByCode.get(line.itemCode)
      if (!item) { issues.push({ rowNum, column: "품목코드", message: `등록되지 않은 품목입니다: ${line.itemCode}` }); continue }
      line.itemName = item.name
      line.itemType = item.itemType
      if (String(item.status) !== "ACTIVE") { issues.push({ rowNum, column: "품목코드", message: `사용 중이 아닌 품목입니다: ${line.itemCode}` }); continue }
      const wh = warehouses.find((w) => w.code === line.warehouseCode)
      if (!line.warehouseCode) { issues.push({ rowNum, column: "창고코드", message: "창고코드를 입력해 주세요." }); continue }
      if (!wh) { issues.push({ rowNum, column: "창고코드", message: `등록되지 않은 창고입니다: ${line.warehouseCode}` }); continue }
      if (item.isLotTracked && !line.lotNo) { issues.push({ rowNum, column: "LOT번호", message: "LOT 관리 품목은 LOT번호를 입력해야 합니다." }); continue }
      if (!item.isLotTracked && line.lotNo) { issues.push({ rowNum, column: "LOT번호", message: "LOT를 관리하지 않는 품목입니다. LOT번호를 비워 주세요." }); continue }
      const combo = `${item.id}|${wh.id}|${line.lotNo}`
      if (comboSeen.has(combo)) { issues.push({ rowNum, column: "품목코드", message: `같은 품목·창고·LOT가 ${comboSeen.get(combo) === group.key ? "문서 안에서" : `문서 ${comboSeen.get(combo)}에서`} 중복됩니다.` }); continue }
      comboSeen.set(combo, group.key)
      const itemWh = `${item.id}|${wh.id}`
      itemWhSeen.set(itemWh, group.key)
      if (await hasBusinessTransactions(prisma, tenantId, item.id, wh.id)) {
        issues.push({ rowNum, column: "품목코드", message: `${line.itemCode}은(는) ${line.warehouseCode} 창고에 이미 재고 거래(기초재고 포함)가 있어 등록할 수 없습니다. 현재고는 재고실사로 조정해 주세요.` })
        continue
      }
      if (line.lotNo) {
        const lot = await prisma.lot.findFirst({ where: { tenantId, lotNo: line.lotNo }, select: { id: true } })
        if (lot) issues.push({ rowNum, column: "LOT번호", message: `이미 존재하는 LOT번호입니다: ${line.lotNo}` })
      }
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

export async function previewOpeningStockImport(rows: RawImportRow[]): Promise<ActionResult<OpeningStockPreview>> {
  try {
    const actor = await requireOpeningStockActor()
    const limit = checkImportLimits(rows)
    if (limit) throw new UserError(limit, "IMPORT_LIMIT")
    return actionOk(await validateDocuments(actor.tenantId, rows))
  } catch (e) {
    return actionError(e, "엑셀 파일을 검증하지 못했습니다. 파일 형식을 확인해 주세요.", "previewOpeningStockImport")
  }
}

export async function importOpeningStock(input: { rows: RawImportRow[]; acceptPartial?: boolean }): Promise<ActionResult<{ outcomes: OpeningStockOutcome[]; created: number; skipped: number; failed: number }>> {
  try {
    const actor = await requireOpeningStockActor()
    const tenantId = actor.tenantId
    const limit = checkImportLimits(input.rows)
    if (limit) throw new UserError(limit, "IMPORT_LIMIT")
    const preview = await validateDocuments(tenantId, input.rows)
    if ((preview.summary.invalid > 0 || preview.fileIssues.length > 0) && !input.acceptPartial) {
      throw new UserError("오류가 있는 문서가 있어 등록하지 않았습니다. 오류를 수정하거나 '정상 문서만 등록'을 확인해 주세요.", "IMPORT_HAS_ERRORS")
    }
    const outcomes: OpeningStockOutcome[] = []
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
        tenantId, kind: KIND, documentKey: doc.documentKey, contentHash: docHashOf(doc),
        actor: { profileId: actor.profileId, name: actor.name }, strategy: "ATOMIC_AUDIT", auditEntityType: "OpeningStock",
        execute: async (recordId) => {
          const warehouses = await prisma.warehouse.findMany({ where: { tenantId }, select: { id: true, code: true, siteId: true } })
          const items = await prisma.item.findMany({ where: { tenantId, code: { in: doc.lines.map((l) => l.itemCode) } }, select: { id: true, code: true, isLotTracked: true } })
          const resolved = doc.lines.map((l) => {
            const item = items.find((i) => i.code === l.itemCode)
            const wh = warehouses.find((w) => w.code === l.warehouseCode)
            if (!item || !wh) throw new UserError(`${l.rowNum}행: 품목 또는 창고를 찾을 수 없습니다.`)
            return { line: l, item, wh }
          })
          await withQuantityTransactionRetry(() => prisma.$transaction(async (tx) => {
            // 품목·창고 단위 잠금(정렬해서 교착 방지) 후 재등록 여부를 다시 확인한다
            const lockKeys = Array.from(new Set(resolved.map((r) => `OPENSTK|${tenantId}|${r.item.id}|${r.wh.id}`))).sort()
            for (const key of lockKeys) await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${key}))`
            for (const r of resolved) {
              if (await hasBusinessTransactions(tx, tenantId, r.item.id, r.wh.id)) {
                throw new UserError(`${r.line.itemCode}은(는) ${r.line.warehouseCode} 창고에 이미 재고 거래가 있어 등록할 수 없습니다. 재고실사로 조정해 주세요.`)
              }
            }
            const { yyyymmdd } = kstDateParts()
            await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`OPEN|${tenantId}|${yyyymmdd}`}))`
            const last = await tx.inventoryTransaction.findFirst({ where: { tenantId, txNo: { startsWith: `OPEN-${yyyymmdd}` } }, orderBy: { txNo: "desc" }, select: { txNo: true } })
            let seq = last ? parseInt(last.txNo.split("-")[2] ?? "0", 10) || 0 : 0
            const now = new Date()
            const created: Array<{ itemCode: string; warehouseCode: string; lotNo: string | null; qty: number; txNo: string }> = []
            for (const r of resolved) {
              const qty = r.line.qty as number
              let lotId: string | null = null
              if (r.item.isLotTracked) {
                const lot = await tx.lot.create({ data: { tenantId, itemId: r.item.id, lotNo: r.line.lotNo, status: "ACTIVE", manufactureDate: now } })
                lotId = lot.id
              }
              const existing = await tx.inventoryBalance.findFirst({ where: { tenantId, itemId: r.item.id, warehouseId: r.wh.id, lotId } })
              if (existing && Number(existing.qtyOnHand) !== 0) throw new UserError(`${r.line.itemCode}: 이미 재고 잔고가 있어 덮어쓰지 않습니다.`)
              if (existing) await tx.inventoryBalance.update({ where: { id: existing.id }, data: { qtyOnHand: qty, qtyAvailable: qty } })
              else await tx.inventoryBalance.create({ data: { tenantId, siteId: r.wh.siteId, itemId: r.item.id, warehouseId: r.wh.id, lotId, qtyOnHand: qty, qtyAvailable: qty, qtyHold: 0 } })
              seq += 1
              const txNo = `OPEN-${yyyymmdd}-${String(seq).padStart(4, "0")}`
              await tx.inventoryTransaction.create({
                data: {
                  tenantId, itemId: r.item.id, lotId, toLocationId: r.wh.id, txNo, txType: "RECEIPT", qty,
                  refType: OPENING_STOCK_REF_TYPE, refId: recordId, note: `기초재고 등록${r.line.lotNo ? ` | LOT:${r.line.lotNo}` : ""} | 문서키:${doc.documentKey}`, txAt: now,
                },
              })
              created.push({ itemCode: r.line.itemCode, warehouseCode: r.line.warehouseCode, lotNo: r.line.lotNo || null, qty, txNo })
            }
            await recordAuditLog(tx, {
              tenantId, actor, entityType: "OpeningStock", entityId: recordId, action: "CREATE", menuName: "기초재고",
              afterData: { importRecordId: recordId, orderNo: doc.documentKey, documentKey: doc.documentKey, lines: created },
            })
            await markImportRecordDone(tx, { importRecordId: recordId, tenantId, actorProfileId: actor.profileId, kind: KIND, entityId: recordId, entityNo: doc.documentKey })
          }, { timeout: 30_000 }))
          return { entityId: recordId, entityNo: doc.documentKey }
        },
      })
      if (run.status === "CREATED" || run.status === "RECOVERED") outcomes.push({ documentKey: doc.documentKey, status: "CREATED", orderNo: run.entityNo ?? doc.documentKey, message: run.status === "RECOVERED" ? run.message : undefined })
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
    return actionError(e, "기초재고를 등록하지 못했습니다. 잠시 후 다시 시도해 주세요.", "importOpeningStock")
  }
}
