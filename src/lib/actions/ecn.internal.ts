// "use server" 파일 밖에 둔 서버 전용 코드(외부에서 서버 액션으로 호출할 수 없다). 원본: ecn.actions.ts


import { prisma } from "@/lib/db/prisma"
import { ECNStatus } from "@prisma/client"
import { revalidatePath } from "next/cache"
import { getCurrentUser, requireRole, type CurrentUser } from "@/lib/auth"
import { isMissingDbObjectError } from "@/lib/db/prisma-error"
import { requireResourcePermission, requireResourceReadAccess } from "@/lib/auth/role-permissions"
import { demoteOtherDefaultBoms, lockBomItem, resolveEcnTargetBom } from "@/lib/bom-default-guard"


export type ECNDetail = {
  id: string
  engineeringChangeId: string
  changeTarget: string
  actionType: string
  beforeValue: any
  afterValue: any
  description: string | null
}

export type ECNWithDetails = {
  id: string
  tenantId: string
  ecnNo: string
  title: string
  reason: string
  changeType: string
  targetItemId: string
  status: ECNStatus
  requestedBy: string
  approvedBy: string | null
  requestedAt: Date
  approvedAt: Date | null
  implementedAt: Date | null
  note: string | null
  createdAt: Date
  updatedAt: Date
  item: { id: string; code: string; name: string; itemType: string }
  requester: { id: string; name: string; email: string }
  approver: { id: string; name: string; email: string } | null
  details: ECNDetail[]
}

export const ECN_INCLUDE = {
  item: { select: { id: true, code: true, name: true, itemType: true } },
  requester: { select: { id: true, name: true, email: true } },
  approver: { select: { id: true, name: true, email: true } },
  details: true,
} as const

export const MANAGER_ROLES = new Set(["OWNER", "ADMIN", "MANAGER"])
export const OPERATOR_DELETE_STATUSES: ECNStatus[] = ["DRAFT", "SUBMITTED", "REVIEWING"]
export const OPERATOR_UPDATE_STATUSES: ECNStatus[] = ["DRAFT", "SUBMITTED"]

export function isManagerRole(user: CurrentUser) {
  return MANAGER_ROLES.has(user.role)
}

export async function requireECNUser(): Promise<CurrentUser> {
  const user = await getCurrentUser()
  if (!user) throw new Error("인증이 필요합니다.")
  return user
}

export function assertSameTenant(ecn: { tenantId: string }, user: CurrentUser) {
  if (ecn.tenantId !== user.tenantId) {
    throw new Error("권한이 없습니다.")
  }
}

export function assertOwner(ecn: { requestedBy: string }, user: CurrentUser, message: string) {
  if (ecn.requestedBy !== user.profileId) {
    throw new Error(message)
  }
}

export async function generateECNNo(tenantId: string): Promise<string> {
  const year = new Date().getFullYear()
  const prefix = `ECN-${year}-`
  const last = await prisma.engineeringChange.findFirst({
    where: { tenantId, ecnNo: { startsWith: prefix } },
    orderBy: { ecnNo: "desc" },
    select: { ecnNo: true },
  })
  const seq = last ? (parseInt(last.ecnNo.split("-")[2] ?? "0", 10) || 0) + 1 : 1
  return `${prefix}${String(seq).padStart(3, "0")}`
}

export type ECNDetailInput = {
  changeTarget: string
  actionType: string
  beforeValue?: any
  afterValue?: any
  description?: string
}

export type CreateECNInput = {
  title: string
  reason: string
  changeType: string
  targetItemId: string
  note?: string
  details: ECNDetailInput[]
}

export async function implementECNLegacy(id: string) {
  await requireRole("ADMIN")
  const ecn = await prisma.engineeringChange.findUniqueOrThrow({
    where: { id },
    include: { details: true },
  })
  if (ecn.status !== "APPROVED") {
    throw new Error("승인(APPROVED) 상태의 ECN만 적용할 수 있습니다")
  }

  await prisma.$transaction(async (tx) => {
    if (ecn.changeType === "BOM" || ecn.changeType === "BOTH") {
      await lockBomItem(tx, ecn.tenantId, ecn.targetItemId)
      const activeBoms = await tx.bOM.findMany({
        where: { tenantId: ecn.tenantId, itemId: ecn.targetItemId, status: "ACTIVE" },
        include: { bomItems: true },
      })
      const currentBOM = resolveEcnTargetBom(activeBoms)
      if (currentBOM) {
        await tx.bOM.update({ where: { id: currentBOM.id }, data: { status: "INACTIVE", isDefault: false } })
        const versionNum = parseFloat(currentBOM.version) || 1
        let candidate = versionNum + 1
        const taken = new Set((await tx.bOM.findMany({ where: { tenantId: ecn.tenantId, itemId: ecn.targetItemId }, select: { version: true } })).map((b) => b.version))
        while (taken.has(candidate.toFixed(1))) candidate += 1
        const newVersion = candidate.toFixed(1)

        const afterValueDetails = ecn.details.filter(
          (d) => d.changeTarget === "BOM_ITEM" && d.afterValue
        )
        let newBomItems: any[]
        if (afterValueDetails.length > 0) {
          newBomItems = afterValueDetails.map((d: any, idx: number) => ({
            componentItemId: d.afterValue.componentItemId ?? currentBOM.bomItems[idx]?.componentItemId,
            seq: d.afterValue.seq ?? idx + 1,
            qtyPer: d.afterValue.qtyPer ?? 1,
            scrapRate: d.afterValue.scrapRate ?? 0,
          }))
        } else {
          newBomItems = currentBOM.bomItems.map((bi) => ({
            componentItemId: bi.componentItemId,
            seq: bi.seq,
            qtyPer: bi.qtyPer,
            scrapRate: bi.scrapRate,
          }))
        }

        const createdBom = await tx.bOM.create({
          data: {
            tenantId: ecn.tenantId,
            itemId: ecn.targetItemId,
            version: newVersion,
            isDefault: true,
            status: "ACTIVE",
            bomItems: { create: newBomItems },
          },
        })
        await demoteOtherDefaultBoms(tx, ecn.tenantId, ecn.targetItemId, createdBom.id)
      }
    }

    if (ecn.changeType === "ROUTING" || ecn.changeType === "BOTH") {
      const currentItemRouting = await tx.itemRouting.findFirst({
        where: {
          itemId: ecn.targetItemId,
          isDefault: true,
          routing: { status: "ACTIVE" },
        },
        include: { routing: { include: { operations: true } } },
      })
      if (currentItemRouting) {
        const currentRouting = currentItemRouting.routing
        await tx.routing.update({ where: { id: currentRouting.id }, data: { status: "INACTIVE" } })
        const versionNum = parseFloat(currentRouting.version) || 1
        const newVersion = (versionNum + 1).toFixed(1)

        const newOps = currentRouting.operations.map((op) => ({
          seq: op.seq,
          operationCode: op.operationCode,
          name: op.name,
          workCenterId: op.workCenterId,
          standardTime: op.standardTime,
        }))

        const newRouting = await tx.routing.create({
          data: {
            tenantId: ecn.tenantId,
            code: currentRouting.code + '-V' + newVersion.replace('.', ''),
            name: currentRouting.name,
            version: newVersion,
            status: "ACTIVE",
            operations: { create: newOps },
          },
        })

        // 기존 ItemRouting 비활성화 후 신규 ItemRouting 생성
        await tx.itemRouting.update({
          where: { id: currentItemRouting.id },
          data: { isDefault: false },
        })
        await tx.itemRouting.create({
          data: {
            tenantId: ecn.tenantId,
            itemId: ecn.targetItemId,
            routingId: newRouting.id,
            isDefault: true,
          },
        })
      }
    }

    await tx.engineeringChange.update({
      where: { id },
      data: { status: "IMPLEMENTED", implementedAt: new Date() },
    })

    // AuditLog: 실제 스키마 필드명 사용
    // actorId, entityType, entityId, action(AuditAction enum), afterData
    await tx.auditLog.create({
      data: {
        tenantId: ecn.tenantId,
        actorId: ecn.requestedBy,
        actorType: "USER",
        entityType: "EngineeringChange",
        entityId: id,
        action: "UPDATE",
        afterData: { ecnNo: ecn.ecnNo, changeType: ecn.changeType, status: "IMPLEMENTED" },
        menuName: "변경관리(ECN)",
      },
    })
  })

  revalidatePath("/app/mes/ecn")
}


export async function getItemsForECN(tenantId: string) {
  try {
    return await prisma.item.findMany({
      where: { tenantId, itemType: { in: ["FINISHED", "SEMI_FINISHED"] }, status: "ACTIVE" },
      select: { id: true, code: true, name: true, spec: true, itemType: true },
      orderBy: { name: "asc" },
    })
  } catch (error) {
    if (isMissingDbObjectError(error)) return []
    throw error
  }
}
