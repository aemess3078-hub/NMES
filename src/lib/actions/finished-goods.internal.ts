// "use server" 파일 밖에 둔 서버 전용 코드(외부에서 서버 액션으로 호출할 수 없다). 원본: finished-goods.actions.ts


import { LotGenealogyRelation } from "@prisma/client"
import { prisma } from "@/lib/db/prisma"
import { requireRole } from "@/lib/auth"
import { revalidatePath } from "next/cache"
import { createFinishedGoodsLot } from "./finished-goods-lot.helpers"
import { resolveFinishedGoodsReceiptDestination } from "./finished-goods-location.helpers"
import { createLotGenealogyLink } from "./lot-genealogy.helpers"
import {
  WIP_RECEIPT_BLOCK_REASONS,
  computeWipReceiptStatus,
} from "./wip-receipt.helpers"
import {
  assertWorkOrderLotQualityReleaseAllowed,
  assertWorkOrderQualityReleaseAllowed,
  getWorkOrderQualityReleaseStatus,
  type QualityReleaseStatus,
} from "./quality-release-gate.helpers"
import { requireResourcePermission } from "@/lib/auth/role-permissions"
import {
  lockWorkOrderForUpdate,
  withQuantityTransactionRetry,
} from "@/lib/quantity-concurrency"
import { recordAuditLog } from "@/lib/audit-log"


// ─── Types ────────────────────────────────────────────────────────────────────

export type WorkOrderForReceipt = {
  id: string
  orderNo: string
  manufacturingNo: string | null
  status: string
  dueDate: Date | null
  plannedQty: number
  item: { id: string; code: string; name: string; uom: string; itemType: string | null }
  site: { id: string; name: string }
  totalGoodQty: number
  receiptBasisQty: number
  /** 재작업 중이라 입고에서 보류된 수량(재작업 종결 후 양품 복귀분은 추가 입고 가능, 폐기분은 제외) */
  reworkHoldQty: number
  totalReceiptQty: number
  pendingQty: number
  isWipTracked: boolean
  receiptBlockedReason: string | null
  qualityRelease: QualityReleaseStatus
  // WipUnit 진행 상태 — 입고 가능 여부 판단 보조용. null 이면 WIP 추적 없는 레거시 작업지시.
  wipUnitStatus: string | null
  receipts: {
    id: string
    receiptQty: number
    receiptAt: Date
    lotNo: string | null
    warehouse: { id: string; name: string }
    location: { id: string; name: string }
  }[]
}

export type WarehouseWithLocations = {
  id: string
  siteId: string
  code: string
  name: string
}

export type CreateReceiptInput = {
  workOrderId: string
  itemId: string
  siteId: string
  warehouseId: string
  receiptQty: number
  lotId?: string | null
}

export type ReceiptQuantitySource = {
  operations: {
    id: string
    seq: number
    completedQty: unknown
    productionResults: { id: string; goodQty: unknown; reworkQty: unknown }[]
  }[]
  finishedGoodsReceipts: { receiptQty: unknown }[]
  wipUnits: {
    id: string
    workOrderOperationId: string
    parentWipUnitId: string | null
    sourceProductionResultId: string | null
    qty: unknown
    status: string
    movements: { movementType: string; relatedWipUnitId: string | null; qty?: unknown; sourceType?: string | null }[]
    relatedMovements: { id: string }[]
  }[]
}

// WipUnit 추적 작업지시는 computeWipReceiptStatus 결과를 그대로 사용.
// 레거시(WipUnit 없는) 작업지시는 최종공정 양품 합계를 기준 수량으로 fallback.
export function calculateReceiptQuantity(source: ReceiptQuantitySource) {
  const status = computeWipReceiptStatus(source)
  const totalGoodQty = source.operations.reduce(
    (sum, operation) =>
      sum +
      operation.productionResults.reduce(
        (subtotal, result) => subtotal + Number(result.goodQty),
        0,
      ),
    0,
  )
  const lastOperation = source.operations.reduce<typeof source.operations[number] | null>(
    (latest, operation) => (!latest || operation.seq > latest.seq ? operation : latest),
    null,
  )
  const legacyFinalOperationGoodQty =
    lastOperation?.productionResults.reduce(
      (sum, result) => sum + Number(result.goodQty),
      0,
    ) ?? 0
  const receiptBasisQty = status.isWipTracked
    ? status.completedRootQty
    : legacyFinalOperationGoodQty
  const pendingQty = status.blocked
    ? 0
    : Math.max(0, receiptBasisQty - status.totalReceiptQty)

  return {
    totalGoodQty,
    receiptBasisQty,
    reworkHoldQty: status.reworkHoldQty,
    totalReceiptQty: status.totalReceiptQty,
    pendingQty,
    isWipTracked: status.isWipTracked,
    receiptBlockedReason: status.blockReasonError,
    rootWipUnits: source.wipUnits.filter(
      (unit) =>
        unit.parentWipUnitId == null && unit.sourceProductionResultId == null,
    ),
    completedRootWipUnits: status.completedRootWipUnits,
    finalOperationId: status.finalOperationId,
  }
}

// ─── COMPLETED WorkOrder 목록 조회 ──────────────────────────────────────────

// 입고 대상 작업지시 + 입고 가능 수량 계산(조회 전용). 입고 화면과 작업지시 목록의 '입고' 버튼이 같은 계산을 쓴다.
export async function loadReceivableWorkOrders(tenantId: string) {
  const workOrders = await prisma.workOrder.findMany({
    // 재작업 복귀로 후속공정이 재개된 작업지시는 IN_PROGRESS 로 돌아가지만, 이미 최종공정을 끝낸 양품은 계속 입고할 수 있다.
    where: { tenantId, status: { in: ["COMPLETED", "IN_PROGRESS"] } },
    include: {
      item: { select: { id: true, code: true, name: true, uom: true, itemType: true } },
      site: { select: { id: true, name: true } },
      operations: {
        include: {
          productionResults: {
            select: { id: true, goodQty: true, reworkQty: true },
          },
        },
        orderBy: { seq: "desc" },
      },
      finishedGoodsReceipts: {
        include: {
          warehouse: { select: { id: true, name: true } },
          location: { select: { id: true, name: true } },
          lot: { select: { id: true, lotNo: true } },
        },
        orderBy: { receiptAt: "desc" },
      },
      wipUnits: {
        where: {
          OR: [
            { parentWipUnitId: null, sourceProductionResultId: null },
            { parentWipUnitId: { not: null }, status: "REWORK" },
            { relatedMovements: { some: { movementType: "REWORK" } } },
          ],
        },
        select: {
          id: true,
          workOrderOperationId: true,
          parentWipUnitId: true,
          sourceProductionResultId: true,
          qty: true,
          status: true,
          movements: {
            // REWORK(재작업 분리) + MERGE(재작업 양품 복귀: 입고 가능 수량 비정합 판정에 사용)
            where: { movementType: { in: ["REWORK", "MERGE"] } },
            select: { movementType: true, relatedWipUnitId: true, qty: true, sourceType: true },
          },
          relatedMovements: {
            where: { movementType: "REWORK" },
            select: { id: true },
          },
        },
        orderBy: [{ updatedAt: "desc" }],
      },
    },
    orderBy: { updatedAt: "desc" },
  })

  return workOrders
    .map((wo) => ({ wo, receiptQuantity: calculateReceiptQuantity(wo) }))
    // 진행 중 작업지시는 최종공정을 완료한 양품(완료 root)이 있을 때만 입고 대상으로 본다.
    .filter(({ wo, receiptQuantity }) => wo.status === "COMPLETED" || (receiptQuantity.isWipTracked && receiptQuantity.receiptBasisQty > 0))
}

// ─── 완제품 입고 처리 ─────────────────────────────────────────────────────────

export async function generateReceiptTxNo(tenantId: string): Promise<string> {
  const now = new Date()
  const yyyymmdd = now.toISOString().slice(0, 10).replace(/-/g, "")
  const hhmmssSSS = now.toISOString().slice(11, 23).replace(/[:.]/g, "")
  const random = Math.floor(Math.random() * 10000).toString().padStart(4, "0")
  return `RCP-${yyyymmdd}-${hhmmssSSS}-${random}`
}

export function isPrismaTransactionTimeoutError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error)
  return (
    message.includes("Transaction already closed") ||
    message.includes("timeout for this transaction") ||
    message.includes("Transaction API error") ||
    message.includes("P2028")
  )
}


/** P-8: 작업지시별 실제 입고 가능 잔량(pendingQty). 0 이하인 작업지시는 포함하지 않는다. */
export async function getReceivableQtyByWorkOrder(tenantId: string): Promise<Record<string, number>> {
  const receivable = await loadReceivableWorkOrders(tenantId)
  const out: Record<string, number> = {}
  for (const { wo, receiptQuantity } of receivable) {
    if (receiptQuantity.pendingQty > 0) out[wo.id] = receiptQuantity.pendingQty
  }
  return out
}


export async function getWorkOrdersForReceipt(
  tenantId: string
): Promise<WorkOrderForReceipt[]> {
  const receivable = await loadReceivableWorkOrders(tenantId)

  return Promise.all(receivable.map(async ({ wo, receiptQuantity }) => {
    const latestRootWipUnit = receiptQuantity.rootWipUnits[0] ?? null

    const qualityRelease = await getWorkOrderQualityReleaseStatus(prisma, {
      tenantId,
      workOrderId: wo.id,
    })

    return {
      id: wo.id,
      orderNo: wo.orderNo,
      manufacturingNo: wo.manufacturingNo,
      status: wo.status,
      dueDate: wo.dueDate,
      plannedQty: Number(wo.plannedQty),
      item: wo.item,
      site: wo.site,
      totalGoodQty: receiptQuantity.totalGoodQty,
      receiptBasisQty: receiptQuantity.receiptBasisQty,
      reworkHoldQty: receiptQuantity.reworkHoldQty,
      totalReceiptQty: receiptQuantity.totalReceiptQty,
      pendingQty: receiptQuantity.pendingQty,
      isWipTracked: receiptQuantity.isWipTracked,
      receiptBlockedReason: receiptQuantity.receiptBlockedReason,
      qualityRelease,
      wipUnitStatus: latestRootWipUnit?.status ?? null,
      receipts: wo.finishedGoodsReceipts.map((r) => ({
        id: r.id,
        receiptQty: Number(r.receiptQty),
        receiptAt: r.receiptAt,
        lotNo: r.lot?.lotNo ?? null,
        warehouse: r.warehouse,
        location: r.location,
      })),
    }
  }))
}


// ─── 완제품 입고 로케이션 목록 (Warehouse) ─────────────────────────────────

export async function getFinishedGoodsWarehouses(
  tenantId: string
): Promise<WarehouseWithLocations[]> {
  const warehouses = await prisma.warehouse.findMany({
    where: { tenantId },
    select: { id: true, siteId: true, code: true, name: true },
    orderBy: { name: "asc" },
  })

  return warehouses.map((wh) => ({
    id: wh.id,
    siteId: wh.siteId,
    code: wh.code,
    name: wh.name,
  }))
}
