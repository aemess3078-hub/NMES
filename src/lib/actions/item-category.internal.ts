// "use server" 파일 밖에 둔 서버 전용 코드(외부에서 서버 액션으로 호출할 수 없다). 원본: item-category.actions.ts


import { revalidatePath } from "next/cache"
import { getTenantId, requireRole } from "@/lib/auth"
import { prisma } from "@/lib/db/prisma"
import { Prisma, ItemType } from "@prisma/client"
import { checkItemCategoryReferencesForBulk, requireBulkDeletePermission } from "./reference-check.server"
import { requireLogin, requireResourcePermission } from "@/lib/auth/role-permissions"


export type ItemCategoryWithCounts = Prisma.ItemCategoryGetPayload<{
  include: { _count: { select: { items: true; itemGroups: true } } }
}>

export type ItemCategoryFormData = {
  code:         string
  name:         string
  itemType?:    string | null
  displayOrder?: number
}

export type ItemCategoryDeleteCandidate = {
  id: string
  code: string
  name: string
  canDelete: boolean
  reasons: string[]
}

export type BulkDeleteItemCategoriesResult = {
  deleted: { id: string; code: string; name: string }[]
  blocked: { id: string; code: string; name: string; reasons: string[] }[]
  failed: { id: string; code: string; name: string; error: string }[]
}


export async function getItemCategoriesForManagement(): Promise<ItemCategoryWithCounts[]> {
  const tenantId = await getTenantId()
  return prisma.itemCategory.findMany({
    where: { tenantId },
    include: {
      _count: { select: { items: true, itemGroups: true } },
    },
    orderBy: [{ displayOrder: "asc" }, { code: "asc" }],
  })
}
