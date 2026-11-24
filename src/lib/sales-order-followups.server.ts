/**
 * 수주에 연결된 후속 문서 집계 (A-13). 트랜잭션 클라이언트 또는 prisma 로 호출한다.
 * 취소/삭제 판단은 sales-order-status.ts 의 순수 규칙이 한다.
 */
import type { Prisma } from "@prisma/client"
import type { SalesOrderFollowUps } from "@/lib/sales-order-status"

export async function loadSalesOrderFollowUps(
  db: Prisma.TransactionClient,
  tenantId: string,
  salesOrderId: string,
): Promise<SalesOrderFollowUps> {
  const itemWhere = { salesOrderItem: { salesOrderId } }
  const [activePlanItems, anyPlanItems, activeWorkOrders, activeShipments, anyShipments, projectOrders, projectPrices, itemsWithProgress] =
    await Promise.all([
      db.productionPlanItem.count({ where: { ...itemWhere, plan: { tenantId, status: { not: "CANCELLED" } } } }),
      db.productionPlanItem.count({ where: itemWhere }),
      db.workOrder.count({ where: { tenantId, status: { not: "CANCELLED" }, productionPlanItem: itemWhere } }),
      db.shipmentOrder.count({ where: { tenantId, salesOrderId, status: { not: "CANCELLED" } } }),
      db.shipmentOrder.count({ where: { tenantId, salesOrderId } }),
      db.projectOrder.count({ where: { tenantId, salesOrderId } }),
      db.projectOrderPrice.count({ where: { salesOrderId } }),
      db.salesOrderItem.count({ where: { salesOrderId, OR: [{ producedQty: { gt: 0 } }, { shippedQty: { gt: 0 } }] } }),
    ])
  return { activePlanItems, anyPlanItems, activeWorkOrders, activeShipments, anyShipments, projectOrders, projectPrices, itemsWithProgress }
}
