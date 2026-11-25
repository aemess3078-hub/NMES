// "use server" 파일 밖에 둔 서버 전용 코드(외부에서 서버 액션으로 호출할 수 없다). 원본: common-code.actions.ts


import { prisma } from "@/lib/db/prisma"
import { getTenantId, requireRole } from "@/lib/auth"
import { revalidatePath } from "next/cache"
import { requireResourcePermission } from "@/lib/auth/role-permissions"
import { checkDowntimeReasonReferencesForBulk } from "./reference-check.server"


export const DOWNTIME_REASON_GROUP_CODE = "DOWNTIME_REASON"

// 타입 정의
export type CodeGroupWithCodes = {
  id: string
  tenantId: string
  groupCode: string
  groupName: string
  description: string | null
  isSystem: boolean
  isActive: boolean
  createdAt: Date
  updatedAt: Date
  codes: {
    id: string
    groupId: string
    code: string
    name: string
    description: string | null
    displayOrder: number
    isActive: boolean
    extra: unknown
    createdAt: Date
    updatedAt: Date
  }[]
}

export async function getOwnedCodeGroup(id: string, tenantId: string) {
  return prisma.codeGroup.findFirst({
    where: { id, tenantId },
    include: { codes: { orderBy: { displayOrder: "asc" } } },
  })
}

export async function getOwnedCommonCode(id: string, tenantId: string) {
  return prisma.commonCode.findFirst({
    where: { id, group: { tenantId } },
    include: { group: { select: { groupCode: true, tenantId: true } } },
  })
}

export async function assertDowntimeReasonDeleteAllowed(codeId: string) {
  const reference = await checkDowntimeReasonReferencesForBulk(codeId)
  if (!reference.canDelete) {
    throw new Error(`사용 이력이 있어 삭제할 수 없습니다: ${reference.reasons.join(", ")}`)
  }
}

export async function assertDowntimeReasonIdentityChangeAllowed(
  current: { id: string; code: string; name: string; group: { groupCode: string } },
  data: { code?: string; name?: string }
) {
  if (current.group.groupCode !== DOWNTIME_REASON_GROUP_CODE) return
  const codeChanged = data.code !== undefined && data.code !== current.code
  const nameChanged = data.name !== undefined && data.name !== current.name
  if (!codeChanged && !nameChanged) return

  const reference = await checkDowntimeReasonReferencesForBulk(current.id)
  if (!reference.canDelete) {
    throw new Error(`비가동 이력에서 사용 중인 사유의 코드/명칭은 변경할 수 없습니다: ${reference.reasons.join(", ")}`)
  }
}

// CodeGroup 입력 타입
export type CreateCodeGroupInput = {
  groupCode: string
  groupName: string
  description?: string | null
  isActive?: boolean
}

// CommonCode 입력 타입
export type CreateCommonCodeInput = {
  groupId: string
  code: string
  name: string
  description?: string | null
  displayOrder?: number
  isActive?: boolean
  extra?: import("@prisma/client").Prisma.NullableJsonNullValueInput | import("@prisma/client").Prisma.InputJsonValue
}


// 1. 전체 CodeGroup + codes 조회
export async function getCodeGroups(): Promise<CodeGroupWithCodes[]> {
  const tenantId = await getTenantId()
  return prisma.codeGroup.findMany({
    where: { tenantId },
    include: { codes: { orderBy: { displayOrder: "asc" } } },
    orderBy: { groupCode: "asc" },
  })
}


// 2. 단건 조회
export async function getCodeGroupById(id: string): Promise<CodeGroupWithCodes | null> {
  const tenantId = await getTenantId()
  return getOwnedCodeGroup(id, tenantId)
}
