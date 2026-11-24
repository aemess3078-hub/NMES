/**
 * 계획 품목별 최종 양품·폐기 확정 수량 조회 (R-1, P3-1). 'production-wip-quantity.ts' 의 순수 계산을 DB 데이터에 적용한다.
 */
import type { Prisma } from "@prisma/client"
import { computeWorkOrderFinalGoodQty, computeWorkOrderScrappedQty } from "@/lib/production-wip-quantity"

export type PlanItemWipQuantity = { finalGoodQty: number; scrappedQty: number }

export async function loadPlanItemWipQuantities(
  db: Pick<Prisma.TransactionClient, "workOrder">,
  tenantId: string,
  planItemIds: string[],
): Promise<Map<string, PlanItemWipQuantity>> {
  const result = new Map<string, PlanItemWipQuantity>()
  for (const id of planItemIds) result.set(id, { finalGoodQty: 0, scrappedQty: 0 })
  if (planItemIds.length === 0) return result
  const workOrders = await db.workOrder.findMany({
    where: { tenantId, productionPlanItemId: { in: planItemIds }, status: { not: "CANCELLED" } },
    select: {
      productionPlanItemId: true,
      operations: { select: { id: true, seq: true, productionResults: { select: { goodQty: true } } } },
      wipUnits: {
        select: {
          id: true,
          qty: true,
          status: true,
          parentWipUnitId: true,
          sourceProductionResultId: true,
          workOrderOperationId: true,
          movements: { where: { movementType: "SCRAP" }, select: { movementType: true, sourceType: true, qty: true } },
        },
      },
    },
  })
  for (const wo of workOrders) {
    if (!wo.productionPlanItemId) continue
    const acc = result.get(wo.productionPlanItemId)!
    acc.finalGoodQty += computeWorkOrderFinalGoodQty(wo.operations, wo.wipUnits)
    acc.scrappedQty += computeWorkOrderScrappedQty(wo.wipUnits)
  }
  return result
}
