"use server"


import { getErrorMessage } from "@/lib/utils"
import { prisma } from "@/lib/db/prisma"
import { TransactionType } from "@prisma/client"
import { revalidatePath } from "next/cache"
import { getTenantId, requireRole } from "@/lib/auth"
import { requireResourcePermission, requireResourceReadAccess } from "@/lib/auth/role-permissions"
import { BUSINESS_NUMBER_MAX_ATTEMPTS, isUniqueConstraintError, kstDateParts } from "@/lib/business-numbering"
import { lockInventoryBalancesForUpdate, withQuantityTransactionRetry } from "@/lib/quantity-concurrency"
import { generateTxNo, STOCK_ADJUSTMENT_REF_TYPE, type InventoryBalanceWithDetails, type InventoryTransactionWithDetails, type LotBalanceDetail, type GroupedMaterialStock, type InventoryLotBalanceDetail, type GroupedInventoryStock, type StockAdjustmentInput, type StockAdjustmentResult, type StockAdjustmentHistoryRow } from "./inventory.internal"
import { getMaterialInventoryBalances } from "./inventory.internal"
export type { InventoryBalanceWithDetails, InventoryTransactionWithDetails, LotBalanceDetail, GroupedMaterialStock, InventoryLotBalanceDetail, GroupedInventoryStock, StockAdjustmentInput, StockAdjustmentResult, StockAdjustmentHistoryRow } from "./inventory.internal"



export async function getGroupedMaterialInventoryBalances(): Promise<GroupedMaterialStock[]> {
  await requireResourceReadAccess("INVENTORY")
  const balances = await getMaterialInventoryBalances()

  type Accumulator = {
    group: GroupedMaterialStock
    lotIdSet: Set<string>
    warehouseIdSet: Set<string>
  }
  const groupMap = new Map<string, Accumulator>()

  for (const balance of balances) {
    const lotDetail: LotBalanceDetail = {
      balanceId: balance.id,
      lotId: balance.lotId,
      lotNo: balance.lot?.lotNo ?? null,
      warehouseId: balance.warehouseId,
      warehouseCode: balance.warehouse.code,
      warehouseName: balance.warehouse.name,
      siteId: balance.warehouse.siteId,
      siteName: balance.warehouse.site.name,
      qtyOnHand: balance.qtyOnHand,
      qtyAvailable: balance.qtyAvailable,
      qtyHold: balance.qtyHold,
      manufactureDate: balance.lot?.manufactureDate instanceof Date
        ? balance.lot.manufactureDate.toISOString()
        : null,
      expiryDate: balance.lot?.expiryDate instanceof Date
        ? balance.lot.expiryDate.toISOString()
        : null,
      lastReceiptAt: balance.lastReceiptAt instanceof Date
        ? balance.lastReceiptAt.toISOString()
        : null,
      lastIssueAt: balance.lastIssueAt instanceof Date
        ? balance.lastIssueAt.toISOString()
        : null,
    }

    const isUnlotted = (balance.item.isLotTracked ?? false) && !balance.lotId && balance.qtyOnHand > 0

    const existing = groupMap.get(balance.itemId)
    if (existing) {
      existing.group.totalQtyOnHand += balance.qtyOnHand
      existing.group.totalQtyAvailable += balance.qtyAvailable
      existing.group.totalQtyHold += balance.qtyHold
      if (balance.lotId) existing.lotIdSet.add(balance.lotId)
      existing.warehouseIdSet.add(balance.warehouseId)
      if (isUnlotted) existing.group.hasUnlottedStock = true
      existing.group.lotBalances.push(lotDetail)
    } else {
      const lotIdSet = new Set<string>()
      const warehouseIdSet = new Set<string>()
      if (balance.lotId) lotIdSet.add(balance.lotId)
      warehouseIdSet.add(balance.warehouseId)
      groupMap.set(balance.itemId, {
        group: {
          itemId: balance.itemId,
          itemCode: balance.item.code,
          itemName: balance.item.name,
          itemType: balance.item.itemType,
          itemSpec: balance.item.spec ?? null,
          uom: balance.item.uom,
          isLotTracked: balance.item.isLotTracked ?? false,
          totalQtyOnHand: balance.qtyOnHand,
          totalQtyAvailable: balance.qtyAvailable,
          totalQtyHold: balance.qtyHold,
          lotCount: 0,
          warehouseCount: 0,
          hasUnlottedStock: isUnlotted,
          lotBalances: [lotDetail],
        },
        lotIdSet,
        warehouseIdSet,
      })
    }
  }

  return Array.from(groupMap.values())
    .map(({ group, lotIdSet, warehouseIdSet }) => {
      group.lotCount = lotIdSet.size
      group.warehouseCount = warehouseIdSet.size
      // 행별 Decimal 수량을 Number 로 더한 합계의 부동소수 오차를 DB 자릿수(6자리)로 정리한다(화면 표시값과 엑셀 값 일치).
      group.totalQtyOnHand = Math.round(group.totalQtyOnHand * 1e6) / 1e6
      group.totalQtyAvailable = Math.round(group.totalQtyAvailable * 1e6) / 1e6
      group.totalQtyHold = Math.round(group.totalQtyHold * 1e6) / 1e6
      return group
    })
    .sort((a, b) => a.itemCode.localeCompare(b.itemCode))
}


export async function getGroupedInventoryBalances(): Promise<GroupedInventoryStock[]> {
  await requireResourceReadAccess("INVENTORY")
  const tenantId = await getTenantId()
  const rows = await prisma.inventoryBalance.findMany({
    where: {
      tenantId,
      item: { tenantId },
      site: { tenantId },
      warehouse: { tenantId },
      OR: [{ lotId: null }, { lot: { tenantId } }],
    },
    include: {
      warehouse: { include: { site: true } },
      item: { select: { id: true, tenantId: true, code: true, name: true, itemType: true, uom: true, spec: true, isLotTracked: true } },
      lot: { select: { id: true, tenantId: true, lotNo: true } },
    },
    orderBy: { item: { code: "asc" } },
  })

  type Acc = { group: GroupedInventoryStock; lotIdSet: Set<string>; warehouseIdSet: Set<string> }
  const groupMap = new Map<string, Acc>()

  for (const b of rows) {
    const qtyOnHand = Number(b.qtyOnHand)
    const qtyAvailable = Number(b.qtyAvailable)
    const qtyHold = Number(b.qtyHold)
    const isLotTracked = b.item.isLotTracked ?? false
    const isUnlotted = isLotTracked && !b.lotId && qtyOnHand > 0

    const balanceDetail: InventoryLotBalanceDetail = {
      balanceId: b.id,
      lotId: b.lotId,
      lotNo: b.lot?.lotNo ?? null,
      warehouseId: b.warehouseId,
      warehouseCode: b.warehouse.code,
      warehouseName: b.warehouse.name,
      siteId: b.warehouse.siteId,
      siteName: b.warehouse.site.name,
      qtyOnHand,
      qtyAvailable,
      qtyHold,
    }

    const existing = groupMap.get(b.itemId)
    if (existing) {
      existing.group.totalQtyOnHand += qtyOnHand
      existing.group.totalQtyAvailable += qtyAvailable
      existing.group.totalQtyHold += qtyHold
      if (b.lotId) existing.lotIdSet.add(b.lotId)
      existing.warehouseIdSet.add(b.warehouseId)
      if (isUnlotted) existing.group.hasUnlottedStock = true
      existing.group.balances.push(balanceDetail)
    } else {
      const lotIdSet = new Set<string>()
      const warehouseIdSet = new Set<string>()
      if (b.lotId) lotIdSet.add(b.lotId)
      warehouseIdSet.add(b.warehouseId)
      groupMap.set(b.itemId, {
        group: {
          itemId: b.itemId,
          itemCode: b.item.code,
          itemName: b.item.name,
          itemType: b.item.itemType,
          itemSpec: b.item.spec ?? null,
          uom: b.item.uom,
          isLotTracked,
          totalQtyOnHand: qtyOnHand,
          totalQtyAvailable: qtyAvailable,
          totalQtyHold: qtyHold,
          lotCount: 0,
          warehouseCount: 0,
          hasUnlottedStock: isUnlotted,
          balances: [balanceDetail],
        },
        lotIdSet,
        warehouseIdSet,
      })
    }
  }

  return Array.from(groupMap.values())
    .map(({ group, lotIdSet, warehouseIdSet }) => {
      group.lotCount = lotIdSet.size
      group.warehouseCount = warehouseIdSet.size
      // 행별 Decimal 수량을 Number 로 더한 합계의 부동소수 오차를 DB 자릿수(6자리)로 정리한다(화면 표시값과 엑셀 값 일치).
      group.totalQtyOnHand = Math.round(group.totalQtyOnHand * 1e6) / 1e6
      group.totalQtyAvailable = Math.round(group.totalQtyAvailable * 1e6) / 1e6
      group.totalQtyHold = Math.round(group.totalQtyHold * 1e6) / 1e6
      return group
    })
    .sort((a, b) => a.itemCode.localeCompare(b.itemCode))
}



// ─── 트랜잭션 이력 조회 (최신 200건) ──────────────────────────────────────────

export async function getInventoryTransactions(): Promise<InventoryTransactionWithDetails[]> {
  await requireResourceReadAccess("INVENTORY_TXN")
  const tenantId = await getTenantId()
  const rows = await prisma.inventoryTransaction.findMany({
    where: {
      tenantId,
      item: { tenantId },
      OR: [{ lotId: null }, { lot: { tenantId } }],
      AND: [
        { OR: [{ fromLocationId: null }, { fromLocation: { tenantId } }] },
        { OR: [{ toLocationId: null }, { toLocation: { tenantId } }] },
      ],
    },
    include: {
      item: { select: { id: true, tenantId: true, code: true, name: true, itemType: true, uom: true, spec: true } },
      lot: { select: { id: true, tenantId: true, lotNo: true } },
      fromLocation: { select: { id: true, tenantId: true, code: true, name: true } },
      toLocation: { select: { id: true, tenantId: true, code: true, name: true } },
      workOrderMaterialLots: {
        select: {
          id: true,
          manufacturingNo: true,
          workOrder: { select: { id: true, orderNo: true, manufacturingNo: true } },
        },
      },
    },
    orderBy: { txAt: "desc" },
    take: 200,
  })
  return rows.map((t) => ({
    ...t,
    qty: Number(t.qty),
    workOrderLinks: t.workOrderMaterialLots,
  }))
}


export async function adjustInventoryStock(
  input: StockAdjustmentInput
): Promise<StockAdjustmentResult> {
  await requireResourcePermission("INVENTORY", "UPDATE")
  // 권한: 의료기기 재고 보정은 책임자 권한(MANAGER 이상)으로 제한.
  let actor
  try {
    actor = await requireRole("MANAGER")
  } catch {
    return { success: false, error: "재고조정 권한이 없습니다. (MANAGER 이상 필요)" }
  }
  const tenantId = actor.tenantId
  const balanceId = input.balanceId?.trim()
  const reason = input.reason?.trim()
  const note = input.note?.trim() || null

  if (!balanceId) {
    return { success: false, error: "재고를 찾을 수 없습니다." }
  }
  if (!reason) {
    return { success: false, error: "재고조정 사유를 입력해 주세요." }
  }
  if (!Number.isFinite(input.physicalQty) || input.physicalQty < 0) {
    return { success: false, error: "실사수량은 0 이상의 숫자여야 합니다." }
  }

  try {
    let finalTxNo: string | null = null
    const result = await withQuantityTransactionRetry(async () => {
      let lastError: unknown
      for (let attempt = 0; attempt < BUSINESS_NUMBER_MAX_ATTEMPTS; attempt++) {
        const txNo = await generateTxNo(tenantId, TransactionType.ADJUST)
        try {
          return await prisma.$transaction(async (tx) => {
            const ownedBalance = await tx.inventoryBalance.findFirst({
              where: { id: balanceId, tenantId },
              select: { id: true },
            })
            if (!ownedBalance) {
              throw new Error("재고를 찾을 수 없습니다.")
            }

            await lockInventoryBalancesForUpdate(tx, [balanceId])

            const balance = await tx.inventoryBalance.findFirst({
              where: { id: balanceId, tenantId },
              include: {
                item: { select: { id: true, tenantId: true, code: true, name: true, isLotTracked: true } },
                site: { select: { id: true, tenantId: true } },
                warehouse: { select: { id: true, tenantId: true, siteId: true } },
                lot: { select: { id: true, tenantId: true, itemId: true, status: true } },
              },
            })
            if (!balance) {
              throw new Error("재고를 찾을 수 없습니다.")
            }
            if (
              balance.item.tenantId !== tenantId ||
              balance.site.tenantId !== tenantId ||
              balance.warehouse.tenantId !== tenantId ||
              balance.warehouse.siteId !== balance.siteId
            ) {
              throw new Error("재고의 테넌트/사업장 기준정보가 올바르지 않습니다.")
            }
            if (balance.item.isLotTracked && !balance.lotId) {
              throw new Error("LOT 관리 품목의 LOT 미지정 재고는 재고조정할 수 없습니다.")
            }
            if (balance.lotId) {
              if (!balance.lot || balance.lot.tenantId !== tenantId || balance.lot.itemId !== balance.itemId) {
                throw new Error("재고의 LOT 정보가 품목 또는 테넌트와 일치하지 않습니다.")
              }
            }

            const currentQty = Number(balance.qtyOnHand)
            const qtyAvailableBefore = Number(balance.qtyAvailable)
            const qtyHold = Number(balance.qtyHold)
            const physicalQty = input.physicalQty
            const diffQty = Number((physicalQty - currentQty).toFixed(6))

            if (diffQty === 0) {
              throw new Error("실사수량이 현재고와 동일하여 조정할 내역이 없습니다.")
            }
            if (physicalQty < qtyHold) {
              throw new Error("실사수량이 현재 보류수량보다 작습니다. 보류 상태를 먼저 정리한 후 재고조정해 주세요.")
            }

            const qtyAvailableAfter = Number((physicalQty - qtyHold).toFixed(6))

            await tx.inventoryTransaction.create({
              data: {
                tenantId,
                itemId: balance.itemId,
                lotId: balance.lotId,
                fromLocationId: diffQty < 0 ? balance.warehouseId : null,
                toLocationId: diffQty > 0 ? balance.warehouseId : null,
                txNo,
                txType: TransactionType.ADJUST,
                qty: diffQty,
                refType: STOCK_ADJUSTMENT_REF_TYPE,
                refId: balance.id,
                note:
                  `재고실사 조정 | 현재고:${currentQty} 실사:${physicalQty} 차이:${diffQty >= 0 ? "+" : ""}${diffQty} | 사유:${reason}` +
                  (note ? ` | 비고:${note}` : ""),
                txAt: new Date(),
              },
            })

            await tx.inventoryBalance.update({
              where: { id: balance.id },
              data: {
                qtyOnHand: physicalQty,
                qtyAvailable: qtyAvailableAfter,
              },
            })

            await tx.auditLog.create({
              data: {
                tenantId,
                actorId: actor.profileId,
                actorType: "USER",
                actorLabel: actor.name,
                entityType: "InventoryBalance",
                entityId: balance.id,
                action: "UPDATE",
                menuName: "재고조정",
                beforeData: {
                  balanceId: balance.id,
                  siteId: balance.siteId,
                  warehouseId: balance.warehouseId,
                  itemId: balance.itemId,
                  itemCode: balance.item.code,
                  lotId: balance.lotId,
                  qtyOnHand: currentQty,
                  qtyHold,
                  qtyAvailable: qtyAvailableBefore,
                },
                afterData: {
                  balanceId: balance.id,
                  siteId: balance.siteId,
                  warehouseId: balance.warehouseId,
                  itemId: balance.itemId,
                  itemCode: balance.item.code,
                  lotId: balance.lotId,
                  currentQty,
                  physicalQty,
                  diffQty,
                  qtyHold,
                  qtyAvailableBefore,
                  qtyAvailableAfter,
                  reason,
                  note,
                  txNo,
                },
              },
            })

            finalTxNo = txNo
            return { currentQty, physicalQty, diffQty }
          })
        } catch (e) {
          lastError = e
          if (!isUniqueConstraintError(e, ["tenantId", "txNo"]) || attempt >= BUSINESS_NUMBER_MAX_ATTEMPTS - 1) break
        }
      }
      if (lastError && isUniqueConstraintError(lastError, ["tenantId", "txNo"])) {
        throw new Error("재고조정번호 생성 중 중복이 반복되었습니다. 다시 시도해 주세요.")
      }
      throw lastError
    })

    revalidatePath("/app/mes/inventory")
    revalidatePath("/app/mes/material/stock")
    revalidatePath("/app/mes/inventory-transactions")

    return {
      success: true,
      txNo: finalTxNo ?? undefined,
      currentQty: result.currentQty,
      physicalQty: result.physicalQty,
      diffQty: result.diffQty,
      direction: result.diffQty > 0 ? "INCREASE" : "DECREASE",
    }
  } catch (e) {
    return {
      success: false,
      error: getErrorMessage(e),
    }
  }
}
