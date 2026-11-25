// "use server" 파일 밖에 둔 서버 전용 코드(외부에서 서버 액션으로 호출할 수 없다). 원본: inventory.actions.ts


import { prisma } from "@/lib/db/prisma"
import { TransactionType } from "@prisma/client"
import { revalidatePath } from "next/cache"
import { getTenantId, requireRole } from "@/lib/auth"
import { requireResourcePermission, requireResourceReadAccess } from "@/lib/auth/role-permissions"
import { BUSINESS_NUMBER_MAX_ATTEMPTS, isUniqueConstraintError, kstDateParts } from "@/lib/business-numbering"
import { lockInventoryBalancesForUpdate, withQuantityTransactionRetry } from "@/lib/quantity-concurrency"


// ─── Types ────────────────────────────────────────────────────────────────────

export type InventoryBalanceWithDetails = {
  id: string
  tenantId: string
  siteId: string
  warehouseId: string
  itemId: string
  lotId: string | null
  qtyOnHand: number
  qtyAvailable: number
  qtyHold: number
  updatedAt: Date
  lastReceiptAt: Date | null
  lastIssueAt: Date | null
  warehouse: { id: string; code: string; name: string; siteId: string; site: { id: string; code: string; name: string } }
  item: { id: string; code: string; name: string; itemType: string; uom: string; spec: string | null; isLotTracked?: boolean; status?: string }
  lot: { id: string; lotNo: string; manufactureDate: Date | null; expiryDate: Date | null } | null
}

export type InventoryTransactionWithDetails = {
  id: string
  tenantId: string
  itemId: string
  lotId: string | null
  fromLocationId: string | null
  toLocationId: string | null
  txNo: string
  txType: TransactionType
  qty: number
  refType: string | null
  refId: string | null
  note: string | null
  txAt: Date
  item: { id: string; code: string; name: string; itemType: string; uom: string; spec: string | null }
  lot: { id: string; lotNo: string } | null
  fromLocation: { id: string; code: string; name: string } | null
  toLocation: { id: string; code: string; name: string } | null
  workOrderLinks: {
    id: string
    manufacturingNo: string | null
    workOrder: { id: string; orderNo: string; manufacturingNo: string | null } | null
  }[]
}

// ─── 품목 기준 그룹화 재고 ─────────────────────────────────────────────────────

export type LotBalanceDetail = {
  balanceId: string
  lotId: string | null
  lotNo: string | null
  warehouseId: string
  warehouseCode: string
  warehouseName: string
  siteId: string
  siteName: string
  qtyOnHand: number
  qtyAvailable: number
  qtyHold: number
  manufactureDate: string | null
  expiryDate: string | null
  lastReceiptAt: string | null
  lastIssueAt: string | null
}

export type GroupedMaterialStock = {
  itemId: string
  itemCode: string
  itemName: string
  itemType: string
  itemSpec: string | null
  uom: string
  isLotTracked: boolean
  totalQtyOnHand: number
  totalQtyAvailable: number
  totalQtyHold: number
  lotCount: number           // distinct non-null lotId count
  warehouseCount: number     // distinct warehouseId count
  hasUnlottedStock: boolean  // isLotTracked=true AND lotId=null row with qty > 0
  lotBalances: LotBalanceDetail[]
}

// ─── 전체 품목 기준 그룹화 재고 ───────────────────────────────────────────────

export type InventoryLotBalanceDetail = {
  balanceId: string
  lotId: string | null
  lotNo: string | null
  warehouseId: string
  warehouseCode: string
  warehouseName: string
  siteId: string
  siteName: string
  qtyOnHand: number
  qtyAvailable: number
  qtyHold: number
}

export type GroupedInventoryStock = {
  itemId: string
  itemCode: string
  itemName: string
  itemType: string
  itemSpec: string | null
  uom: string
  isLotTracked: boolean
  totalQtyOnHand: number
  totalQtyAvailable: number
  totalQtyHold: number
  lotCount: number
  warehouseCount: number
  hasUnlottedStock: boolean
  balances: InventoryLotBalanceDetail[]
}

// ─── txNo 생성 ────────────────────────────────────────────────────────────────

export async function generateTxNo(tenantId: string, txType: TransactionType): Promise<string> {
  const prefix = {
    RECEIPT: "RCP",
    ISSUE: "ISS",
    TRANSFER: "TRF",
    ADJUST: "ADJ",
    RETURN: "RTN",
    SCRAP: "SCR",
    SUPPLIER_RETURN: "SRT",
  }[txType] ?? "TXN"

  const { yyyymmdd } = kstDateParts()

  const last = await prisma.inventoryTransaction.findFirst({
    where: {
      tenantId,
      txNo: { startsWith: `${prefix}-${yyyymmdd}` },
    },
    orderBy: { txNo: "desc" },
    select: { txNo: true },
  })

  const seq = last ? (parseInt(last.txNo.split("-")[2] ?? "0", 10) || 0) + 1 : 1
  return `${prefix}-${yyyymmdd}-${String(seq).padStart(4, "0")}`
}

// ─── 재고실사/재고조정 (의료기기 추적성 보존) ──────────────────────────────────
//
// 고객사 실사 결과와 MES 재고가 다를 때 보정하는 기능.
// 설계 원칙:
//   1) qtyOnHand를 단순 덮어쓰기(set)하지 않는다. 차이수량(diff)만큼 증감한다.
//   2) 기존 입출고 InventoryTransaction은 수정/삭제하지 않는다.
//      차이수량만 refType=STOCK_ADJUSTMENT 인 ADJUST 트랜잭션으로 1건 신규 기록한다.
//   3) 누가/언제/무엇을/사유 를 AuditLog 로 남긴다.
//   4) LOT 관리 품목은 LOT 선택 필수. 비LOT 품목은 창고 기준.
//   5) qtyHold(예약 수량)는 보존하고 qtyAvailable만 재계산한다.
//   6) 라벨 재발행과 분리: 이 액션은 수량 보정만 수행한다.

export const STOCK_ADJUSTMENT_REF_TYPE = "STOCK_ADJUSTMENT"

export type StockAdjustmentInput = {
  balanceId: string
  physicalQty: number // 실사수량
  reason: string      // 조정 사유 (필수)
  note?: string | null
}

export type StockAdjustmentResult = {
  success: boolean
  error?: string
  txNo?: string
  currentQty?: number
  physicalQty?: number
  diffQty?: number
  direction?: "INCREASE" | "DECREASE"
}

// ─── 재고조정 이력 조회 ────────────────────────────────────────────────────────

export type StockAdjustmentHistoryRow = {
  id: string
  txNo: string
  txAt: string
  itemCode: string
  itemName: string
  lotNo: string | null
  warehouseName: string | null
  diffQty: number
  note: string | null
}


// ─── 재고현황 조회 ─────────────────────────────────────────────────────────────

export async function getInventoryBalances(): Promise<InventoryBalanceWithDetails[]> {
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
      item: { select: { id: true, tenantId: true, code: true, name: true, itemType: true, uom: true, spec: true, isLotTracked: true, status: true } },
      lot: { select: { id: true, tenantId: true, lotNo: true, manufactureDate: true, expiryDate: true } },
    },
    orderBy: [
      { warehouse: { name: "asc" } },
      { item: { code: "asc" } },
    ],
  })
  return rows.map((b) => ({
    ...b,
    qtyOnHand:    Number(b.qtyOnHand),
    qtyAvailable: Number(b.qtyAvailable),
    qtyHold:      Number(b.qtyHold),
    lastReceiptAt: null,
    lastIssueAt: null,
  }))
}


export async function getMaterialInventoryBalances(): Promise<InventoryBalanceWithDetails[]> {
  const tenantId = await getTenantId()
  const rows = await prisma.inventoryBalance.findMany({
    where: {
      tenantId,
      // 자재재고 = 원자재·소모품 + 구매입고(PO RECEIPT) 이력이 있는 반제품(A-18).
      // 반제품·완제품 전체를 넣지 않고, 실제로 발주 입고된 반제품만 포함한다.
      item: {
        tenantId,
        OR: [
          { itemType: { in: ["RAW_MATERIAL", "CONSUMABLE"] } },
          {
            itemType: "SEMI_FINISHED",
            inventoryTxns: { some: { tenantId, txType: "RECEIPT", refType: "PURCHASE_ORDER" } },
          },
        ],
      },
      site: { tenantId },
      warehouse: { tenantId },
      OR: [{ lotId: null }, { lot: { tenantId } }],
    },
    include: {
      warehouse: { include: { site: true } },
      // item: true → 필요 필드만 select (code/name/itemType/uom만 사용됨)
      item: { select: { id: true, tenantId: true, code: true, name: true, itemType: true, uom: true, spec: true, isLotTracked: true, status: true } },
      lot: { select: { id: true, tenantId: true, lotNo: true, manufactureDate: true, expiryDate: true } },
    },
    orderBy: [
      { warehouse: { name: "asc" } },
      { item: { code: "asc" } },
    ],
  })
  const txRows = await prisma.inventoryTransaction.findMany({
    where: {
      tenantId,
      itemId: { in: Array.from(new Set(rows.map((row) => row.itemId))) },
      txType: { in: ["RECEIPT", "ISSUE"] },
      item: { tenantId },
      OR: [{ lotId: null }, { lot: { tenantId } }],
      AND: [
        { OR: [{ fromLocationId: null }, { fromLocation: { tenantId } }] },
        { OR: [{ toLocationId: null }, { toLocation: { tenantId } }] },
      ],
    },
    select: {
      itemId: true,
      lotId: true,
      fromLocationId: true,
      toLocationId: true,
      txType: true,
      txAt: true,
    },
    orderBy: { txAt: "desc" },
  })

  const lastReceiptMap = new Map<string, Date>()
  const lastIssueMap = new Map<string, Date>()

  for (const tx of txRows) {
    const warehouseId = tx.txType === "RECEIPT" ? tx.toLocationId : tx.fromLocationId
    if (!warehouseId) continue
    const key = `${tx.itemId}:${tx.lotId ?? "NO_LOT"}:${warehouseId}`
    if (tx.txType === "RECEIPT" && !lastReceiptMap.has(key)) {
      lastReceiptMap.set(key, tx.txAt)
    }
    if (tx.txType === "ISSUE" && !lastIssueMap.has(key)) {
      lastIssueMap.set(key, tx.txAt)
    }
  }

  return rows.map((b) => {
    const key = `${b.itemId}:${b.lotId ?? "NO_LOT"}:${b.warehouseId}`
    return {
      ...b,
      qtyOnHand:    Number(b.qtyOnHand),
      qtyAvailable: Number(b.qtyAvailable),
      qtyHold:      Number(b.qtyHold),
      lastReceiptAt: lastReceiptMap.get(key) ?? null,
      lastIssueAt: lastIssueMap.get(key) ?? null,
    }
  })
}


// ─── 사이트 목록 ──────────────────────────────────────────────────────────────

export async function getSitesForInventory() {
  const tenantId = await getTenantId()
  return prisma.site.findMany({
    where: { tenantId },
    select: { id: true, code: true, name: true },
    orderBy: { name: "asc" },
  })
}


export async function getStockAdjustmentHistory(): Promise<StockAdjustmentHistoryRow[]> {
  const tenantId = await getTenantId()
  const rows = await prisma.inventoryTransaction.findMany({
    where: {
      tenantId,
      refType: STOCK_ADJUSTMENT_REF_TYPE,
      item: { tenantId },
      OR: [{ lotId: null }, { lot: { tenantId } }],
      AND: [
        { OR: [{ fromLocationId: null }, { fromLocation: { tenantId } }] },
        { OR: [{ toLocationId: null }, { toLocation: { tenantId } }] },
      ],
    },
    include: {
      item: { select: { code: true, name: true } },
      lot: { select: { lotNo: true } },
      fromLocation: { select: { name: true } },
      toLocation: { select: { name: true } },
    },
    orderBy: { txAt: "desc" },
    take: 500,
  })

  return rows.map((r) => ({
    id: r.id,
    txNo: r.txNo,
    txAt: r.txAt.toISOString(),
    itemCode: r.item.code,
    itemName: r.item.name,
    lotNo: r.lot?.lotNo ?? null,
    warehouseName: r.toLocation?.name ?? r.fromLocation?.name ?? null,
    diffQty: Number(r.qty),
    note: r.note,
  }))
}
