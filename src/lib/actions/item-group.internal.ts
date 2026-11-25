// "use server" 파일 밖에 둔 서버 전용 코드(외부에서 서버 액션으로 호출할 수 없다). 원본: item-group.actions.ts


import { revalidatePath } from "next/cache"
import { getTenantId, requireRole } from "@/lib/auth"
import { prisma } from "@/lib/db/prisma"
import { Prisma } from "@prisma/client"
import { checkItemGroupReferencesForBulk, requireBulkDeletePermission } from "./reference-check.server"
import { requireLogin, requireResourcePermission } from "@/lib/auth/role-permissions"


export type ItemGroupWithDetails = Prisma.ItemGroupGetPayload<{
  include: {
    category: true
    _count: { select: { items: true } }
  }
}>

export type ItemGroupFormData = {
  categoryId:   string
  code:         string
  name:         string
  description?: string | null
  displayOrder?: number
  isActive:     boolean
}

export type ItemGroupDeleteCandidate = {
  id: string
  code: string
  name: string
  canDelete: boolean
  reasons: string[]
}

export type BulkDeleteItemGroupsResult = {
  deleted: { id: string; code: string; name: string }[]
  blocked: { id: string; code: string; name: string; reasons: string[] }[]
  failed: { id: string; code: string; name: string; error: string }[]
}


export async function getItemGroupsForManagement(): Promise<ItemGroupWithDetails[]> {
  const tenantId = await getTenantId()
  return prisma.itemGroup.findMany({
    where: { tenantId },
    include: {
      category: true,
      _count: { select: { items: true } },
    },
    orderBy: [{ displayOrder: "asc" }, { code: "asc" }],
  })
}
