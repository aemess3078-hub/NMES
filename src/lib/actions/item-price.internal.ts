// "use server" 파일 밖에 둔 서버 전용 코드(외부에서 서버 액션으로 호출할 수 없다). 원본: item-price.actions.ts


import { prisma } from "@/lib/db/prisma"
import { getTenantId, requireRole } from "@/lib/auth"
import { revalidatePath } from "next/cache"
import { requireResourcePermission, requireResourceReadAccess } from "@/lib/auth/role-permissions"


// ─── CRUD ─────────────────────────────────────────────────────────────────────

export type CreateItemPriceInput = {
  itemId: string
  partnerId: string
  priceType: string
  unitPrice: number
  currency: string
  effectiveFrom: Date
  effectiveTo?: Date
  note?: string
}

export type UpdateItemPriceInput = {
  unitPrice?: number
  currency?: string
  effectiveFrom?: Date
  effectiveTo?: Date | null
  note?: string
}


export async function getAllPartners(tenantId: string) {
  return prisma.businessPartner.findMany({
    where: { tenantId },
    orderBy: { name: "asc" },
  })
}
