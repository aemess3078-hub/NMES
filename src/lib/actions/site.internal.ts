// "use server" 파일 밖에 둔 서버 전용 코드(외부에서 서버 액션으로 호출할 수 없다). 원본: site.actions.ts


import { getTenantId, requireRole } from "@/lib/auth"
import { prisma } from "@/lib/db/prisma"
import { SiteType } from "@prisma/client"
import { revalidatePath } from "next/cache"
import { requireLogin, requireResourcePermission } from "@/lib/auth/role-permissions"


export type SiteWithLocations = {
  id: string
  tenantId: string
  code: string
  name: string
  type: SiteType
  createdAt: Date
  updatedAt: Date
  warehouses: {
    id: string
    code: string
    name: string
    zone: string | null
  }[]
}

export type SiteRow = {
  id: string
  tenantId: string
  code: string
  name: string
  type: SiteType
  createdAt: Date
  updatedAt: Date
  _count: { warehouses: number }
}

export type CreateSiteInput = {
  code: string
  name: string
  type?: SiteType
}


export async function getSites(): Promise<SiteRow[]> {
  const tenantId = await getTenantId()
  return prisma.site.findMany({
    where: { tenantId },
    include: { _count: { select: { warehouses: true } } },
    orderBy: { code: "asc" },
  }) as any
}


export async function getSitesSimple() {
  const tenantId = await getTenantId()
  return prisma.site.findMany({
    where: { tenantId },
    select: { id: true, code: true, name: true },
    orderBy: { name: "asc" },
  })
}
