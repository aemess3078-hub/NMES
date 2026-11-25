"use server"


import { prisma } from "@/lib/db/prisma"
import { generateMaterialReceiptLotNoRuleAware } from "@/lib/lot-numbering/rule-aware"
import { revalidatePath } from "next/cache"
import { requireLogin, requireResourcePermission, requireResourceReadAccess } from "@/lib/auth/role-permissions"
import { buildForwardTree, buildBackwardTree, type LotWithDetails, type LotGenealogyNode, type CreateLotInput } from "./lot.internal"
export type { LotWithDetails, LotGenealogyNode, CreateLotInput } from "./lot.internal"



// ─── LOT 전체 조회 ────────────────────────────────────────────────────────────

export async function getLots(): Promise<LotWithDetails[]> {
  await requireResourceReadAccess("LOT")
  const lots = await prisma.lot.findMany({
    include: {
      item: {
        select: {
          id: true,
          code: true,
          name: true,
          itemType: true,
          uom: true,
          categoryId: true,
        },
      },
      inventoryBalances: {
        select: { qtyOnHand: true },
      },
    },
    orderBy: { createdAt: "desc" },
  })

  return lots.map((lot) => {
    const totalQty = lot.inventoryBalances.reduce(
      (sum, b) => sum + Number(b.qtyOnHand),
      0
    )
    return {
      id: lot.id,
      tenantId: lot.tenantId,
      itemId: lot.itemId,
      lotNo: lot.lotNo,
      status: lot.status,
      qty: totalQty,
      manufactureDate: lot.manufactureDate,
      expiryDate: lot.expiryDate,
      createdAt: lot.createdAt,
      item: {
        id: lot.item.id,
        code: lot.item.code,
        name: lot.item.name,
        itemType: lot.item.itemType,
        uom: lot.item.uom,
        categoryId: lot.item.categoryId,
      },
    }
  }) as LotWithDetails[]
}


// ─── LOT 생성 ─────────────────────────────────────────────────────────────────

export async function createLot(data: CreateLotInput, tenantId: string) {
  await requireResourcePermission("LOT", "CREATE")
  const existing = await prisma.lot.findFirst({
    where: { tenantId, lotNo: data.lotNo },
  })
  if (existing) {
    throw new Error(`LOT번호 '${data.lotNo}'는 이미 존재합니다.`)
  }

  await prisma.lot.create({
    data: {
      tenantId,
      itemId: data.itemId,
      lotNo: data.lotNo,
      status: "ACTIVE",
      manufactureDate: data.manufactureDate ? new Date(data.manufactureDate) : null,
      expiryDate: data.expiryDate ? new Date(data.expiryDate) : null,
    },
  })

  revalidatePath("/app/mes/lot")
}


// ─── LOT 상태 변경 ────────────────────────────────────────────────────────────

export async function updateLotStatus(id: string, status: string) {
  await requireResourcePermission("LOT", "UPDATE")
  await prisma.lot.update({
    where: { id },
    data: { status: status as any },
  })
  revalidatePath("/app/mes/lot")
}


// ─── LOT 번호 자동 생성 ───────────────────────────────────────────────────────

export async function generateLotNo(itemId: string, tenantId: string): Promise<string> {
  await requireLogin()
  const item = await prisma.item.findUnique({
    where: { id: itemId },
    select: {
      code: true,
      itemType: true,
      lotNumberingType: true,
      lotPrefix: true,
      manualLotPolicy: true,
      itemGroup: { select: { code: true } },
      category: { select: { code: true } },
    },
  })
  return generateMaterialReceiptLotNoRuleAware(prisma, tenantId, {
    itemCode: item?.code,
    itemGroupCode: item?.itemGroup?.code,
    itemCategoryCode: item?.category?.code,
    itemType: item?.itemType,
    lotNumberingType: item?.lotNumberingType,
    lotPrefix: item?.lotPrefix,
    manualLotPolicy: item?.manualLotPolicy,
  })
}


// ─── 정추적 (Forward): 이 LOT → 자식 LOT들 ──────────────────────────────────

export async function getLotForwardTrace(lotId: string): Promise<LotGenealogyNode> {
  await requireResourceReadAccess("LOT")
  return buildForwardTree(lotId, 0)
}


// ─── 역추적 (Backward): 이 LOT ← 부모 LOT들 ─────────────────────────────────

export async function getLotBackwardTrace(lotId: string): Promise<LotGenealogyNode> {
  await requireResourceReadAccess("LOT")
  return buildBackwardTree(lotId, 0)
}


// ─── LOT 검색 (Traceability 검색용) ──────────────────────────────────────────

export async function searchLotByNo(lotNo: string, tenantId: string) {
  await requireResourceReadAccess("LOT")
  return prisma.lot.findFirst({
    where: {
      tenantId,
      lotNo: { contains: lotNo },
    },
    include: { item: true },
  })
}
