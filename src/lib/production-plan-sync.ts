/**
 * 생산계획 상태 동기화 헬퍼 (S-02).
 *
 * 'use server' 모듈 밖에 둔다. 'use server' 파일의 export 는 모두 원격 호출 가능한 서버 액션으로 취급되는데,
 * 이 함수들은 트랜잭션 객체(tx)를 첫 인자로 받는 내부 헬퍼라 서버 액션이 아니다.
 * (tx 는 직렬화할 수 없어 원격으로 호출될 수는 없었지만, 액션 목록에 노출되는 것 자체를 없앤다.)
 */
import { PlanStatus, type Prisma } from "@prisma/client"
import { evaluateProductionPlanWorkOrderCompletion } from "@/lib/production-plan-workorder-integrity"

type ProductionPlanSyncTx = Prisma.TransactionClient

const FINAL_PLAN_STATUSES: PlanStatus[] = ["COMPLETED", "CANCELLED"]

export async function syncProductionPlanStatusFromWorkOrders(
  tx: ProductionPlanSyncTx,
  productionPlanId: string,
  tenantId?: string
) {
  const plan = await tx.productionPlan.findFirst({
    where: {
      id: productionPlanId,
      ...(tenantId ? { tenantId } : {}),
    },
    select: {
      id: true,
      status: true,
      items: {
        select: {
          id: true,
          plannedQty: true,
          workOrders: {
            select: { id: true, status: true, plannedQty: true },
          },
        },
      },
    },
  })

  if (!plan || FINAL_PLAN_STATUSES.includes(plan.status)) return

  const completion = evaluateProductionPlanWorkOrderCompletion(plan.items)

  if (completion.shouldComplete && ["CONFIRMED", "IN_PROGRESS"].includes(plan.status)) {
    await tx.productionPlan.update({
      where: { id: plan.id },
      data: { status: "COMPLETED" },
    })
    return
  }

  if (completion.hasEffectiveWorkOrders && plan.status === "CONFIRMED") {
    await tx.productionPlan.update({
      where: { id: plan.id },
      data: { status: "IN_PROGRESS" },
    })
  }
}

export async function syncProductionPlanStatusForWorkOrder(
  tx: ProductionPlanSyncTx,
  workOrderId: string,
  tenantId?: string
) {
  const workOrder = await tx.workOrder.findFirst({
    where: {
      id: workOrderId,
      ...(tenantId ? { tenantId } : {}),
    },
    select: {
      productionPlanItem: {
        select: { planId: true },
      },
    },
  })

  const productionPlanId = workOrder?.productionPlanItem?.planId
  if (!productionPlanId) return

  await syncProductionPlanStatusFromWorkOrders(tx, productionPlanId, tenantId)
}
