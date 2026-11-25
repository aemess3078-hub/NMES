"use server"


import { getTenantId, requireRole } from "@/lib/auth"
import { prisma } from "@/lib/db/prisma"
import { BOMStatus, Prisma } from "@prisma/client"
import { revalidatePath } from "next/cache"
import { requireResourcePermission } from "@/lib/auth/role-permissions"
import { actionError, actionOk, type ActionResult } from "@/lib/errors/action-result"
import { UserError } from "@/lib/errors/user-error"
import { validateBomComponents, validateBomStructure } from "@/lib/bom-validation"
import { assertDefaultBomIsActive, demoteOtherDefaultBoms, lockBomItem } from "@/lib/bom-default-guard"
import { serializeBom, loadAndValidate, countBomUsage, duplicateVersionMessage, type BOMWithDetails, type BOMItemInput, type CreateBomInput } from "./bom.internal"
export type { BOMWithDetails, BOMItemInput, CreateBomInput } from "./bom.internal"



export async function createBom(data: CreateBomInput, _tenantId?: string): Promise<ActionResult<{ id: string }>> {
  try {
    await requireResourcePermission("BOM", "CREATE")
    const actor = await requireRole("OPERATOR")
    const tenantId = await getTenantId()
    await loadAndValidate(tenantId, data)
    const { bomItems, ...bomFields } = data
    let bom
    try {
      bom = await prisma.$transaction(async (tx) => {
        await lockBomItem(tx, tenantId, data.itemId)
        const created = await tx.bOM.create({
          data: {
            ...bomFields,
            tenantId,
            bomItems: {
              create: bomItems.map((item) => ({
                componentItemId: item.componentItemId,
                seq: item.seq,
                qtyPer: item.qtyPer,
                scrapRate: item.scrapRate,
              })),
            },
          },
        })
        if (created.isDefault) await demoteOtherDefaultBoms(tx, tenantId, created.itemId, created.id)
        return created
      })
    } catch (error) {
      throw duplicateVersionMessage(error) ?? error
    }
    await prisma.auditLog.create({
      data: {
        tenantId,
        actorId: actor.id,
        actorLabel: actor.name,
        entityType: "BOM",
        entityId: bom.id,
        action: "CREATE",
        afterData: { itemId: bom.itemId, version: bom.version, status: bom.status, bomItemCount: bomItems.length },
        menuName: "BOM",
      },
    }).catch(() => {})
    revalidatePath("/app/mes/bom")
    return actionOk({ id: bom.id })
  } catch (error) {
    return actionError(error, "BOM을 저장하지 못했습니다. 잠시 후 다시 시도해 주세요.", "createBom")
  }
}


export async function updateBom(id: string, data: CreateBomInput): Promise<ActionResult<{ id: string }>> {
  try {
    await requireResourcePermission("BOM", "UPDATE")
    const actor = await requireRole("OPERATOR")
    const tenantId = await getTenantId()
    const owned = await prisma.bOM.findFirst({ where: { id, tenantId } })
    if (!owned) throw new UserError("BOM을 찾을 수 없습니다.", "NOT_FOUND")
    await loadAndValidate(tenantId, data)

    const usage = await countBomUsage(id)
    if (usage.total > 0 && (owned.itemId !== data.itemId || owned.version !== data.version)) {
      throw new UserError("이미 작업지시·생산계획·원가에서 사용 중인 BOM은 대상 품목과 버전을 바꿀 수 없습니다. 새 버전으로 등록해 주세요.", "BOM_IN_USE")
    }

    const { bomItems, ...bomFields } = data
    const { itemId, version, isDefault, status } = bomFields
    try {
      await prisma.$transaction(async (tx) => {
        await lockBomItem(tx, tenantId, itemId)
        await tx.bOMItem.deleteMany({ where: { bomId: id } })
        await tx.bOM.update({
          where: { id },
          data: {
            itemId,
            version,
            isDefault,
            status,
            bomItems: {
              create: bomItems.map((item) => ({
                componentItemId: item.componentItemId,
                seq: item.seq,
                qtyPer: item.qtyPer,
                scrapRate: item.scrapRate,
              })),
            },
          },
        })
        if (isDefault) await demoteOtherDefaultBoms(tx, tenantId, itemId, id)
      })
    } catch (error) {
      throw duplicateVersionMessage(error) ?? error
    }
    await prisma.auditLog.create({
      data: {
        tenantId,
        actorId: actor.id,
        actorLabel: actor.name,
        entityType: "BOM",
        entityId: id,
        action: "UPDATE",
        beforeData: { itemId: owned.itemId, version: owned.version, status: owned.status },
        afterData: { itemId, version, status, bomItemCount: bomItems.length },
        menuName: "BOM",
      },
    }).catch(() => {})
    revalidatePath("/app/mes/bom")
    return actionOk({ id })
  } catch (error) {
    return actionError(error, "BOM을 저장하지 못했습니다. 잠시 후 다시 시도해 주세요.", "updateBom")
  }
}


export async function deleteBom(id: string): Promise<ActionResult> {
  try {
    await requireResourcePermission("BOM", "DELETE")
    const actor = await requireRole("OPERATOR")
    const tenantId = await getTenantId()
    const owned = await prisma.bOM.findFirst({ where: { id, tenantId } })
    if (!owned) throw new UserError("BOM을 찾을 수 없습니다.", "NOT_FOUND")

    const usage = await countBomUsage(id)
    if (usage.total > 0) {
      const parts: string[] = []
      if (usage.workOrders > 0) parts.push(`작업지시 ${usage.workOrders}건`)
      if (usage.planItems > 0) parts.push(`생산계획 ${usage.planItems}건`)
      if (usage.costs > 0) parts.push(`원가 ${usage.costs}건`)
      throw new UserError(`이 BOM은 ${parts.join(", ")}에서 사용 중이라 삭제할 수 없습니다. 사용 중지(INACTIVE) 처리를 이용해 주세요.`, "BOM_IN_USE")
    }

    try {
      await prisma.$transaction([
        prisma.bOMItem.deleteMany({ where: { bomId: id } }),
        prisma.bOM.delete({ where: { id } }),
      ])
    } catch (error) {
      if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2003") {
        throw new UserError("이 BOM은 다른 데이터에서 사용 중이라 삭제할 수 없습니다. 사용 중지(INACTIVE) 처리를 이용해 주세요.", "BOM_IN_USE")
      }
      throw error
    }
    await prisma.auditLog.create({
      data: {
        tenantId,
        actorId: actor.id,
        actorLabel: actor.name,
        entityType: "BOM",
        entityId: id,
        action: "DELETE",
        beforeData: { itemId: owned.itemId, version: owned.version, status: owned.status },
        menuName: "BOM",
      },
    }).catch(() => {})
    revalidatePath("/app/mes/bom")
    return actionOk()
  } catch (error) {
    return actionError(error, "BOM을 삭제하지 못했습니다. 잠시 후 다시 시도해 주세요.", "deleteBom")
  }
}
