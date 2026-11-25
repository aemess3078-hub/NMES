// "use server" 파일 밖에 둔 서버 전용 코드(외부에서 서버 액션으로 호출할 수 없다). 원본: business-partner.actions.ts


import { getTenantId, requireRole } from "@/lib/auth"
import { prisma } from "@/lib/db/prisma"
import { Prisma, PartnerType, PartnerStatus } from "@prisma/client"
import { requireResourcePermission } from "@/lib/auth/role-permissions"


export type BusinessPartner = {
  id: string
  tenantId: string
  code: string
  name: string
  partnerType: PartnerType
  status: PartnerStatus
  businessNumber: string | null
  ceoName: string | null
  phone: string | null
  email: string | null
  email2: string | null
  address: string | null
  contactName: string | null
  contactPhone: string | null
  remark: string | null
}

export type BusinessPartnerFormValues = {
  code: string
  name: string
  partnerType: PartnerType
  status: PartnerStatus
  businessNumber?: string | null
  ceoName?: string | null
  phone?: string | null
  email?: string | null
  email2?: string | null
  address?: string | null
  contactName?: string | null
  contactPhone?: string | null
  remark?: string | null
}

// 빈 문자열은 null로 저장 (선택 필드)
export function nz(value: string | null | undefined): string | null {
  if (value == null) return null
  const trimmed = value.trim()
  return trimmed === "" ? null : trimmed
}

export const PARTNER_DETAIL_FIELDS = [
  "businessNumber",
  "ceoName",
  "phone",
  "email",
  "email2",
  "address",
  "contactName",
  "contactPhone",
  "remark",
] as const

export function partnerDetailData(data: BusinessPartnerFormValues) {
  const result: Record<string, string | null> = {}
  for (const field of PARTNER_DETAIL_FIELDS) {
    result[field] = nz(data[field])
  }
  return result
}


export async function getBusinessPartners(type?: "CUSTOMER" | "SUPPLIER"): Promise<BusinessPartner[]> {
  const tenantId = await getTenantId()
  const where: Prisma.BusinessPartnerWhereInput = { tenantId }
  if (type === "CUSTOMER") {
    where.partnerType = { in: [PartnerType.CUSTOMER, PartnerType.BOTH] }
  } else if (type === "SUPPLIER") {
    where.partnerType = { in: [PartnerType.SUPPLIER, PartnerType.BOTH] }
  }

  return prisma.businessPartner.findMany({ where, orderBy: { code: "asc" } })
}
