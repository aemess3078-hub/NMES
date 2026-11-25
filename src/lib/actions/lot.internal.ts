// "use server" 파일 밖에 둔 서버 전용 코드(외부에서 서버 액션으로 호출할 수 없다). 원본: lot.actions.ts


import { prisma } from "@/lib/db/prisma"
import { generateMaterialReceiptLotNoRuleAware } from "@/lib/lot-numbering/rule-aware"
import { revalidatePath } from "next/cache"
import { requireLogin, requireResourcePermission, requireResourceReadAccess } from "@/lib/auth/role-permissions"


// ─── Types ────────────────────────────────────────────────────────────────────

export type LotWithDetails = {
  id: string
  tenantId: string
  itemId: string
  lotNo: string
  status: string
  qty: any // Decimal (from InventoryBalance total, computed)
  manufactureDate: Date | null
  expiryDate: Date | null
  createdAt: Date
  item: {
    id: string
    code: string
    name: string
    itemType: string
    uom: string
    categoryId: string | null
  }
}

export type LotGenealogyNode = {
  id: string
  lotNo: string
  itemName: string
  itemCode: string
  status: string
  qty: any
  relationType: string | null // LotGenealogyRelation enum (루트는 null)
  children?: LotGenealogyNode[]
}

export type CreateLotInput = {
  itemId: string
  lotNo: string
  qty: number
  manufactureDate?: string | null
  expiryDate?: string | null
}

// ─── 재귀 정추적 헬퍼 ─────────────────────────────────────────────────────────

export async function buildForwardTree(
  lotId: string,
  depth: number = 0
): Promise<LotGenealogyNode> {
  const lot = await prisma.lot.findUnique({
    where: { id: lotId },
    include: { item: true },
  })
  if (!lot) throw new Error(`LOT not found: ${lotId}`)

  const totalQty = await prisma.inventoryBalance
    .aggregate({
      where: { lotId },
      _sum: { qtyOnHand: true },
    })
    .then((r) => Number(r._sum.qtyOnHand ?? 0))

  const node: LotGenealogyNode = {
    id: lot.id,
    lotNo: lot.lotNo,
    itemName: lot.item.name,
    itemCode: lot.item.code,
    status: lot.status,
    qty: totalQty,
    relationType: null,
    children: [],
  }

  if (depth >= 10) return node

  const genealogies = await prisma.lotGenealogy.findMany({
    where: { parentLotId: lotId },
    include: { childLot: { include: { item: true } } },
  })

  for (const g of genealogies) {
    const childNode = await buildForwardTree(g.childLotId, depth + 1)
    childNode.relationType = g.relationType
    node.children!.push(childNode)
  }

  return node
}

// ─── 재귀 역추적 헬퍼 ─────────────────────────────────────────────────────────

export async function buildBackwardTree(
  lotId: string,
  depth: number = 0
): Promise<LotGenealogyNode> {
  const lot = await prisma.lot.findUnique({
    where: { id: lotId },
    include: { item: true },
  })
  if (!lot) throw new Error(`LOT not found: ${lotId}`)

  const totalQty = await prisma.inventoryBalance
    .aggregate({
      where: { lotId },
      _sum: { qtyOnHand: true },
    })
    .then((r) => Number(r._sum.qtyOnHand ?? 0))

  const node: LotGenealogyNode = {
    id: lot.id,
    lotNo: lot.lotNo,
    itemName: lot.item.name,
    itemCode: lot.item.code,
    status: lot.status,
    qty: totalQty,
    relationType: null,
    children: [],
  }

  if (depth >= 10) return node

  const genealogies = await prisma.lotGenealogy.findMany({
    where: { childLotId: lotId },
    include: { parentLot: { include: { item: true } } },
  })

  for (const g of genealogies) {
    const parentNode = await buildBackwardTree(g.parentLotId, depth + 1)
    parentNode.relationType = g.relationType
    node.children!.push(parentNode)
  }

  return node
}


// ─── 품목 목록 (LOT 전용) ─────────────────────────────────────────────────────

export async function getItemsForLot() {
  return prisma.item.findMany({
    select: {
      id: true,
      code: true,
      name: true,
      spec: true,
      itemType: true,
      uom: true,
      categoryId: true,
    },
    where: { status: "ACTIVE" },
    orderBy: { code: "asc" },
  })
}


// ─── 사이트 목록 (LOT 전용) ───────────────────────────────────────────────────

export async function getSitesForLot() {
  return prisma.site.findMany({
    select: { id: true, code: true, name: true },
    orderBy: { name: "asc" },
  })
}
