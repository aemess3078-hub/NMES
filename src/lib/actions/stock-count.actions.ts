"use server"

/**
 * 재고실사 (D-03). 흐름: 실사 대상 생성(재고 스냅샷) → 실제수량 입력 → 차이 확인 → (관리자) 확정 → 차이수량만 재고조정 거래로 반영.
 *
 *  - 실사 중에도 입고·출고·이동은 막지 않는다. 대신 실제수량을 입력한 순간의 전산수량(bookQtyAtCount)과 입력 시각을 기록하고,
 *    확정 시점에 잔고를 잠근 뒤 "그 뒤로 변동이 있었는지"(수량 변화 또는 입력 이후 거래)를 다시 확인한다. 변동이 있으면 확정하지 않고
 *    해당 줄의 재확인(실제수량 다시 입력)을 요구한다.
 *  - 확정은 한 트랜잭션: 모든 조정이 성공하거나 전부 롤백. 같은 확정 요청 ID 의 재전송은 같은 결과를 돌려주고, 확정된 실사는 다시 확정할 수 없다.
 *  - 조정 규칙은 기존 재고조정(F27)과 같다: 현재고를 덮어쓰지 않고 차이수량만 ADJUST(refType STOCK_ADJUSTMENT) 거래로 기록,
 *    보류수량은 보존하고 가용수량만 재계산, 기존 거래는 수정·삭제하지 않음, 차이가 있으면 사유 필수.
 *  - 권한: 대상 생성·수량 입력은 재고 업무 권한(INVENTORY UPDATE), 확정·취소는 ADMIN 이상(개발자·OWNER·ADMIN).
 *  - 위치(Location) 단위 잔고는 관리하지 않으므로 위치별 실사는 지원하지 않는다(창고·품목·LOT 단위).
 */
import { prisma } from "@/lib/db/prisma"
import { TransactionType } from "@prisma/client"
import { revalidatePath } from "next/cache"
import { getTenantId, requireRole } from "@/lib/auth"
import { requireResourcePermission, requireResourceReadAccess } from "@/lib/auth/role-permissions"
import { BUSINESS_NUMBER_MAX_ATTEMPTS, isUniqueConstraintError, kstDateParts } from "@/lib/business-numbering"
import { lockInventoryBalancesForUpdate, withQuantityTransactionRetry } from "@/lib/quantity-concurrency"
import { recordAuditLog } from "@/lib/audit-log"
import { UserError } from "@/lib/errors/user-error"
import { actionError, actionOk, type ActionResult } from "@/lib/errors/action-result"

const STOCK_ADJUSTMENT_REF_TYPE = "STOCK_ADJUSTMENT"
const EPS = 1e-6
const num = (v: unknown) => Number(v ?? 0)
const round6 = (v: number) => Number(v.toFixed(6))

export type StockCountListRow = {
  id: string
  countNo: string
  status: "IN_PROGRESS" | "CONFIRMED" | "CANCELLED"
  warehouseName: string
  scopeNote: string | null
  startedAt: string
  startedByName: string | null
  confirmedAt: string | null
  lineCount: number
  countedCount: number
}

export type StockCountLineRow = {
  id: string
  itemCode: string
  itemName: string
  uom: string
  lotNo: string | null
  /** 실사 시작 시점 전산수량 */
  systemQty: number
  /** 지금 전산수량(잔고) */
  currentQty: number
  countedQty: number | null
  /** 실제수량 입력 순간의 전산수량 */
  bookQtyAtCount: number | null
  /** 실제수량 − 입력 순간 전산수량 */
  diffQty: number | null
  /** 실제수량 입력 이후 재고가 변해 재확인이 필요한 줄 */
  changedSinceCount: boolean
  reason: string | null
  adjustTxNo: string | null
  adjustedDiff: number | null
}

export type StockCountDetail = StockCountListRow & {
  note: string | null
  cancelReason: string | null
  confirmedByName: string | null
  lines: StockCountLineRow[]
}

async function nextCountNo(tx: Pick<typeof prisma, "stockCount" | "$executeRaw">, tenantId: string): Promise<string> {
  const { yyyymmdd } = kstDateParts()
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`CNT|${tenantId}|${yyyymmdd}`}))`
  const last = await tx.stockCount.findFirst({ where: { tenantId, countNo: { startsWith: `CNT-${yyyymmdd}` } }, orderBy: { countNo: "desc" }, select: { countNo: true } })
  const seq = last ? (parseInt(last.countNo.split("-")[2] ?? "0", 10) || 0) + 1 : 1
  return `CNT-${yyyymmdd}-${String(seq).padStart(4, "0")}`
}

export async function getStockCounts(): Promise<StockCountListRow[]> {
  await requireResourceReadAccess("INVENTORY")
  const tenantId = await getTenantId()
  const rows = await prisma.stockCount.findMany({
    where: { tenantId },
    include: { warehouse: { select: { name: true } }, _count: { select: { lines: true } } },
    orderBy: { startedAt: "desc" },
    take: 200,
  })
  const counted = await prisma.stockCountLine.groupBy({
    by: ["stockCountId"],
    where: { stockCountId: { in: rows.map((r) => r.id) }, countedQty: { not: null } },
    _count: { _all: true },
  })
  const countedBy = new Map(counted.map((c) => [c.stockCountId, c._count._all]))
  return rows.map((r) => ({
    id: r.id, countNo: r.countNo, status: r.status, warehouseName: r.warehouse.name, scopeNote: r.scopeNote,
    startedAt: r.startedAt.toISOString(), startedByName: r.startedByName, confirmedAt: r.confirmedAt?.toISOString() ?? null,
    lineCount: r._count.lines, countedCount: countedBy.get(r.id) ?? 0,
  }))
}

/** 줄별로 "입력 이후 변동" 여부를 계산한다: 현재고가 입력 순간 값과 다르거나, 입력 이후 해당 품목·LOT·창고 거래가 있으면 변동. */
async function computeChangedLines(
  db: Pick<typeof prisma, "inventoryBalance" | "inventoryTransaction">,
  tenantId: string,
  warehouseId: string,
  lines: Array<{ id: string; itemId: string; lotId: string | null; balanceId: string | null; countedAt: Date | null; bookQtyAtCount: unknown; countedQty: unknown }>,
) {
  const changed = new Set<string>()
  const currentByLine = new Map<string, number>()
  for (const line of lines) {
    const balance = await db.inventoryBalance.findFirst({ where: { tenantId, warehouseId, itemId: line.itemId, lotId: line.lotId }, select: { qtyOnHand: true } })
    const current = num(balance?.qtyOnHand)
    currentByLine.set(line.id, current)
    if (line.countedQty === null || line.countedAt === null) continue
    if (Math.abs(current - num(line.bookQtyAtCount)) > EPS) {
      changed.add(line.id)
      continue
    }
    const later = await db.inventoryTransaction.count({
      where: {
        tenantId, itemId: line.itemId, lotId: line.lotId, txAt: { gt: line.countedAt },
        // 실사 조정 거래는 이 확정이 만든 것이므로 입력 이후 변동으로 보지 않는다(확정 전에는 없음)
        OR: [{ fromLocationId: warehouseId }, { toLocationId: warehouseId }],
      },
    })
    if (later > 0) changed.add(line.id)
  }
  return { changed, currentByLine }
}

export async function getStockCountDetail(id: string): Promise<StockCountDetail | null> {
  await requireResourceReadAccess("INVENTORY")
  const tenantId = await getTenantId()
  const count = await prisma.stockCount.findFirst({
    where: { id, tenantId },
    include: { warehouse: { select: { name: true } }, lines: { orderBy: [{ itemCode: "asc" }, { lotNo: "asc" }] } },
  })
  if (!count) return null
  const { changed, currentByLine } = count.status === "IN_PROGRESS"
    ? await computeChangedLines(prisma, tenantId, count.warehouseId, count.lines)
    : { changed: new Set<string>(), currentByLine: new Map<string, number>() }
  const lines: StockCountLineRow[] = count.lines.map((l) => ({
    id: l.id, itemCode: l.itemCode, itemName: l.itemName, uom: l.uom, lotNo: l.lotNo,
    systemQty: num(l.systemQty),
    currentQty: currentByLine.get(l.id) ?? num(l.adjustedDiff === null ? l.systemQty : l.countedQty),
    countedQty: l.countedQty === null ? null : num(l.countedQty),
    bookQtyAtCount: l.bookQtyAtCount === null ? null : num(l.bookQtyAtCount),
    diffQty: l.countedQty === null || l.bookQtyAtCount === null ? null : round6(num(l.countedQty) - num(l.bookQtyAtCount)),
    changedSinceCount: changed.has(l.id),
    reason: l.reason, adjustTxNo: l.adjustTxNo, adjustedDiff: l.adjustedDiff === null ? null : num(l.adjustedDiff),
  }))
  return {
    id: count.id, countNo: count.countNo, status: count.status, warehouseName: count.warehouse.name, scopeNote: count.scopeNote,
    startedAt: count.startedAt.toISOString(), startedByName: count.startedByName, confirmedAt: count.confirmedAt?.toISOString() ?? null,
    lineCount: lines.length, countedCount: lines.filter((l) => l.countedQty !== null).length,
    note: count.note, cancelReason: count.cancelReason, confirmedByName: count.confirmedByName, lines,
  }
}

export type CreateStockCountInput = { warehouseId: string; itemIds?: string[]; /** 품목코드로 지정(쉼표 구분 입력을 화면이 나눠 보낸다). itemIds 와 함께 쓰면 합쳐서 적용 */ itemCodes?: string[]; note?: string }

export async function createStockCount(input: CreateStockCountInput): Promise<ActionResult<{ id: string; countNo: string }>> {
  try {
    await requireResourcePermission("INVENTORY", "UPDATE")
    const actor = await requireRole("OPERATOR")
    const tenantId = actor.tenantId
    const warehouse = await prisma.warehouse.findFirst({ where: { id: input.warehouseId, tenantId }, select: { id: true, name: true } })
    if (!warehouse) throw new UserError("창고를 찾을 수 없습니다.", "COUNT_WAREHOUSE")
    const codes = Array.from(new Set((input.itemCodes ?? []).map((c) => c.trim()).filter(Boolean)))
    const codeItems = codes.length === 0 ? [] : await prisma.item.findMany({ where: { tenantId, code: { in: codes } }, select: { id: true, code: true } })
    if (codeItems.length !== codes.length) {
      const known = new Set(codeItems.map((i) => i.code))
      throw new UserError(`품목코드를 찾을 수 없습니다: ${codes.filter((c) => !known.has(c)).join(", ")}`, "COUNT_ITEM")
    }
    const itemIds = Array.from(new Set([...(input.itemIds ?? []).filter(Boolean), ...codeItems.map((i) => i.id)]))
    let result: { id: string; countNo: string } | null = null
    for (let attempt = 0; attempt < BUSINESS_NUMBER_MAX_ATTEMPTS; attempt++) {
      try {
        result = await prisma.$transaction(async (tx) => {
          // 창고당 진행 중 실사는 1건 — 창고 단위 advisory lock 으로 확인과 생성을 직렬화한다
          await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`COUNT-WH|${tenantId}|${warehouse.id}`}))`
          const open = await tx.stockCount.findFirst({ where: { tenantId, warehouseId: warehouse.id, status: "IN_PROGRESS" }, select: { countNo: true } })
          if (open) throw new UserError(`이 창고에 진행 중인 재고실사(${open.countNo})가 있습니다. 확정하거나 취소한 뒤 새로 시작해 주세요.`, "COUNT_OPEN")
          const balances = await tx.inventoryBalance.findMany({
            where: { tenantId, warehouseId: warehouse.id, ...(itemIds.length > 0 ? { itemId: { in: itemIds } } : {}), NOT: { qtyOnHand: 0 } },
            include: { item: { select: { code: true, name: true, uom: true } }, lot: { select: { lotNo: true } } },
          })
          if (balances.length === 0) throw new UserError("실사할 재고가 없습니다. 창고나 품목 선택을 확인해 주세요.", "COUNT_EMPTY")
          const countNo = await nextCountNo(tx, tenantId)
          const created = await tx.stockCount.create({
            data: {
              tenantId, warehouseId: warehouse.id, countNo, startedById: actor.profileId, startedByName: actor.name, note: input.note?.trim() || null,
              scopeNote: itemIds.length > 0 ? `선택 품목 ${itemIds.length}종` : "창고 전체",
              lines: {
                create: balances.map((b) => ({
                  balanceId: b.id, itemId: b.itemId, itemCode: b.item.code, itemName: b.item.name, uom: b.item.uom,
                  lotId: b.lotId, lotNo: b.lot?.lotNo ?? null, systemQty: b.qtyOnHand,
                })),
              },
            },
          })
          await recordAuditLog(tx, {
            tenantId, actor, entityType: "StockCount", entityId: created.id, action: "CREATE", menuName: "재고실사",
            afterData: { countNo, warehouseId: warehouse.id, lineCount: balances.length, scope: itemIds.length > 0 ? "ITEMS" : "WAREHOUSE" },
          })
          return { id: created.id, countNo }
        })
        break
      } catch (e) {
        if (!isUniqueConstraintError(e, ["tenantId", "countNo"]) || attempt >= BUSINESS_NUMBER_MAX_ATTEMPTS - 1) throw e
      }
    }
    revalidatePath("/app/mes/inventory/stock-count")
    return actionOk(result!)
  } catch (e) {
    return actionError(e, "재고실사를 시작하지 못했습니다. 잠시 후 다시 시도해 주세요.", "createStockCount")
  }
}

export type SaveStockCountEntry = { lineId: string; countedQty: number | null; reason?: string | null }

/** 실제수량 입력(여러 줄 한 번에). 입력 시각과 입력 순간의 전산수량을 함께 기록한다. null 은 입력 취소(미실사로 되돌림). */
export async function saveStockCountQuantities(countId: string, entries: SaveStockCountEntry[]): Promise<ActionResult> {
  try {
    await requireResourcePermission("INVENTORY", "UPDATE")
    const actor = await requireRole("OPERATOR")
    const tenantId = actor.tenantId
    if (entries.length === 0) throw new UserError("저장할 입력이 없습니다.", "COUNT_NOTHING")
    for (const entry of entries) {
      if (entry.countedQty !== null && (!Number.isFinite(entry.countedQty) || entry.countedQty < 0)) throw new UserError("실제수량은 0 이상의 숫자여야 합니다.", "COUNT_QTY")
    }
    const count = await prisma.stockCount.findFirst({ where: { id: countId, tenantId }, select: { id: true, status: true, warehouseId: true } })
    if (!count) throw new UserError("재고실사를 찾을 수 없습니다.", "COUNT_NOT_FOUND")
    if (count.status !== "IN_PROGRESS") throw new UserError("진행 중인 재고실사만 수정할 수 있습니다.", "COUNT_STATE")
    const lines = await prisma.stockCountLine.findMany({ where: { stockCountId: countId, id: { in: entries.map((e) => e.lineId) } } })
    if (lines.length !== new Set(entries.map((e) => e.lineId)).size) throw new UserError("실사 항목을 찾을 수 없습니다.", "COUNT_LINE")
    const lineById = new Map(lines.map((l) => [l.id, l]))
    for (const entry of entries) {
      const line = lineById.get(entry.lineId)!
      if (entry.countedQty === null) {
        await prisma.stockCountLine.update({ where: { id: line.id }, data: { countedQty: null, countedAt: null, countedByName: null, bookQtyAtCount: null } })
        continue
      }
      // 입력 시각을 먼저 잡고 그 뒤에 전산수량을 읽는다 → 그 사이의 거래는 확정 때 "입력 이후 변동"으로 잡힌다(보수적)
      const countedAt = new Date()
      const balance = await prisma.inventoryBalance.findFirst({ where: { tenantId, warehouseId: count.warehouseId, itemId: line.itemId, lotId: line.lotId }, select: { qtyOnHand: true } })
      await prisma.stockCountLine.update({
        where: { id: line.id },
        data: { countedQty: entry.countedQty, countedAt, countedByName: actor.name, bookQtyAtCount: num(balance?.qtyOnHand), reason: entry.reason?.trim() || line.reason },
      })
    }
    revalidatePath(`/app/mes/inventory/stock-count/${countId}`)
    return actionOk()
  } catch (e) {
    return actionError(e, "실제수량을 저장하지 못했습니다. 잠시 후 다시 시도해 주세요.", "saveStockCountQuantities")
  }
}

/**
 * P-4: 실제수량을 입력하지 않은(미실사) 줄이 하나라도 있으면 확정할 수 없다. 0 을 입력한 줄(실제로 없음)과 입력하지 않은 줄(미실사)은 다르다.
 * 미실사 줄을 일부러 빼고 확정하려면 excludeUncountedReason(사유)을 명시해야 하며, 사유는 감사로그와 해당 줄에 남는다.
 */
export type ConfirmStockCountInput = { countId: string; requestId: string; reasons?: Record<string, string>; excludeUncountedReason?: string }
export type ConfirmStockCountResult = { adjustedCount: number; unchangedCount: number; uncountedCount: number; duplicate?: boolean }

export async function confirmStockCount(input: ConfirmStockCountInput): Promise<ActionResult<ConfirmStockCountResult>> {
  try {
    await requireResourcePermission("INVENTORY", "UPDATE")
    const actor = await requireRole("ADMIN")
    const tenantId = actor.tenantId
    const requestId = input.requestId?.trim()
    if (!requestId) throw new UserError("요청 식별자가 없습니다. 화면을 새로고침해 주세요.", "COUNT_REQUEST")

    const result = await withQuantityTransactionRetry(async () => {
      let lastError: unknown
      for (let attempt = 0; attempt < BUSINESS_NUMBER_MAX_ATTEMPTS; attempt++) {
        try {
          return await prisma.$transaction(async (tx) => {
            await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`COUNT-CONFIRM|${tenantId}|${input.countId}`}))`
            const count = await tx.stockCount.findFirst({ where: { id: input.countId, tenantId }, include: { lines: true } })
            if (!count) throw new UserError("재고실사를 찾을 수 없습니다.", "COUNT_NOT_FOUND")
            if (count.status === "CONFIRMED") {
              if (count.confirmRequestId === requestId) {
                return { adjustedCount: count.lines.filter((l) => l.adjustTxNo).length, unchangedCount: 0, uncountedCount: 0, duplicate: true }
              }
              throw new UserError("이미 확정된 재고실사입니다.", "COUNT_CONFIRMED")
            }
            if (count.status !== "IN_PROGRESS") throw new UserError("진행 중인 재고실사만 확정할 수 있습니다.", "COUNT_STATE")

            const counted = count.lines.filter((l) => l.countedQty !== null)
            if (counted.length === 0) throw new UserError("입력된 실제수량이 없습니다. 실제수량을 입력한 뒤 확정해 주세요.", "COUNT_NOTHING")

            const uncountedLines = count.lines.filter((l) => l.countedQty === null)
            const excludeReason = (input.excludeUncountedReason ?? "").trim()
            if (uncountedLines.length > 0 && !excludeReason) {
              const names = uncountedLines.slice(0, 5).map((l) => `${l.itemCode}${l.lotNo ? `(${l.lotNo})` : ""}`).join(", ")
              throw new UserError(`실제수량을 입력하지 않은 항목이 ${uncountedLines.length}건 있어 확정할 수 없습니다. (${names}${uncountedLines.length > 5 ? " 외" : ""}) 모두 입력하거나(없으면 0 입력), 미실사 제외 사유를 입력해 확정해 주세요.`, "COUNT_UNCOUNTED")
            }

            // 잔고를 id 순으로 잠근 뒤(다른 입출고·이동과 같은 규칙) 변동 여부를 다시 확인한다
            const balances = await tx.inventoryBalance.findMany({
              where: { tenantId, warehouseId: count.warehouseId, OR: counted.map((l) => ({ itemId: l.itemId, lotId: l.lotId })) },
              include: { item: { select: { isLotTracked: true } } },
            })
            await lockInventoryBalancesForUpdate(tx, balances.map((b) => b.id))
            const { changed } = await computeChangedLines(tx, tenantId, count.warehouseId, counted)
            if (changed.size > 0) {
              const names = counted.filter((l) => changed.has(l.id)).slice(0, 5).map((l) => `${l.itemCode}${l.lotNo ? `(${l.lotNo})` : ""}`).join(", ")
              throw new UserError(
                `실제수량을 입력한 뒤 재고가 변동된 항목이 ${changed.size}건 있어 확정할 수 없습니다. (${names}${changed.size > 5 ? " 외" : ""}) 해당 항목의 실제수량을 다시 확인해 입력해 주세요.`,
                "COUNT_CHANGED",
              )
            }
            const balanceByKey = new Map(balances.map((b) => [`${b.itemId}|${b.lotId ?? ""}`, b]))

            // ADJ 번호는 (테넌트·일자) 잠금 후 연속 채번
            const { yyyymmdd } = kstDateParts()
            await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`ADJ|${tenantId}|${yyyymmdd}`}))`
            const lastTx = await tx.inventoryTransaction.findFirst({ where: { tenantId, txNo: { startsWith: `ADJ-${yyyymmdd}` } }, orderBy: { txNo: "desc" }, select: { txNo: true } })
            let seq = lastTx ? (parseInt(lastTx.txNo.split("-")[2] ?? "0", 10) || 0) : 0

            let adjustedCount = 0
            let unchangedCount = 0
            const now = new Date()
            for (const line of counted) {
              const balance = balanceByKey.get(`${line.itemId}|${line.lotId ?? ""}`)
              const physicalQty = num(line.countedQty)
              const currentQty = num(balance?.qtyOnHand)
              const diffQty = round6(physicalQty - currentQty)
              if (Math.abs(diffQty) < EPS) {
                unchangedCount += 1
                await tx.stockCountLine.update({ where: { id: line.id }, data: { adjustedDiff: 0, adjustedAt: now } })
                continue
              }
              const reason = (input.reasons?.[line.id] ?? line.reason ?? "").trim()
              if (!reason) throw new UserError(`${line.itemCode}${line.lotNo ? `(${line.lotNo})` : ""}: 차이가 있는 항목은 조정 사유를 입력해야 합니다.`, "COUNT_REASON")
              if (!balance) {
                // 잔고가 없는 상태에서 실사 수량이 있으면 신규 재고 — 보류·LOT 검증 대상 아님이 아니라, 기존 조정 규칙(잔고 기준)과 달라 막는다
                throw new UserError(`${line.itemCode}: 현재 잔고가 없어 조정할 수 없습니다. 입고 처리 후 다시 실사해 주세요.`, "COUNT_NO_BALANCE")
              }
              if (balance.item.isLotTracked && !balance.lotId) throw new UserError("LOT 관리 품목의 LOT 미지정 재고는 재고조정할 수 없습니다.", "COUNT_LOT")
              const qtyHold = num(balance.qtyHold)
              if (physicalQty < qtyHold - EPS) throw new UserError(`${line.itemCode}: 실사수량이 현재 보류수량보다 작습니다. 보류 상태를 먼저 정리한 후 조정해 주세요.`, "COUNT_HOLD")
              seq += 1
              const txNo = `ADJ-${yyyymmdd}-${String(seq).padStart(4, "0")}`
              await tx.inventoryTransaction.create({
                data: {
                  tenantId, itemId: balance.itemId, lotId: balance.lotId,
                  fromLocationId: diffQty < 0 ? balance.warehouseId : null, toLocationId: diffQty > 0 ? balance.warehouseId : null,
                  txNo, txType: TransactionType.ADJUST, qty: diffQty, refType: STOCK_ADJUSTMENT_REF_TYPE, refId: balance.id,
                  note: `재고실사 조정 | 실사번호:${count.countNo} | 현재고:${currentQty} 실사:${physicalQty} 차이:${diffQty >= 0 ? "+" : ""}${diffQty} | 사유:${reason}`,
                  txAt: now,
                },
              })
              await tx.inventoryBalance.update({ where: { id: balance.id }, data: { qtyOnHand: physicalQty, qtyAvailable: round6(physicalQty - qtyHold) } })
              await tx.stockCountLine.update({ where: { id: line.id }, data: { reason, adjustTxNo: txNo, adjustedDiff: diffQty, adjustedAt: now } })
              await recordAuditLog(tx, {
                tenantId, actor, entityType: "InventoryBalance", entityId: balance.id, action: "UPDATE", menuName: "재고조정",
                beforeData: { balanceId: balance.id, qtyOnHand: currentQty, qtyHold, qtyAvailable: num(balance.qtyAvailable) },
                afterData: { countNo: count.countNo, itemId: balance.itemId, lotId: balance.lotId, currentQty, physicalQty, diffQty, reason, txNo },
              })
              adjustedCount += 1
            }
            if (excludeReason && uncountedLines.length > 0) {
              await tx.stockCountLine.updateMany({ where: { id: { in: uncountedLines.map((l) => l.id) } }, data: { reason: `[미실사 제외] ${excludeReason}` } })
            }
            await tx.stockCount.update({ where: { id: count.id }, data: { status: "CONFIRMED", confirmedAt: now, confirmedById: actor.profileId, confirmedByName: actor.name, confirmRequestId: requestId } })
            await recordAuditLog(tx, {
              tenantId, actor, entityType: "StockCount", entityId: count.id, action: "UPDATE", menuName: "재고실사",
              beforeData: { status: "IN_PROGRESS" },
              afterData: { status: "CONFIRMED", countNo: count.countNo, adjustedCount, unchangedCount, uncountedCount: count.lines.length - counted.length, ...(excludeReason && uncountedLines.length > 0 ? { uncountedExcludedReason: excludeReason } : {}), requestId },
            })
            return { adjustedCount, unchangedCount, uncountedCount: count.lines.length - counted.length }
          })
        } catch (e) {
          lastError = e
          if (!isUniqueConstraintError(e, ["tenantId", "txNo"]) || attempt >= BUSINESS_NUMBER_MAX_ATTEMPTS - 1) break
        }
      }
      throw lastError
    })
    revalidatePath("/app/mes/inventory")
    revalidatePath("/app/mes/inventory/stock-count")
    revalidatePath("/app/mes/inventory-transactions")
    return actionOk(result)
  } catch (e) {
    return actionError(e, "재고실사를 확정하지 못했습니다. 잠시 후 다시 시도해 주세요.", "confirmStockCount")
  }
}

export async function cancelStockCount(countId: string, reason: string): Promise<ActionResult> {
  try {
    await requireResourcePermission("INVENTORY", "UPDATE")
    const actor = await requireRole("ADMIN")
    const tenantId = actor.tenantId
    const why = reason?.trim()
    if (!why) throw new UserError("취소 사유를 입력해 주세요.", "COUNT_REASON")
    await prisma.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`COUNT-CONFIRM|${tenantId}|${countId}`}))`
      const count = await tx.stockCount.findFirst({ where: { id: countId, tenantId } })
      if (!count) throw new UserError("재고실사를 찾을 수 없습니다.", "COUNT_NOT_FOUND")
      if (count.status !== "IN_PROGRESS") throw new UserError("진행 중인 재고실사만 취소할 수 있습니다. 확정된 실사는 별도의 재고조정으로 정정해 주세요.", "COUNT_STATE")
      await tx.stockCount.update({ where: { id: countId }, data: { status: "CANCELLED", cancelReason: why } })
      await recordAuditLog(tx, { tenantId, actor, entityType: "StockCount", entityId: countId, action: "UPDATE", menuName: "재고실사", beforeData: { status: "IN_PROGRESS" }, afterData: { status: "CANCELLED", reason: why } })
    })
    revalidatePath("/app/mes/inventory/stock-count")
    return actionOk()
  } catch (e) {
    return actionError(e, "재고실사를 취소하지 못했습니다. 잠시 후 다시 시도해 주세요.", "cancelStockCount")
  }
}
