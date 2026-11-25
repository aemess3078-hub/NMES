// "use server" 파일 밖에 둔 서버 전용 코드(외부에서 서버 액션으로 호출할 수 없다). 원본: bom.actions.ts


import { getTenantId, requireRole } from "@/lib/auth"
import { prisma } from "@/lib/db/prisma"
import { BOMStatus, Prisma } from "@prisma/client"
import { revalidatePath } from "next/cache"
import { requireResourcePermission } from "@/lib/auth/role-permissions"
import { actionError, actionOk, type ActionResult } from "@/lib/errors/action-result"
import { UserError } from "@/lib/errors/user-error"
import { validateBomComponents, validateBomStructure } from "@/lib/bom-validation"
import { assertDefaultBomIsActive, demoteOtherDefaultBoms, lockBomItem } from "@/lib/bom-default-guard"


export type BOMWithDetails = {
  id: string
  tenantId: string
  itemId: string
  version: string
  isDefault: boolean
  status: BOMStatus
  createdAt: Date
  updatedAt: Date
  item: {
    id: string
    code: string
    name: string
    itemType: string
    category: { id: string; name: string } | null
  }
  bomItems: {
    id: string
    bomId: string
    componentItemId: string
    seq: number
    qtyPer: number
    scrapRate: number
    componentItem: {
      id: string
      code: string
      name: string
      itemType: string
      uom: string
    }
  }[]
}

export function serializeBom(bom: any): BOMWithDetails {
  return {
    ...bom,
    bomItems: bom.bomItems.map((bi: any) => ({
      ...bi,
      qtyPer: Number(bi.qtyPer),
      scrapRate: Number(bi.scrapRate),
    })),
  }
}

export type BOMItemInput = {
  componentItemId: string
  seq: number
  qtyPer: number
  scrapRate: number
}

export type CreateBomInput = {
  itemId: string
  version: string
  isDefault: boolean
  status: BOMStatus
  bomItems: BOMItemInput[]
}

export async function loadAndValidate(tenantId: string, data: CreateBomInput) {
  const parent = await prisma.item.findFirst({ where: { id: data.itemId, tenantId }, select: { id: true, status: true, code: true } })
  if (!parent) throw new UserError("BOM 대상 품목을 찾을 수 없습니다.", "BOM_PARENT_NOT_FOUND")
  if (!data.version || !data.version.trim()) throw new UserError("BOM 버전을 입력해 주세요.", "BOM_VERSION_REQUIRED")
  validateBomStructure(data.itemId, data.bomItems)
  assertDefaultBomIsActive(data.isDefault, data.status)
  const components = await prisma.item.findMany({
    where: { tenantId, id: { in: data.bomItems.map((b) => b.componentItemId) } },
    select: { id: true, code: true, status: true },
  })
  validateBomComponents(data.bomItems, components)
}

export async function countBomUsage(bomId: string) {
  const [workOrders, planItems, costs] = await Promise.all([
    prisma.workOrder.count({ where: { bomId } }),
    prisma.productionPlanItem.count({ where: { bomId } }),
    prisma.itemCost.count({ where: { bomId } }),
  ])
  return { workOrders, planItems, costs, total: workOrders + planItems + costs }
}

export function duplicateVersionMessage(error: unknown): UserError | null {
  if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2002") {
    return new UserError("같은 품목에 같은 버전의 BOM이 이미 있습니다. 다른 버전을 입력해 주세요.", "BOM_DUPLICATE_VERSION")
  }
  return null
}


export async function getBoms(): Promise<BOMWithDetails[]> {
  const tenantId = await getTenantId()
  const boms = await prisma.bOM.findMany({
    where: { tenantId },
    include: {
      item: { include: { category: true } },
      bomItems: {
        include: { componentItem: true },
        orderBy: { seq: "asc" },
      },
    },
    orderBy: [{ item: { name: "asc" } }, { version: "asc" }],
  })
  return boms.map(serializeBom)
}


export async function getBomById(id: string): Promise<BOMWithDetails | null> {
  const tenantId = await getTenantId()
  const bom = await prisma.bOM.findFirst({
    where: { id, tenantId },
    include: {
      item: { include: { category: true } },
      bomItems: {
        include: { componentItem: true },
        orderBy: { seq: "asc" },
      },
    },
  })
  return bom ? serializeBom(bom) : null
}


export async function getItemsForBom() {
  const tenantId = await getTenantId()
  return prisma.item.findMany({
    where: { tenantId, itemType: { in: ["FINISHED", "SEMI_FINISHED"] } },
    select: { id: true, code: true, name: true, spec: true, itemType: true },
    orderBy: { code: "asc" },
  })
}


export async function getComponentItems() {
  const tenantId = await getTenantId()
  return prisma.item.findMany({
    where: { tenantId, itemType: { in: ["RAW_MATERIAL", "SEMI_FINISHED", "CONSUMABLE"] } },
    select: { id: true, code: true, name: true, spec: true, itemType: true, uom: true },
    orderBy: { code: "asc" },
  })
}
