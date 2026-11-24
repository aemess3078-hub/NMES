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

/**
 * 확정 수주의 품목 직접 수정 가능 여부를 여러 수주에 대해 한 번에 계산한다 (R-3, 목록 화면용).
 * 판단 규칙은 canEditSalesOrderItems 와 같다: 생산계획 품목·작업지시·출하·프로젝트 수주/단가·생산/출하 실적 중 하나라도 있으면 수정 불가.
 */
export async function loadConfirmedOrderItemsEditable(
  db: Prisma.TransactionClient,
  tenantId: string,
  salesOrderIds: string[],
): Promise<Set<string>> {
  if (salesOrderIds.length === 0) return new Set()
  const [plans, shipments, projectOrders, projectPrices, progress] = await Promise.all([
    db.productionPlanItem.findMany({ where: { salesOrderItem: { salesOrderId: { in: salesOrderIds } } }, select: { salesOrderItem: { select: { salesOrderId: true } } } }),
    db.shipmentOrder.findMany({ where: { tenantId, salesOrderId: { in: salesOrderIds } }, select: { salesOrderId: true } }),
    db.projectOrder.findMany({ where: { tenantId, salesOrderId: { in: salesOrderIds } }, select: { salesOrderId: true } }),
    db.projectOrderPrice.findMany({ where: { salesOrderId: { in: salesOrderIds } }, select: { salesOrderId: true } }),
    db.salesOrderItem.findMany({ where: { salesOrderId: { in: salesOrderIds }, OR: [{ producedQty: { gt: 0 } }, { shippedQty: { gt: 0 } }] }, select: { salesOrderId: true } }),
  ])
  const blocked = new Set<string>()
  for (const p of plans) if (p.salesOrderItem) blocked.add(p.salesOrderItem.salesOrderId)
  for (const r of [...shipments, ...projectOrders, ...projectPrices, ...progress]) if (r.salesOrderId) blocked.add(r.salesOrderId)
  return new Set(salesOrderIds.filter((id) => !blocked.has(id)))
}
