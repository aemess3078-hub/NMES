// "use server" 파일 밖에 둔 서버 전용 코드(외부에서 서버 액션으로 호출할 수 없다). 원본: material-issue.actions.ts


import { prisma } from "@/lib/db/prisma"
import { requireRole } from "@/lib/auth"
import { revalidatePath } from "next/cache"
import type { WipUnit } from "@prisma/client"
import { requireResourcePermission, requireResourceReadAccess } from "@/lib/auth/role-permissions"
import {
  lockWorkOrderForUpdate,
  withQuantityTransactionRetry,
} from "@/lib/quantity-concurrency"
import { recordAuditLog, summarizeAuditItems } from "@/lib/audit-log"
import { Prisma } from "@prisma/client"
import { randomUUID } from "node:crypto"
import { toUserMessage } from "@/lib/errors/user-error"
import { requireMaterialIssueReader } from "@/lib/material-issue/lot-read-access"
import {
  findIssueWorkOrderPage,
  normalizeIssuePage,
  normalizeIssuePageSize,
  parseIssueSearchTerms,
} from "@/lib/material-issue/issue-search"
import { lockLotForShare } from "@/lib/quantity-concurrency"
import {
  computeRequiredMaterialQty,
  ISSUE_REQUEST_CONFLICT_MESSAGE,
  ISSUE_REQUEST_ID_INVALID_MESSAGE,
  ISSUE_REQUEST_TX_NO_CONFLICT_MESSAGE,
  findIssueQuantityViolation,
  hashIssueRequest,
  isValidIssueRequestId,
  issueQuantityViolationMessage,
  issueRequestTxNo,
  issueRequestTxPrefix,
  issueTxNote,
  issueTxNoteHasHash,
  netIssuedScaledByItem,
  requiredScaledByItem,
  toScaledQuantity as toScaledIssueQty,
  type NormalizedIssueLine,
} from "@/lib/material-issue/issue-quantity"
import { evaluateLotIssueEligibility, lotIssueBlockedMessage } from "@/lib/material-issue/lot-eligibility"
import { lockInventoryBalancesForUpdate } from "@/lib/quantity-concurrency"
import { formatScaledQty } from "@/lib/quantity-scale"


// ─── Types ────────────────────────────────────────────────────────────────────

export type MaterialRequirement = {
  itemId: string
  item: { id: string; code: string; name: string; uom: string; spec: string | null; isLotTracked: boolean; itemType: string }
  requiredQty: number
  issuedQty: number
  pendingQty: number
  currentStock: number        // 전체 창고 합산 가용재고
  reservationId: string | null
}

export type LotStockOption = {
  lotId: string
  lotNo: string
  warehouseId: string
  warehouseCode: string
  warehouseName: string
  qtyAvailable: number
  unit: string
  /** FIFO 기준 입고일(ISO) */
  inboundAt?: string | null
}

export type WorkOrderForIssue = {
  id: string
  orderNo: string
  status: string
  plannedQty: number
  dueDate: Date | null
  manufacturingNo: string | null
  item: { id: string; code: string; name: string }
  site: { id: string; name: string }
  materials: MaterialRequirement[]
  allIssued: boolean
}

export type WarehouseStockOption = {
  id: string
  code: string
  name: string
  itemStocks: Record<string, number>   // itemId → qtyAvailable
}

export type IssueMaterialInput = {
  workOrderId: string
  siteId: string
  /**
   * 멱등 키(영숫자/하이픈/밑줄 16~128자, UUID 권장). 하나의 출고 작업은 재시도에도 같은 값을 보낸다.
   * 같은 ID 의 재전송은 새 출고·재고 차감 없이 처음 결과를 돌려주고, 같은 ID 에 다른 내용이면 거부한다.
   * 생략하면 호출마다 새 키로 처리되어 재전송 방어는 없고 필요량 초과 검증만 적용된다.
   */
  requestId?: string
  warehouseId?: string
  items: {
    itemId: string
    warehouseId?: string
    lotId?: string | null      // LOT 관리 품목 단일 LOT (backward compat)
    lots?: { lotId: string; warehouseId: string; quantity: number }[]  // 다중 LOT 분할 출고
    issueQty: number           // lots 사용 시 합계와 일치해야 함
    requiredQty: number
    reservationId: string | null
  }[]
}

export const QUANTITY_SCALE = 1_000_000

export function toScaledQuantity(value: number): bigint | null {
  if (!Number.isFinite(value)) return null

  const scaled = Math.round(value * QUANTITY_SCALE)
  if (Math.abs(value - scaled / QUANTITY_SCALE) > 1e-9) return null

  return BigInt(scaled)
}

// ─── 자재출고 대상 WorkOrder 조회 ─────────────────────────────────────────────

export const ISSUE_WORK_ORDER_STATUSES: ("RELEASED" | "IN_PROGRESS")[] = ["RELEASED", "IN_PROGRESS"]

export const ISSUE_WORK_ORDER_INCLUDE = {
  item: { select: { id: true, code: true, name: true } },
  site: { select: { id: true, name: true } },
  bom: {
    include: {
      bomItems: {
        include: {
          componentItem: {
            select: { id: true, code: true, name: true, uom: true, spec: true, isLotTracked: true, itemType: true },
          },
        },
        orderBy: { seq: "asc" },
      },
    },
  },
  materialReservations: true,
} satisfies Prisma.WorkOrderInclude

export type IssueWorkOrderRecord = Prisma.WorkOrderGetPayload<{ include: typeof ISSUE_WORK_ORDER_INCLUDE }>

export const ISSUE_WORK_ORDER_ORDER_BY: Prisma.WorkOrderOrderByWithRelationInput[] = [{ dueDate: "asc" }, { orderNo: "asc" }]

export type WorkOrderIssuePage = {
  rows: WorkOrderForIssue[]
  /** 검색 조건과 같은 기준의 전체 결과 건수(페이지 크기와 무관). */
  total: number
  page: number
  pageSize: number
  totalPages: number
  query: string
}

export async function buildIssueRows(tenantId: string, workOrders: IssueWorkOrderRecord[]): Promise<WorkOrderForIssue[]> {
  // 전체 필요 품목 ID 수집 → 재고 일괄 조회
  const allItemIdSet = new Set(
    workOrders.flatMap((wo) => wo.bom.bomItems.map((bi) => bi.componentItemId))
  )
  const allItemIds = Array.from(allItemIdSet)

  const balances = await prisma.inventoryBalance.findMany({
    where: { tenantId, itemId: { in: allItemIds } },
    select: { itemId: true, qtyAvailable: true },
  })

  const stockMap = new Map<string, number>()
  for (const b of balances) {
    stockMap.set(
      b.itemId,
      (stockMap.get(b.itemId) ?? 0) + Number(b.qtyAvailable)
    )
  }

  return workOrders.map((wo) => {
    const plannedQty = Number(wo.plannedQty)

    const materials: MaterialRequirement[] = wo.bom.bomItems.map((bi) => {
      // 서버 검증(issueMaterialsForWorkOrder)과 같은 계산식 — 화면의 '잔여'와 서버의 출고 가능 잔량이 어긋나지 않게 한다
      const requiredQty = computeRequiredMaterialQty(bi.qtyPer, plannedQty, bi.scrapRate)
      const reservation = wo.materialReservations.find(
        (r) => r.itemId === bi.componentItemId
      )
      const issuedQty = reservation ? Number(reservation.issuedQty) : 0

      return {
        itemId: bi.componentItemId,
        item: bi.componentItem,
        requiredQty,
        issuedQty,
        pendingQty: Math.max(0, requiredQty - issuedQty),
        currentStock: stockMap.get(bi.componentItemId) ?? 0,
        reservationId: reservation?.id ?? null,
      }
    })

    return {
      id: wo.id,
      orderNo: wo.orderNo,
      status: wo.status,
      plannedQty,
      dueDate: wo.dueDate,
      manufacturingNo: wo.manufacturingNo,
      item: wo.item,
      site: wo.site,
      materials,
      allIssued: materials.length > 0 && materials.every((m) => m.pendingQty <= 0),
    }
  })
}


// ─── 창고 목록 (재고 포함) ─────────────────────────────────────────────────────

export async function getWarehousesWithStock(
  tenantId: string,
  itemIds: string[]
): Promise<WarehouseStockOption[]> {
  const warehouses = await prisma.warehouse.findMany({
    where: { tenantId },
    select: { id: true, code: true, name: true },
    orderBy: { name: "asc" },
  })

  if (itemIds.length === 0) {
    return warehouses.map((wh) => ({ ...wh, itemStocks: {} }))
  }

  const balances = await prisma.inventoryBalance.findMany({
    where: { tenantId, warehouseId: { in: warehouses.map((wh) => wh.id) }, itemId: { in: itemIds } },
    select: { warehouseId: true, itemId: true, qtyAvailable: true },
  })

  return warehouses.map((wh) => {
    const itemStocks: Record<string, number> = {}
    for (const b of balances.filter((b) => b.warehouseId === wh.id)) {
      itemStocks[b.itemId] = (itemStocks[b.itemId] ?? 0) + Number(b.qtyAvailable)
    }
    return { ...wh, itemStocks }
  })
}
