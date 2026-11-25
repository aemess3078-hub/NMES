"use server"


import { getTenantId, requireRole } from "@/lib/auth"
import { prisma } from "@/lib/db/prisma"
import { WorkCenterKind } from "@prisma/client"
import { revalidatePath } from "next/cache"
import { requireResourcePermission } from "@/lib/auth/role-permissions"
import { checkWorkCenterReferencesForBulk } from "./reference-check.server"
import { type WorkCenterWithDetails, type CreateWorkCenterInput } from "./work-center.internal"
export type { WorkCenterWithDetails, CreateWorkCenterInput } from "./work-center.internal"



export async function createWorkCenter(data: CreateWorkCenterInput) {
  await requireResourcePermission("ROUTING", "CREATE")
  await requireRole("OPERATOR")
  await prisma.workCenter.create({ data })
  revalidatePath("/app/mes/work-centers")
}


export async function updateWorkCenter(id: string, data: Omit<CreateWorkCenterInput, "siteId">) {
  await requireResourcePermission("ROUTING", "UPDATE")
  await requireRole("OPERATOR")
  const tenantId = await getTenantId()
  const owned = await prisma.workCenter.findFirst({
    where: { id, site: { tenantId } },
  })
  if (!owned) throw new Error("NOT_FOUND")

  await prisma.workCenter.update({ where: { id }, data })
  revalidatePath("/app/mes/work-centers")
}


export async function deleteWorkCenter(id: string) {
  await requireResourcePermission("ROUTING", "DELETE")
  await requireRole("OPERATOR")
  const tenantId = await getTenantId()
  const owned = await prisma.workCenter.findFirst({
    where: { id, site: { tenantId } },
  })
  if (!owned) throw new Error("NOT_FOUND")

  const reference = await checkWorkCenterReferencesForBulk(id, tenantId)
  if (!reference.canDelete) throw new Error(`사용 이력이 있어 삭제할 수 없습니다: ${reference.reasons.join(", ")}`)

  await prisma.workCenter.deleteMany({ where: { id, site: { tenantId } } })
  revalidatePath("/app/mes/work-centers")
}
