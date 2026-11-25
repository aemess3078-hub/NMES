"use server"


import { requireSessionTenant } from "@/lib/auth/role-permissions"
import { getTenantId, requireRole } from "@/lib/auth"
import { prisma } from "@/lib/db/prisma"
import { RoutingScope, RoutingStatus } from "@prisma/client"
import { revalidatePath } from "next/cache"
import { requireResourcePermission } from "@/lib/auth/role-permissions"
import { getRoutingOperationReferences, type RoutingOperationReferenceSummary } from "@/lib/routing-references.server"
import { validateRoutingForItemContext } from "@/lib/routing-validation.server"
import { validateRoutingOperations } from "@/lib/routing-operations-validation"
import { actionError, actionOk, type ActionResult } from "@/lib/errors/action-result"
import { UserError } from "@/lib/errors/user-error"
import { normalizeItemIds, assertItemsOwnedAndEligible, assertWorkCentersOwned, createRoutingImpl, updateRoutingImpl, operationsEqual, type RoutingWithDetails, type RoutingCandidate, type RoutingOperationInput, type CreateRoutingInput, type RoutingUsageSummary } from "./routing.internal"
import { getRoutingUsageSummary } from "./routing.internal"
export type { RoutingWithDetails, RoutingCandidate, RoutingOperationInput, CreateRoutingInput, RoutingUsageSummary } from "./routing.internal"



/**
 * 생산계획/작업지시 등에서 선택된 routingId가 해당 itemId에 실제로 허용되는지 서버에서 검증한다.
 * UI에서 이미 필터링해 보여주더라도, 클라이언트 요청을 신뢰하지 않고 항상 이 검증을 통과해야 한다.
 * 허용 조건: 같은 tenant 소유 + ACTIVE 상태 + (scope=COMMON 이거나 ItemRouting으로 연결됨).
 */
export async function validateRoutingForItem(params: {
  tenantId: string
  itemId: string
  routingId: string
}): Promise<void> {
  await requireSessionTenant(params.tenantId)
  await validateRoutingForItemContext(prisma, params)
}


export async function createRouting(data: CreateRoutingInput, _tenantId?: string): Promise<ActionResult> {
  try {
    await requireResourcePermission("ROUTING", "CREATE")
    await createRoutingImpl(data)
    return actionOk()
  } catch (error) {
    return actionError(error, "라우팅을 저장하지 못했습니다. 잠시 후 다시 시도해 주세요.", "createRouting")
  }
}


export async function updateRouting(id: string, data: CreateRoutingInput): Promise<ActionResult> {
  try {
    await requireResourcePermission("ROUTING", "UPDATE")
    await updateRoutingImpl(id, data)
    return actionOk()
  } catch (error) {
    return actionError(error, "라우팅을 저장하지 못했습니다. 잠시 후 다시 시도해 주세요.", "updateRouting")
  }
}


export async function deleteRouting(id: string) {
  await requireResourcePermission("ROUTING", "DELETE")
  const actor = await requireRole("OPERATOR")
  const tenantId = await getTenantId()
  const owned = await prisma.routing.findFirst({ where: { id, tenantId } })
  if (!owned) throw new Error("NOT_FOUND")

  const usage = await getRoutingUsageSummary(id)
  if (usage.productionPlanItemCount > 0 || usage.workOrderCount > 0) {
    throw new Error(
      `이 라우팅은 생산계획 ${usage.productionPlanItemCount}건, 작업지시 ${usage.workOrderCount}건에서 사용 중이라 삭제할 수 없습니다. ` +
      `사용을 중단하려면 상태를 '비활성'으로 변경하세요.`
    )
  }
  if (
    usage.workOrderOperationCount > 0 ||
    usage.inspectionSpecCount > 0 ||
    usage.equipmentMapCount > 0 ||
    usage.workStandardMappingCount > 0
  ) {
    throw new Error(
      `이 라우팅의 공정은 작업지시 실적 ${usage.workOrderOperationCount}건, 검사기준 ${usage.inspectionSpecCount}건, ` +
      `설비매핑 ${usage.equipmentMapCount}건, 작업표준서 매핑 ${usage.workStandardMappingCount}건에서 참조 중이라 삭제할 수 없습니다. ` +
      `사용을 중단하려면 상태를 '비활성'으로 변경하세요.`
    )
  }

  await prisma.$transaction([
    prisma.itemRouting.deleteMany({ where: { routingId: id } }),
    prisma.routingOperation.deleteMany({ where: { routingId: id } }),
    prisma.routing.delete({ where: { id } }),
  ])
  await prisma.auditLog.create({
    data: {
      tenantId,
      actorId: actor.id,
      actorLabel: actor.name,
      entityType: "Routing",
      entityId: id,
      action: "DELETE",
      beforeData: { code: owned.code, name: owned.name, version: owned.version, status: owned.status, scope: owned.scope },
      menuName: "공정라우팅관리",
    },
  }).catch(() => {})
  revalidatePath("/app/mes/routing")
}
