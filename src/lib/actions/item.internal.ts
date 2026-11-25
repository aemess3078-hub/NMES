// "use server" 파일 밖에 둔 서버 전용 코드(외부에서 서버 액션으로 호출할 수 없다). 원본: item.actions.ts


import { revalidatePath } from "next/cache"
import { getTenantId, requireRole, getCurrentUser, type CurrentUser } from "@/lib/auth"
import { isDeveloperUser } from "@/lib/developer"
import { prisma } from "@/lib/db/prisma"
import { Prisma, ItemStatus, UOM, LotNumberingType, ManualLotPolicy } from "@prisma/client"
import { ItemFormValues } from "@/app/app/mes/items/item-form-schema"
import { checkItemReferencesForBulk } from "./reference-check.server"
import { requireResourcePermission } from "@/lib/auth/role-permissions"
import { actionError } from "@/lib/errors/action-result"
import { formatScaledQty, toScaledQty } from "@/lib/quantity-scale"


/** 선택 일괄삭제 권한: ADMIN 이상, 또는 role 계층과 무관한 개발자 계정(loginId='test'). */
export async function requireBulkDeletePermission(): Promise<CurrentUser> {
  const user = await getCurrentUser()
  if (!user) throw new Error("UNAUTHORIZED")
  if (isDeveloperUser(user)) return user
  return requireRole("ADMIN", user)
}

export type ItemWithDetails = Prisma.ItemGetPayload<{
  include: {
    category: true
    itemGroup: true
    defaultWarehouse: { select: { id: true; code: true; name: true; siteId: true } }
  }
}>

// backward-compat alias
export type ItemWithCategory = ItemWithDetails

export type WarehouseForItemForm = {
  id: string
  code: string
  name: string
  siteId: string
  siteName: string
}

export async function resolveDefaultWarehouseId(
  tenantId: string,
  defaultWarehouseId: string | null | undefined,
): Promise<string | null> {
  if (!defaultWarehouseId) return null
  const warehouse = await prisma.warehouse.findFirst({
    where: { id: defaultWarehouseId, tenantId },
    select: { id: true },
  })
  if (!warehouse) throw new Error("INVALID_WAREHOUSE")
  return warehouse.id
}

export function resolveLotNumberingSettings(data: ItemFormValues): {
  lotNumberingType: LotNumberingType
  lotPrefix: string | null
  manualLotPolicy: ManualLotPolicy
} {
  if (!data.isLotTracked) {
    return {
      lotNumberingType: "DEFAULT",
      lotPrefix: null,
      manualLotPolicy: "ALLOWED",
    }
  }

  const lotNumberingType = (data.lotNumberingType ?? "DEFAULT") as LotNumberingType
  const requestedManualLotPolicy = (data.manualLotPolicy ?? "ALLOWED") as ManualLotPolicy
  const manualLotPolicy = lotNumberingType === "MANUAL" ? "REQUIRED" : requestedManualLotPolicy
  const lotPrefix = data.lotPrefix?.trim().toUpperCase() || null

  if (lotNumberingType === "PREFIX_MONTH_SEQ") {
    if (!lotPrefix) throw new Error("LOT_PREFIX_REQUIRED")
    if (!/^[A-Z0-9]+$/.test(lotPrefix)) throw new Error("INVALID_LOT_PREFIX")
  }

  return {
    lotNumberingType,
    lotPrefix: lotNumberingType === "PREFIX_MONTH_SEQ" ? lotPrefix : null,
    manualLotPolicy,
  }
}

export async function resolveCategoryAndValidateGroup(
  tenantId: string,
  categoryId: string,
  itemGroupId: string | null | undefined,
) {
  const category = await prisma.itemCategory.findFirst({
    where: { id: categoryId, tenantId },
  })
  if (!category) throw new Error("INVALID_CATEGORY")
  if (!category.itemType) throw new Error("CATEGORY_NO_TYPE")

  if (itemGroupId) {
    const group = await prisma.itemGroup.findFirst({
      where: { id: itemGroupId, tenantId },
    })
    if (!group) throw new Error("INVALID_GROUP")
    if (group.categoryId !== categoryId) throw new Error("GROUP_CATEGORY_MISMATCH")
  }

  return category.itemType
}

/** 안전재고 입력값을 검증한다. 빈 값이면 undefined(변경 없음). 음수·형식 오류는 INVALID_SAFETY_STOCK. */
export function parseSafetyStock(value: string | number | null | undefined): string | undefined {
  if (value === null || value === undefined || String(value).trim() === "") return undefined
  try {
    const scaled = toScaledQty(value, "안전재고")
    if (scaled < BigInt(0)) throw new Error("negative")
    return formatScaledQty(scaled)
  } catch {
    throw new Error("INVALID_SAFETY_STOCK")
  }
}

export type ItemReferenceCount = {
  bom: number
  bomComponent: number
  routing: number
  workOrder: number
  inventory: number
  salesOrder: number
  wipUnit: number
  txHistory: number
  workStandardMapping: number
}

export type DeleteItemResult =
  | { success: true }
  | { success: false; error: string; inUse?: boolean; detail?: string }

export type ItemDeleteCandidate = {
  id: string
  code: string
  name: string
  canDelete: boolean
  reasons: string[]
}

export type BulkDeleteItemsResult = {
  deleted: { id: string; code: string; name: string }[]
  blocked: { id: string; code: string; name: string; reasons: string[] }[]
  failed: { id: string; code: string; name: string; error: string }[]
}


export async function getItems(): Promise<ItemWithDetails[]> {
  const tenantId = await getTenantId()
  return prisma.item.findMany({
    where: { tenantId },
    include: {
      category: true,
      itemGroup: true,
      defaultWarehouse: { select: { id: true, code: true, name: true, siteId: true } },
    },
    orderBy: { code: "asc" },
  })
}


export async function getWarehousesForItemForm(): Promise<WarehouseForItemForm[]> {
  const tenantId = await getTenantId()
  const warehouses = await prisma.warehouse.findMany({
    where: { tenantId },
    select: {
      id: true,
      code: true,
      name: true,
      siteId: true,
      site: { select: { name: true } },
    },
    orderBy: [{ site: { name: "asc" } }, { name: "asc" }],
  })
  return warehouses.map((w) => ({
    id: w.id,
    code: w.code,
    name: w.name,
    siteId: w.siteId,
    siteName: w.site.name,
  }))
}


export async function getItemCategories() {
  const tenantId = await getTenantId()
  return prisma.itemCategory.findMany({
    where: { tenantId, itemType: { not: null } },
    orderBy: [{ displayOrder: "asc" }, { code: "asc" }],
  })
}


export async function getItemGroupsForForm() {
  const tenantId = await getTenantId()
  return prisma.itemGroup.findMany({
    where: { tenantId, isActive: true },
    select: { id: true, code: true, name: true, categoryId: true },
    orderBy: [{ displayOrder: "asc" }, { code: "asc" }],
  })
}


/** 품목 삭제 전 참조 건수 조회 (dry-run). DB를 수정하지 않는다. */
export async function checkItemReferences(id: string): Promise<ItemReferenceCount> {
  const tenantId = await getTenantId()
  const [bom, bomComponent, routing, workOrder, inventory, salesOrder, wipUnit, txHistory, workStandardMapping] =
    await Promise.all([
      prisma.bOM.count({ where: { itemId: id, tenantId } }),
      prisma.bOMItem.count({ where: { componentItemId: id } }),
      prisma.itemRouting.count({ where: { itemId: id } }),
      prisma.workOrder.count({ where: { itemId: id, tenantId } }),
      prisma.inventoryBalance.count({
        where: { itemId: id, tenantId, OR: [{ qtyOnHand: { gt: 0 } }, { qtyHold: { gt: 0 } }] },
      }),
      prisma.salesOrderItem.count({ where: { itemId: id } }),
      prisma.wipUnit.count({ where: { itemId: id, tenantId } }),
      prisma.inventoryTransaction.count({ where: { itemId: id, tenantId } }),
      prisma.workStandardMapping.count({ where: { itemId: id, tenantId } }),
    ])
  return { bom, bomComponent, routing, workOrder, inventory, salesOrder, wipUnit, txHistory, workStandardMapping }
}
