// "use server" 파일 밖에 둔 서버 전용 코드(외부에서 서버 액션으로 호출할 수 없다). 원본: downtime-reason.actions.ts


import { getTenantId, requireRole } from "@/lib/auth"
import { prisma } from "@/lib/db/prisma"
import { revalidatePath } from "next/cache"
import { checkDowntimeReasonReferencesForBulk, requireBulkDeletePermission } from "./reference-check.server"
import { requireLogin, requireResourcePermission } from "@/lib/auth/role-permissions"


export const GROUP_CODE = "DOWNTIME_REASON"
export const REVALIDATE  = "/app/mes/master/downtime-reasons"

export type DowntimeReason = {
  id:           string
  code:         string
  name:         string
  description:  string | null
  displayOrder: number
  isActive:     boolean
  createdAt:    Date
  updatedAt:    Date
}

// CodeGroup이 없으면 upsert로 생성 후 groupId 반환
export async function ensureGroup(tenantId: string): Promise<string> {
  const group = await prisma.codeGroup.upsert({
    where:  { tenantId_groupCode: { tenantId, groupCode: GROUP_CODE } },
    create: {
      tenantId,
      groupCode:   GROUP_CODE,
      groupName:   "비가동사유",
      description: "설비 비가동 발생 시 사용할 사유 기준정보",
      isSystem:    true,
      isActive:    true,
    },
    update: {},
  })
  return group.id
}

export type DowntimeReasonInput = {
  code:          string
  name:          string
  description?:  string | null
  displayOrder?: number
  isActive?:     boolean
}

export type DowntimeReasonDeleteCandidate = {
  id: string
  code: string
  name: string
  canDelete: boolean
  reasons: string[]
}

export type BulkDeleteDowntimeReasonsResult = {
  deleted: { id: string; code: string; name: string }[]
  blocked: { id: string; code: string; name: string; reasons: string[] }[]
  failed: { id: string; code: string; name: string; error: string }[]
}


export async function getDowntimeReasons(): Promise<DowntimeReason[]> {
  const tenantId = await getTenantId()
  const group = await prisma.codeGroup.findUnique({
    where:   { tenantId_groupCode: { tenantId, groupCode: GROUP_CODE } },
    include: { codes: { orderBy: { displayOrder: "asc" } } },
  })
  return (group?.codes ?? []).map((c) => ({
    id:           c.id,
    code:         c.code,
    name:         c.name,
    description:  c.description,
    displayOrder: c.displayOrder,
    isActive:     c.isActive,
    createdAt:    c.createdAt,
    updatedAt:    c.updatedAt,
  }))
}
