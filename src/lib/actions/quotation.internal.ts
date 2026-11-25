// "use server" 파일 밖에 둔 서버 전용 코드(외부에서 서버 액션으로 호출할 수 없다). 원본: quotation.actions.ts


import { prisma } from "@/lib/db/prisma"
import { QuotationStatus } from "@prisma/client"
import { revalidatePath } from "next/cache"
import type { QuotationFormValues } from "@/app/app/mes/quotations/quotation-form-schema"
import { requireResourcePermission, requireResourceReadAccess } from "@/lib/auth/role-permissions"
import { generateSalesOrderNo } from "@/lib/actions/sales-order.actions"
import { kstDateParts, withUniqueBusinessNumberRetry } from "@/lib/business-numbering"


export type QuotationWithDetails = {
  id: string
  tenantId: string
  siteId: string
  customerId: string
  quotationNo: string
  quotationDate: Date
  validUntil: Date
  status: QuotationStatus
  totalAmount: number | null
  currency: string
  note: string | null
  convertedSalesOrderId: string | null
  createdAt: Date
  updatedAt: Date
  customer: { id: string; code: string; name: string }
  site: { id: string; code: string; name: string; type: string }
  items: Array<{
    id: string
    quotationId: string
    itemId: string
    qty: number
    unitPrice: number
    note: string | null
    item: { id: string; code: string; name: string; itemType: string; uom: string }
  }>
}

export function serializeQuotation(q: any): QuotationWithDetails {
  return {
    ...q,
    totalAmount: q.totalAmount ? Number(q.totalAmount) : null,
    items: q.items.map((item: any) => ({
      ...item,
      qty: Number(item.qty),
      unitPrice: Number(item.unitPrice),
    })),
  }
}

export const QUOTATION_INCLUDE = {
  customer: { select: { id: true, code: true, name: true } },
  site: { select: { id: true, code: true, name: true, type: true } },
  items: {
    include: {
      item: { select: { id: true, code: true, name: true, itemType: true, uom: true } },
    },
  },
} as const

export async function generateQuotationNo(tenantId: string): Promise<string> {
  const { year } = kstDateParts()
  const prefix = `QT-${year}-`
  const last = await prisma.quotation.findFirst({
    where: { tenantId, quotationNo: { startsWith: prefix } },
    orderBy: { quotationNo: "desc" },
    select: { quotationNo: true },
  })
  const seq = last ? (parseInt(last.quotationNo.split("-")[2] ?? "0", 10) || 0) + 1 : 1
  return `${prefix}${String(seq).padStart(3, "0")}`
}


export async function getCustomersForQuotation() {
  return prisma.businessPartner.findMany({
    where: { partnerType: { in: ["CUSTOMER", "BOTH"] } },
    select: { id: true, code: true, name: true },
    orderBy: { name: "asc" },
  })
}


export async function getFinishedItems() {
  return prisma.item.findMany({
    where: { itemType: { in: ["FINISHED", "SEMI_FINISHED"] }, status: "ACTIVE" },
    select: { id: true, code: true, name: true, itemType: true, uom: true },
    orderBy: { name: "asc" },
  })
}
