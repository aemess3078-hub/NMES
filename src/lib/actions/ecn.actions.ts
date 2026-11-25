"use server"


import { prisma } from "@/lib/db/prisma"
import { ECNStatus } from "@prisma/client"
import { revalidatePath } from "next/cache"
import { getCurrentUser, requireRole, type CurrentUser } from "@/lib/auth"
import { isMissingDbObjectError } from "@/lib/db/prisma-error"
import { requireResourcePermission, requireResourceReadAccess } from "@/lib/auth/role-permissions"
import { demoteOtherDefaultBoms, lockBomItem, resolveEcnTargetBom } from "@/lib/bom-default-guard"
import { ECN_INCLUDE, MANAGER_ROLES, OPERATOR_DELETE_STATUSES, OPERATOR_UPDATE_STATUSES, isManagerRole, requireECNUser, assertSameTenant, assertOwner, generateECNNo, implementECNLegacy, type ECNDetail, type ECNWithDetails, type ECNDetailInput, type CreateECNInput } from "./ecn.internal"
export type { ECNDetail, ECNWithDetails, ECNDetailInput, CreateECNInput } from "./ecn.internal"



/**
 * 변경관리 목록 조회
 * - ADMIN/MANAGER/OWNER: 같은 tenant의 전체 ECN 조회
 * - OPERATOR/VIEWER: 본인이 요청한 ECN만 조회
 */
export async function getECNs(
  tenantId: string,
  profileId: string,
  isAdmin: boolean,
): Promise<ECNWithDetails[]> {
  await requireResourceReadAccess("ECN")
  try {
    const results = await prisma.engineeringChange.findMany({
      where: {
        tenantId,
        ...(isAdmin ? {} : { requestedBy: profileId }),
      },
      include: ECN_INCLUDE,
      orderBy: { createdAt: "desc" },
    })
    return results as any
  } catch (error) {
    if (isMissingDbObjectError(error)) return []
    throw error
  }
}


export async function getECNById(id: string): Promise<ECNWithDetails | null> {
  await requireResourceReadAccess("ECN")
  const result = await prisma.engineeringChange.findUnique({
    where: { id },
    include: ECN_INCLUDE,
  })
  return result as any
}


export async function getCurrentBOM(itemId: string) {
  await requireResourceReadAccess("ECN")
  const candidates = await prisma.bOM.findMany({
    where: { itemId, status: "ACTIVE" },
    include: {
      bomItems: {
        include: { componentItem: { select: { id: true, code: true, name: true, uom: true } } },
        orderBy: { seq: "asc" },
      },
    },
    orderBy: [{ isDefault: "desc" }, { createdAt: "desc" }],
  })
  // 기본 BOM 이 여러 개인 기존 데이터는 자동 수정하지 않는다. 화면 참고용은 기본 BOM 우선으로 첫 건을 보여준다.
  return candidates[0] ?? null
}


export async function getCurrentRouting(itemId: string) {
  await requireResourceReadAccess("ECN")
  const itemRouting = await prisma.itemRouting.findFirst({
    where: {
      itemId,
      isDefault: true,
      routing: { status: "ACTIVE" },
    },
    include: {
      routing: {
        include: {
          operations: {
            include: { workCenter: { select: { id: true, code: true, name: true } } },
            orderBy: { seq: "asc" },
          },
        },
      },
    },
  })
  return itemRouting?.routing ?? null
}


export async function createECN(data: CreateECNInput, tenantId: string, requestedBy: string) {
  await requireResourcePermission("ECN", "CREATE")
  const user = await requireRole("OPERATOR")
  if (tenantId !== user.tenantId || requestedBy !== user.profileId) {
    throw new Error("권한이 없습니다.")
  }

  const ecnNo = await generateECNNo(tenantId)
  await prisma.engineeringChange.create({
    data: {
      tenantId,
      ecnNo,
      title: data.title,
      reason: data.reason,
      changeType: data.changeType,
      targetItemId: data.targetItemId,
      status: "DRAFT",
      requestedBy,
      note: data.note,
      details: {
        create: data.details.map((d) => ({
          changeTarget: d.changeTarget,
          actionType: d.actionType,
          beforeValue: d.beforeValue,
          afterValue: d.afterValue,
          description: d.description,
        })),
      },
    },
  })
  revalidatePath("/app/mes/ecn")
}


export async function updateECN(id: string, data: CreateECNInput) {
  await requireResourcePermission("ECN", "UPDATE")
  const user = await requireECNUser()
  const current = await prisma.engineeringChange.findUniqueOrThrow({ where: { id } })
  assertSameTenant(current, user)

  if (!isManagerRole(user)) {
    if (user.role === "VIEWER") throw new Error("권한이 없습니다.")
    assertOwner(current, user, "본인이 작성한 변경요청만 수정할 수 있습니다.")
    if (!OPERATOR_UPDATE_STATUSES.includes(current.status)) {
      throw new Error("이미 처리된 변경요청은 수정할 수 없습니다.")
    }
  }

  await prisma.$transaction([
    prisma.engineeringChangeDetail.deleteMany({ where: { engineeringChangeId: id } }),
    prisma.engineeringChange.update({
      where: { id },
      data: {
        title: data.title,
        reason: data.reason,
        changeType: data.changeType,
        targetItemId: data.targetItemId,
        note: data.note,
        details: {
          create: data.details.map((d) => ({
            changeTarget: d.changeTarget,
            actionType: d.actionType,
            beforeValue: d.beforeValue,
            afterValue: d.afterValue,
            description: d.description,
          })),
        },
      },
    }),
  ])
  revalidatePath("/app/mes/ecn")
}


export async function deleteECN(id: string) {
  await requireResourcePermission("ECN", "DELETE")
  const user = await requireECNUser()
  const current = await prisma.engineeringChange.findUniqueOrThrow({ where: { id } })
  assertSameTenant(current, user)

  if (!isManagerRole(user)) {
    if (user.role === "VIEWER") throw new Error("권한이 없습니다.")
    assertOwner(current, user, "본인이 작성한 변경요청만 삭제할 수 있습니다.")
    if (!OPERATOR_DELETE_STATUSES.includes(current.status)) {
      throw new Error("이미 처리된 변경요청은 삭제할 수 없습니다.")
    }
  }

  await prisma.$transaction([
    prisma.engineeringChangeDetail.deleteMany({ where: { engineeringChangeId: id } }),
    prisma.engineeringChange.delete({ where: { id } }),
  ])
  revalidatePath("/app/mes/ecn")
}


export async function submitECN(id: string) {
  await requireResourcePermission("ECN", "UPDATE")
  const user = await requireECNUser()
  const current = await prisma.engineeringChange.findUniqueOrThrow({ where: { id } })
  assertSameTenant(current, user)

  if (!isManagerRole(user)) {
    if (user.role === "VIEWER") throw new Error("권한이 없습니다.")
    assertOwner(current, user, "본인이 작성한 변경요청만 제출할 수 있습니다.")
  }
  if (current.status !== "DRAFT") {
    throw new Error("이미 제출 또는 처리된 변경요청은 다시 제출할 수 없습니다.")
  }

  await prisma.engineeringChange.update({
    where: { id },
    data: { status: "SUBMITTED" },
  })
  revalidatePath("/app/mes/ecn")
}


export async function approveECN(id: string, approvedBy: string) {
  await requireResourcePermission("ECN", "APPROVE")
  void approvedBy
  const user = await requireRole("MANAGER")
  const current = await prisma.engineeringChange.findUniqueOrThrow({ where: { id } })
  assertSameTenant(current, user)

  if (!["SUBMITTED", "REVIEWING"].includes(current.status)) {
    throw new Error("제출 또는 검토 상태의 변경요청만 승인할 수 있습니다.")
  }
  await prisma.engineeringChange.update({
    where: { id },
    data: { status: "APPROVED", approvedBy: user.profileId, approvedAt: new Date() },
  })
  revalidatePath("/app/mes/ecn")
}


export async function rejectECN(id: string, approvedBy: string) {
  await requireResourcePermission("ECN", "APPROVE")
  void approvedBy
  const user = await requireRole("MANAGER")
  const current = await prisma.engineeringChange.findUniqueOrThrow({ where: { id } })
  assertSameTenant(current, user)

  if (!["SUBMITTED", "REVIEWING"].includes(current.status)) {
    throw new Error("제출 또는 검토 상태의 변경요청만 반려할 수 있습니다.")
  }
  await prisma.engineeringChange.update({
    where: { id },
    data: { status: "REJECTED", approvedBy: user.profileId, approvedAt: new Date() },
  })
  revalidatePath("/app/mes/ecn")
}


export async function implementECN(id: string) {
  await requireResourcePermission("ECN", "UPDATE")
  const user = await requireRole("ADMIN")
  const current = await prisma.engineeringChange.findUniqueOrThrow({ where: { id } })
  assertSameTenant(current, user)
  await implementECNLegacy(id)
}
