// "use server" 파일 밖에 둔 서버 전용 코드(외부에서 서버 액션으로 호출할 수 없다). 원본: purchase-order.actions.ts


import { prisma } from "@/lib/db/prisma"
import { getTenantId, requireRole } from "@/lib/auth"
import { Prisma, PurchaseOrderStatus } from "@prisma/client"
import { revalidatePath } from "next/cache"
import { requireResourcePermission, requireResourceReadAccess } from "@/lib/auth/role-permissions"
import { buildAuditChanges, recordAuditLog, summarizeAuditItems } from "@/lib/audit-log"
import { withUniqueBusinessNumberRetry } from "@/lib/business-numbering"
import { allocatePurchaseOrderNo } from "@/lib/services/purchase-order-number.service"
import { actionError, type ActionResult } from "@/lib/errors/action-result"
import { UserError } from "@/lib/errors/user-error"


// 외주발주(OS- 접두 또는 note 에 [OUTSOURCING])를 제외하는 공용 조건 (A-04).
// 예전 NOT:[{note:{contains}}] 는 note 가 NULL 인 일반 발주를 SQL 의 NOT(NULL) = NULL 로 함께 제외했다.
export const NON_OUTSOURCING_PURCHASE_ORDER_WHERE = {
  AND: [
    { NOT: { orderNo: { startsWith: "OS-" } } },
    { OR: [{ note: null }, { NOT: { note: { contains: "[OUTSOURCING]" } } }] },
  ],
} satisfies Prisma.PurchaseOrderWhereInput

// ─── Business Logic ───────────────────────────────────────────────────────────

export async function assertPurchaseOrderHasNoOperationalHistory(
  db: Pick<
    Prisma.TransactionClient,
    "purchaseOrderItem" | "receivingInspection" | "materialReturnItem" | "wipMovement"
  >,
  purchaseOrderId: string,
  tenantId: string
) {
  const items = await db.purchaseOrderItem.findMany({
    where: { purchaseOrderId, purchaseOrder: { tenantId } },
    select: { id: true },
  })
  const itemIds = items.map((item) => item.id)
  if (itemIds.length === 0) return

  const [receivingCount, materialReturnCount, wipMovementCount] = await Promise.all([
    db.receivingInspection.count({ where: { purchaseOrderItemId: { in: itemIds } } }),
    db.materialReturnItem.count({
      where: {
        purchaseOrderItemId: { in: itemIds },
        materialReturn: { tenantId, status: "COMPLETED" },
      },
    }),
    db.wipMovement.count({
      where: {
        tenantId,
        sourceType: "PurchaseOrderItem",
        sourceId: { in: itemIds },
      },
    }),
  ])

  if (receivingCount > 0 || materialReturnCount > 0 || wipMovementCount > 0) {
    throw new Error(
      `발주 처리 이력이 있어 품목 재구성/삭제를 할 수 없습니다. 입고검사 ${receivingCount}건, 자재반품 ${materialReturnCount}건, 외주이동 ${wipMovementCount}건`
    )
  }
}

// ─── CRUD ─────────────────────────────────────────────────────────────────────

export type CreatePurchaseOrderItemInput = {
  itemId: string
  qty: number
  unitPrice: number
  note?: string
}

export type CreatePurchaseOrderInput = {
  supplierId: string
  orderDate: Date
  expectedDate: Date
  status: PurchaseOrderStatus
  totalAmount?: number
  currency?: string
  note?: string
  items: CreatePurchaseOrderItemInput[]
}

export type UpdatePurchaseOrderInput = {
  supplierId?: string
  orderDate?: Date
  expectedDate?: Date
  status?: PurchaseOrderStatus
  totalAmount?: number
  currency?: string
  note?: string
  items?: CreatePurchaseOrderItemInput[]
}


export async function getSuppliers(tenantId: string) {
  return prisma.businessPartner.findMany({
    where: { tenantId, partnerType: { in: ["SUPPLIER", "BOTH"] } },
    orderBy: { name: "asc" },
  })
}


export async function getRawMaterials(tenantId: string) {
  return prisma.item.findMany({
    where: {
      tenantId,
      status: "ACTIVE",
      itemType: { in: ["RAW_MATERIAL", "SEMI_FINISHED", "CONSUMABLE"] },
    },
    orderBy: { name: "asc" },
  })
}
