"use server"

/**
 * 창고 간 재고이동 (D-02). 대원정밀 transferInventoryStock 기준 + NMES 정책:
 *  - 이동 확정 시 출발 차감·도착 가산을 한 트랜잭션에서 즉시 반영(이동 중 상태·승인 단계 없음), 전체 수량 보존, LOT 번호 유지
 *  - 같은 사업장 안의 창고 간 이동만 허용(사업장 간 이동은 미지원). 잔고가 위치(Location) 단위로 관리되지 않으므로 위치 간 이동은 지원하지 않음
 *  - 이동 가능 수량 = 가용재고(보류 제외) − 출하 예정(PLANNED) 예약. 부족하면 차단
 *  - 요청 ID 로 중복 요청 방지, 출발·도착 잔고를 id 순으로 함께 잠가 동시 이동(양방향 포함)·출고·출하와 교착 없이 직렬화
 *  - 취소는 기존 거래를 지우지 않고 역거래(TRANSFER)를 만든다. 이동 후 소비·출하·재이동된 수량은 되돌리지 않는다(역이동 가능 수량 검증)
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
import { actionError } from "@/lib/errors/action-result"

const TRANSFER_REF = "STOCK_TRANSFER"
const REVERSAL_REF = "STOCK_TRANSFER_REVERSAL"

export type StockTransferInput = {
  balanceId: string
  toWarehouseId: string
  qty: number
  reason: string
  requestId: string
}
export type StockTransferResult = { success: boolean; error?: string; txNo?: string; qty?: number; duplicate?: boolean }
export type TransferWarehouseOption = { id: string; code: string; name: string; siteId: string; siteName: string }
export type StockTransferReverseInput = { transactionId: string; reason: string }
export type StockTransferHistoryRow = {
  id: string
  txNo: string
  txAt: string
  kind: "TRANSFER" | "REVERSAL"
  itemCode: string
  itemName: string
  lotNo: string | null
  qty: number
  fromWarehouse: string
  toWarehouse: string
  note: string | null
  /** 이미 역거래로 취소된 이동인지(원 이동 행에만 true) */
  reversed: boolean
}

export async function getTransferWarehouses(): Promise<TransferWarehouseOption[]> {
  await requireResourceReadAccess("INVENTORY")
  const tenantId = await getTenantId()
  const rows = await prisma.warehouse.findMany({
    where: { tenantId },
    select: { id: true, code: true, name: true, siteId: true, site: { select: { name: true } } },
    orderBy: [{ siteId: "asc" }, { code: "asc" }],
  })
  return rows.map((w) => ({ id: w.id, code: w.code, name: w.name, siteId: w.siteId, siteName: w.site.name }))
}

type Tx = Parameters<Parameters<typeof prisma.$transaction>[0]>[0]

async function nextTransferTxNo(tx: Tx, tenantId: string): Promise<string> {
  const { yyyymmdd } = kstDateParts()
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`TRF|${tenantId}|${yyyymmdd}`}))`
  const last = await tx.inventoryTransaction.findFirst({
    where: { tenantId, txNo: { startsWith: `TRF-${yyyymmdd}` } },
    orderBy: { txNo: "desc" },
    select: { txNo: true },
  })
  const seq = last ? (parseInt(last.txNo.split("-")[2] ?? "0", 10) || 0) + 1 : 1
  return `TRF-${yyyymmdd}-${String(seq).padStart(4, "0")}`
}

/** 출하 예정(PLANNED)으로 이미 잡힌 수량 — 이동·역이동 가능 수량에서 뺀다 */
async function plannedShipmentQty(tx: Tx, tenantId: string, warehouseId: string, itemId: string, lotId: string | null): Promise<number> {
  const agg = await tx.shipmentItem.aggregate({
    where: { itemId, lotId, shipmentOrder: { tenantId, warehouseId, status: "PLANNED" } },
    _sum: { qty: true },
  })
  return Number(agg._sum.qty ?? 0)
}

/** 도착 잔고를 id 순으로 함께 잠그기 위해 출발·도착 잔고를 먼저 읽고(잠금 없이) 같이 잠근 뒤 다시 읽는다. */
async function moveQuantity(
  tx: Tx,
  args: {
    tenantId: string
    itemId: string
    lotId: string | null
    fromWarehouseId: string
    toWarehouseId: string
    toSiteId: string
    qty: number
    fromBalanceId: string
    unavailableMessage: (availableQty: number) => string
  },
) {
  const { tenantId, itemId, lotId, fromWarehouseId, toWarehouseId, qty } = args
  const destKey = `${tenantId}|${itemId}|${toWarehouseId}|${lotId ?? ""}`
  // 도착 잔고 생성 경합(LOT 없는 NULL 키 포함) 직렬화
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${destKey}))`
  const destPeek = await tx.inventoryBalance.findFirst({ where: { tenantId, itemId, warehouseId: toWarehouseId, lotId }, select: { id: true } })
  await lockInventoryBalancesForUpdate(tx, [args.fromBalanceId, destPeek?.id])

  const from = await tx.inventoryBalance.findFirstOrThrow({ where: { id: args.fromBalanceId, tenantId } })
  const onHandBefore = Number(from.qtyOnHand)
  const availableBefore = Number(from.qtyAvailable)
  const planned = await plannedShipmentQty(tx, tenantId, fromWarehouseId, itemId, lotId)
  const movable = Math.max(0, Math.min(availableBefore - planned, onHandBefore))
  if (qty > movable + 1e-9) throw new UserError(args.unavailableMessage(Number(movable.toFixed(6))), "TRANSFER_QTY")

  const dec = await tx.inventoryBalance.updateMany({
    where: { id: from.id, qtyAvailable: { gte: qty }, qtyOnHand: { gte: qty } },
    data: { qtyOnHand: { decrement: qty }, qtyAvailable: { decrement: qty } },
  })
  if (dec.count !== 1) throw new UserError("다른 작업으로 가용재고가 변경되었습니다. 다시 시도해 주세요.", "TRANSFER_CHANGED")

  let toBalanceId: string
  let toOnHandBefore = 0
  if (destPeek) {
    const dest = await tx.inventoryBalance.findFirstOrThrow({ where: { id: destPeek.id } })
    toBalanceId = dest.id
    toOnHandBefore = Number(dest.qtyOnHand)
    await tx.inventoryBalance.update({ where: { id: dest.id }, data: { qtyOnHand: { increment: qty }, qtyAvailable: { increment: qty } } })
  } else {
    const created = await tx.inventoryBalance.create({
      data: { tenantId, siteId: args.toSiteId, itemId, warehouseId: toWarehouseId, lotId, qtyOnHand: qty, qtyAvailable: qty, qtyHold: 0 },
    })
    toBalanceId = created.id
  }
  return { fromBalanceId: from.id, toBalanceId, onHandBefore, availableBefore, hold: Number(from.qtyHold), toOnHandBefore }
}

export async function transferInventoryStock(input: StockTransferInput): Promise<StockTransferResult> {
  try {
    await requireResourcePermission("INVENTORY", "UPDATE")
    const actor = await requireRole("MANAGER")
    const tenantId = actor.tenantId
    const balanceId = input.balanceId?.trim()
    const toWarehouseId = input.toWarehouseId?.trim()
    const reason = input.reason?.trim()
    const requestId = input.requestId?.trim()
    const qty = Number(Number(input.qty).toFixed(6))
    if (!balanceId) return { success: false, error: "출발 재고를 찾을 수 없습니다." }
    if (!toWarehouseId) return { success: false, error: "도착 창고를 선택해 주세요." }
    if (!reason) return { success: false, error: "이동 사유를 입력해 주세요." }
    if (!requestId) return { success: false, error: "요청 식별자가 없습니다. 팝업을 다시 열어 주세요." }
    if (!Number.isFinite(qty) || qty <= 0) return { success: false, error: "이동수량은 0보다 큰 숫자여야 합니다." }

    let finalTxNo: string | null = null
    let duplicate = false
    await withQuantityTransactionRetry(async () => {
      let lastError: unknown
      for (let attempt = 0; attempt < BUSINESS_NUMBER_MAX_ATTEMPTS; attempt++) {
        try {
          await prisma.$transaction(async (tx) => {
            // 같은 요청 ID 는 advisory lock 으로 직렬화한다. 잔고 행은 출발·도착을 id 순으로 함께 잠그기 전에는 잠그지 않는다
            // (먼저 출발 잔고만 잠그면 A→B 와 B→A 가 동시에 올 때 서로 기다리는 교착이 생긴다).
            await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`TRF-REQ|${tenantId}|${requestId}`}))`
            const peek = await tx.inventoryBalance.findFirst({ where: { id: balanceId, tenantId }, select: { id: true } })
            if (!peek) throw new UserError("출발 재고를 찾을 수 없습니다.", "TRANSFER_NOT_FOUND")
            const prior = await tx.inventoryTransaction.findFirst({ where: { tenantId, refType: TRANSFER_REF, refId: requestId }, select: { txNo: true } })
            if (prior) {
              finalTxNo = prior.txNo
              duplicate = true
              return
            }
            const from = await tx.inventoryBalance.findFirst({
              where: { id: balanceId, tenantId },
              include: {
                item: { select: { id: true, code: true, isLotTracked: true } },
                warehouse: { select: { id: true, siteId: true, code: true, name: true } },
                lot: { select: { id: true, itemId: true, status: true } },
              },
            })
            if (!from) throw new UserError("출발 재고를 찾을 수 없습니다.", "TRANSFER_NOT_FOUND")
            if (from.item.isLotTracked && !from.lotId) throw new UserError("LOT 관리 품목의 LOT 미지정 재고는 이동할 수 없습니다.", "TRANSFER_LOT")
            if (from.lotId && (!from.lot || from.lot.itemId !== from.itemId)) throw new UserError("재고의 LOT 정보가 품목과 일치하지 않습니다.", "TRANSFER_LOT")
            if (from.warehouseId === toWarehouseId) throw new UserError("출발 창고와 도착 창고가 같습니다.", "TRANSFER_SAME")
            const toWarehouse = await tx.warehouse.findFirst({ where: { id: toWarehouseId, tenantId }, select: { id: true, siteId: true, code: true, name: true } })
            if (!toWarehouse) throw new UserError("도착 창고를 찾을 수 없습니다.", "TRANSFER_NOT_FOUND")
            if (toWarehouse.siteId !== from.warehouse.siteId) throw new UserError("사업장이 다른 창고로는 이동할 수 없습니다. 같은 사업장의 창고를 선택해 주세요.", "TRANSFER_SITE")

            const moved = await moveQuantity(tx, {
              tenantId, itemId: from.itemId, lotId: from.lotId, fromWarehouseId: from.warehouseId, toWarehouseId: toWarehouse.id,
              toSiteId: toWarehouse.siteId, qty, fromBalanceId: from.id,
              unavailableMessage: (available) => `이동수량이 이동 가능 수량(${available})을 초과합니다. 보류수량과 출하 예정 수량은 이동할 수 없습니다.`,
            })
            const txNo = await nextTransferTxNo(tx, tenantId)
            await tx.inventoryTransaction.create({
              data: {
                tenantId, itemId: from.itemId, lotId: from.lotId, fromLocationId: from.warehouseId, toLocationId: toWarehouse.id, txNo,
                txType: TransactionType.TRANSFER, qty, refType: TRANSFER_REF, refId: requestId,
                note: `재고이동 | ${from.warehouse.code}→${toWarehouse.code} | 수량:${qty} | 사유:${reason} | 처리자:${actor.name}`,
                txAt: new Date(),
              },
            })
            await recordAuditLog(tx, {
              tenantId, actor, entityType: "InventoryBalance", entityId: from.id, action: "UPDATE", menuName: "재고이동",
              beforeData: { fromWarehouseId: from.warehouseId, fromQtyOnHand: moved.onHandBefore, fromQtyAvailable: moved.availableBefore, qtyHold: moved.hold, toWarehouseId: toWarehouse.id, toQtyOnHand: moved.toOnHandBefore },
              afterData: { itemId: from.itemId, itemCode: from.item.code, lotId: from.lotId, qty, toBalanceId: moved.toBalanceId, reason, requestId, txNo },
            })
            finalTxNo = txNo
          })
          return
        } catch (e) {
          lastError = e
          if (!isUniqueConstraintError(e, ["tenantId", "txNo"]) || attempt >= BUSINESS_NUMBER_MAX_ATTEMPTS - 1) break
        }
      }
      if (lastError && isUniqueConstraintError(lastError, ["tenantId", "txNo"])) throw new UserError("재고이동번호 생성 중 중복이 반복되었습니다. 다시 시도해 주세요.")
      throw lastError
    })
    revalidatePath("/app/mes/inventory")
    revalidatePath("/app/mes/material/stock")
    revalidatePath("/app/mes/inventory-transactions")
    return { success: true, txNo: finalTxNo ?? undefined, qty, duplicate }
  } catch (e) {
    return actionError(e, "재고이동 중 오류가 발생했습니다.", "transferInventoryStock")
  }
}

/** 확정된 이동을 취소: 기존 거래는 그대로 두고 반대 방향 TRANSFER 거래를 만든다. 이미 소비·출하·재이동된 수량은 되돌리지 않는다. */
export async function reverseInventoryTransfer(input: StockTransferReverseInput): Promise<StockTransferResult> {
  try {
    await requireResourcePermission("INVENTORY", "UPDATE")
    const actor = await requireRole("MANAGER")
    const tenantId = actor.tenantId
    const transactionId = input.transactionId?.trim()
    const reason = input.reason?.trim()
    if (!transactionId) return { success: false, error: "취소할 재고이동을 찾을 수 없습니다." }
    if (!reason) return { success: false, error: "취소 사유를 입력해 주세요." }

    let finalTxNo: string | null = null
    let duplicate = false
    let movedQty = 0
    await withQuantityTransactionRetry(async () => {
      let lastError: unknown
      for (let attempt = 0; attempt < BUSINESS_NUMBER_MAX_ATTEMPTS; attempt++) {
        try {
          await prisma.$transaction(async (tx) => {
            // 같은 이동의 취소 요청은 advisory lock 으로 직렬화(동시 취소 → 역거래 1건)
            await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`TRF-REV|${tenantId}|${transactionId}`}))`
            const original = await tx.inventoryTransaction.findFirst({
              where: { id: transactionId, tenantId, txType: TransactionType.TRANSFER, refType: TRANSFER_REF },
            })
            if (!original || !original.fromLocationId || !original.toLocationId) throw new UserError("취소할 재고이동을 찾을 수 없습니다.", "TRANSFER_NOT_FOUND")
            const qty = Number(original.qty)
            // 도착 잔고 기준으로 직렬화(같은 이동의 동시 취소·후속 출고와 경합)
            const destBalance = await tx.inventoryBalance.findFirst({ where: { tenantId, itemId: original.itemId, warehouseId: original.toLocationId, lotId: original.lotId } })
            if (!destBalance) throw new UserError("이동 후 도착 재고가 이미 모두 사용되어 취소할 수 없습니다.", "TRANSFER_REVERSE_QTY")
            const toWarehouse = await tx.warehouse.findFirstOrThrow({ where: { id: original.fromLocationId, tenantId }, select: { id: true, siteId: true, code: true } })
            const fromWarehouse = await tx.warehouse.findFirstOrThrow({ where: { id: original.toLocationId, tenantId }, select: { id: true, code: true } })

            const prior = await tx.inventoryTransaction.findFirst({ where: { tenantId, refType: REVERSAL_REF, refId: original.id }, select: { txNo: true } })
            if (prior) {
              finalTxNo = prior.txNo
              duplicate = true
              return
            }
            const moved = await moveQuantity(tx, {
              tenantId, itemId: original.itemId, lotId: original.lotId, fromWarehouseId: original.toLocationId, toWarehouseId: original.fromLocationId,
              toSiteId: toWarehouse.siteId, qty, fromBalanceId: destBalance.id,
              unavailableMessage: (available) => `이동 후 일부가 소비·출하·재이동되어 취소할 수 없습니다. 되돌릴 수 있는 수량: ${available} / 이동수량: ${qty}`,
            })
            // 잠금 후 같은 이동의 역거래가 이미 만들어졌는지 다시 확인(동시 취소)
            const again = await tx.inventoryTransaction.findFirst({ where: { tenantId, refType: REVERSAL_REF, refId: original.id }, select: { txNo: true } })
            if (again) throw new UserError("이미 취소된 재고이동입니다.", "TRANSFER_REVERSED")
            const txNo = await nextTransferTxNo(tx, tenantId)
            await tx.inventoryTransaction.create({
              data: {
                tenantId, itemId: original.itemId, lotId: original.lotId, fromLocationId: original.toLocationId, toLocationId: original.fromLocationId, txNo,
                txType: TransactionType.TRANSFER, qty, refType: REVERSAL_REF, refId: original.id,
                note: `재고이동 취소(역거래) | 원거래:${original.txNo} | ${fromWarehouse.code}→${toWarehouse.code} | 수량:${qty} | 사유:${reason} | 처리자:${actor.name}`,
                txAt: new Date(),
              },
            })
            await recordAuditLog(tx, {
              tenantId, actor, entityType: "InventoryTransaction", entityId: original.id, action: "UPDATE", menuName: "재고이동",
              beforeData: { originalTxNo: original.txNo, qty },
              afterData: { reversalTxNo: txNo, qty, reason, toBalanceId: moved.toBalanceId },
            })
            finalTxNo = txNo
            movedQty = qty
          })
          return
        } catch (e) {
          lastError = e
          if (!isUniqueConstraintError(e, ["tenantId", "txNo"]) || attempt >= BUSINESS_NUMBER_MAX_ATTEMPTS - 1) break
        }
      }
      if (lastError && isUniqueConstraintError(lastError, ["tenantId", "txNo"])) throw new UserError("재고이동번호 생성 중 중복이 반복되었습니다. 다시 시도해 주세요.")
      throw lastError
    })
    revalidatePath("/app/mes/inventory")
    revalidatePath("/app/mes/material/stock")
    revalidatePath("/app/mes/inventory-transactions")
    return { success: true, txNo: finalTxNo ?? undefined, qty: movedQty, duplicate }
  } catch (e) {
    return actionError(e, "재고이동 취소 중 오류가 발생했습니다.", "reverseInventoryTransfer")
  }
}

export async function getStockTransferHistory(filter: { from?: string; to?: string; limit?: number } = {}): Promise<StockTransferHistoryRow[]> {
  await requireResourceReadAccess("INVENTORY")
  const tenantId = await getTenantId()
  const from = filter.from ? new Date(`${filter.from}T00:00:00.000+09:00`) : undefined
  const to = filter.to ? new Date(`${filter.to}T23:59:59.999+09:00`) : undefined
  const rows = await prisma.inventoryTransaction.findMany({
    where: {
      tenantId,
      txType: TransactionType.TRANSFER,
      refType: { in: [TRANSFER_REF, REVERSAL_REF] },
      ...(from || to ? { txAt: { ...(from ? { gte: from } : {}), ...(to ? { lte: to } : {}) } } : {}),
    },
    include: { item: { select: { code: true, name: true } }, lot: { select: { lotNo: true } } },
    orderBy: { txAt: "desc" },
    take: Math.min(Math.max(filter.limit ?? 100, 1), 500),
  })
  const warehouseIds = Array.from(new Set(rows.flatMap((r) => [r.fromLocationId, r.toLocationId]).filter((id): id is string => !!id)))
  const warehouses = await prisma.warehouse.findMany({ where: { tenantId, id: { in: warehouseIds } }, select: { id: true, name: true } })
  const nameById = new Map(warehouses.map((w) => [w.id, w.name]))
  const reversedIds = new Set(
    (await prisma.inventoryTransaction.findMany({ where: { tenantId, refType: REVERSAL_REF }, select: { refId: true } })).map((r) => r.refId),
  )
  return rows.map((r) => ({
    id: r.id,
    txNo: r.txNo,
    txAt: r.txAt.toISOString(),
    kind: r.refType === REVERSAL_REF ? "REVERSAL" : "TRANSFER",
    itemCode: r.item.code,
    itemName: r.item.name,
    lotNo: r.lot?.lotNo ?? null,
    qty: Number(r.qty),
    fromWarehouse: (r.fromLocationId && nameById.get(r.fromLocationId)) || "-",
    toWarehouse: (r.toLocationId && nameById.get(r.toLocationId)) || "-",
    note: r.note,
    reversed: r.refType === TRANSFER_REF && reversedIds.has(r.id),
  }))
}
