// "use server" 파일 밖에 둔 서버 전용 코드(외부에서 서버 액션으로 호출할 수 없다). 원본: location.actions.ts


import { getTenantId, requireRole } from "@/lib/auth"
import { prisma } from "@/lib/db/prisma"
import { revalidatePath } from "next/cache"
import { checkWarehouseReferencesForBulk, requireBulkDeletePermission } from "./reference-check.server"
import { requireLogin, requireResourcePermission } from "@/lib/auth/role-permissions"


export type LocationWithSite = {
  id: string
  tenantId: string
  siteId: string
  code: string
  name: string
  zone: string | null
  site: { id: string; code: string; name: string }
}

export type CreateLocationInput = {
  siteId: string
  code: string
  name: string
  zone?: string
}

export type LocationDeleteCandidate = {
  id: string
  code: string
  name: string
  canDelete: boolean
  reasons: string[]
}

export type BulkDeleteLocationsResult = {
  deleted: { id: string; code: string; name: string }[]
  blocked: { id: string; code: string; name: string; reasons: string[] }[]
  failed: { id: string; code: string; name: string; error: string }[]
}


export async function getLocations(): Promise<LocationWithSite[]> {
  const tenantId = await getTenantId()
  return prisma.warehouse.findMany({
    where: { tenantId },
    include: { site: { select: { id: true, code: true, name: true } } },
    orderBy: [{ siteId: "asc" }, { code: "asc" }],
  }) as any
}


export async function getSitesForLocation() {
  const tenantId = await getTenantId()
  return prisma.site.findMany({
    where: { tenantId },
    select: { id: true, code: true, name: true },
    orderBy: { name: "asc" },
  })
}
