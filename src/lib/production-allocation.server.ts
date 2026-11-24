/**
 * 수주품목별 충당 상한 합계 조회 (B-20, D-01, R-1). 호출하는 쪽이 수주품목 행을 먼저 잠근 트랜잭션 안에서 부른다.
 * 취소된 계획은 제외하고, 미분류(kind = null) 기존 데이터는 계획수량 전체를 충당으로 센다(production-quantity-model.allocationCap).
 * 폐기 확정으로 회복할 수 없게 된 충당 부족분은 뺀 "유효 충당"으로 합산한다 — 그 부족분은 보충생산 계획이 채운다.
 */
import type { Prisma } from "@prisma/client"
import { ZERO_QTY } from "@/lib/quantity-scale"
import { effectiveAllocationCap } from "@/lib/production-quantity-model"
import { loadPlanItemWipQuantities } from "@/lib/production-wip-quantity.server"
import { loadReplenishmentStatus } from "@/lib/production-replenishment.server"

export async function sumActiveAllocationByOrderItem(
  tx: Prisma.TransactionClient,
  tenantId: string,
  salesOrderItemIds: string[],
  options: { excludePlanItemIds?: string[] } = {},
): Promise<Map<string, bigint>> {
  const result = new Map<string, bigint>()
  for (const id of salesOrderItemIds) result.set(id, ZERO_QTY)
  if (salesOrderItemIds.length === 0) return result
  const rows = await tx.productionPlanItem.findMany({
    where: {
      salesOrderItemId: { in: salesOrderItemIds },
      plan: { tenantId, status: { not: "CANCELLED" } },
      ...(options.excludePlanItemIds && options.excludePlanItemIds.length > 0 ? { id: { notIn: options.excludePlanItemIds } } : {}),
    },
    select: { id: true, salesOrderItemId: true, productionKind: true, plannedQty: true, allocatedQty: true },
  })
  const wip = await loadPlanItemWipQuantities(tx, tenantId, rows.map((row) => row.id))
  for (const row of rows) {
    if (!row.salesOrderItemId) continue
    const cap = effectiveAllocationCap({
      kind: row.productionKind,
      salesOrderItemId: row.salesOrderItemId,
      plannedQty: row.plannedQty,
      allocatedQty: row.allocatedQty,
      cancelled: false,
      scrappedQty: wip.get(row.id)?.scrappedQty ?? 0,
    })
    result.set(row.salesOrderItemId, (result.get(row.salesOrderItemId) ?? ZERO_QTY) + cap)
  }
  return result
}

/**
 * 보충생산 몫(R-1): 폐기 확정으로 부족해졌지만 아직 보충생산 계획이 채우지 않은 수량. 일반 생산의뢰가 이 몫을 가져가
 * 원본 연결 없이 채워지지 않도록, 일반 의뢰의 충당 가능량 계산에서 빼 둔다(보충생산 의뢰만 이 몫을 쓴다).
 */
export async function sumReplenishmentReservedByOrderItem(
  tx: Prisma.TransactionClient,
  tenantId: string,
  salesOrderItemIds: string[],
): Promise<Map<string, bigint>> {
  const result = new Map<string, bigint>()
  for (const id of salesOrderItemIds) result.set(id, ZERO_QTY)
  if (salesOrderItemIds.length === 0) return result
  const rows = await tx.productionPlanItem.findMany({
    where: {
      salesOrderItemId: { in: salesOrderItemIds },
      productionKind: { in: ["ORDER", "ORDER_EXTRA"] },
      plan: { tenantId, status: { not: "CANCELLED" } },
    },
    select: { id: true, salesOrderItemId: true },
  })
  const status = await loadReplenishmentStatus(tx, tenantId, rows.map((r) => r.id))
  for (const row of rows) {
    if (!row.salesOrderItemId) continue
    const st = status.get(row.id)
    if (st) result.set(row.salesOrderItemId, (result.get(row.salesOrderItemId) ?? ZERO_QTY) + st.outstandingQty)
  }
  return result
}
