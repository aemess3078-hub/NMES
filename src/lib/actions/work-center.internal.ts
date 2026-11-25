// "use server" 파일 밖에 둔 서버 전용 코드(외부에서 서버 액션으로 호출할 수 없다). 원본: work-center.actions.ts


import { getTenantId, requireRole } from "@/lib/auth"
import { prisma } from "@/lib/db/prisma"
import { WorkCenterKind } from "@prisma/client"
import { revalidatePath } from "next/cache"
import { requireResourcePermission } from "@/lib/auth/role-permissions"
import { checkWorkCenterReferencesForBulk } from "./reference-check.server"


export type WorkCenterWithDetails = {
  id: string
  siteId: string
  code: string
  name: string
  kind: WorkCenterKind
  createdAt: Date
  updatedAt: Date
  site: { id: string; code: string; name: string }
  _count: { routingOperations: number }
}

export type CreateWorkCenterInput = {
  siteId: string
  code: string
  name: string
  kind: WorkCenterKind
}


export async function getWorkCentersWithDetails(): Promise<WorkCenterWithDetails[]> {
  const tenantId = await getTenantId()
  return prisma.workCenter.findMany({
    where: { site: { tenantId } },
    include: {
      site: true,
      _count: { select: { routingOperations: true } },
    },
    orderBy: { code: "asc" },
  }) as any
}


export async function getSitesForWorkCenter() {
  const tenantId = await getTenantId()
  return prisma.site.findMany({
    where: { tenantId },
    select: { id: true, code: true, name: true },
    orderBy: { name: "asc" },
  })
}
