// "use server" 파일 밖에 둔 서버 전용 코드(외부에서 서버 액션으로 호출할 수 없다). 원본: mold.actions.ts


import { prisma } from "@/lib/db/prisma"
import { getTenantId, requireRole } from "@/lib/auth"
import { EquipmentStatus } from "@prisma/client"
import { revalidatePath } from "next/cache"
import { checkMoldReferencesForBulk, requireBulkDeletePermission } from "./reference-check.server"
import { requireLogin, requireResourcePermission } from "@/lib/auth/role-permissions"


export const REVALIDATE_PATH = "/app/mes/master/molds"

// 금형/치공구 대상 타입만 (MACHINE/VEHICLE 제외)
export const MOLD_TYPES = ["TOOL", "JIG", "FIXTURE"] as const
export type MoldEquipmentType = "TOOL" | "JIG" | "FIXTURE"

// ─── Types ────────────────────────────────────────────────────────────────────

export type MoldRow = {
  id: string
  code: string
  name: string
  equipmentType: MoldEquipmentType
  siteName: string
  workCenterName: string
  status: EquipmentStatus
  updatedAt: string
}

export type MoldSummary = {
  total: number
  active: number
  inactive: number
  maintenance: number
}

export type MoldsData = {
  summary: MoldSummary
  rows: MoldRow[]
}

export type MoldDeleteCandidate = {
  id: string
  code: string
  name: string
  canDelete: boolean
  reasons: string[]
}

export type BulkDeleteMoldsResult = {
  deleted: { id: string; code: string; name: string }[]
  blocked: { id: string; code: string; name: string; reasons: string[] }[]
  failed: { id: string; code: string; name: string; error: string }[]
}


// ─── 조회 ─────────────────────────────────────────────────────────────────────

export async function getMoldsData(): Promise<MoldsData> {
  const tenantId = await getTenantId()

  const equipments = await prisma.equipment.findMany({
    where: { tenantId, equipmentType: { in: [...MOLD_TYPES] } },
    include: {
      site: { select: { name: true } },
      workCenter: { select: { name: true } },
    },
    orderBy: [{ site: { name: "asc" } }, { code: "asc" }],
  })

  const rows: MoldRow[] = equipments.map((e) => ({
    id: e.id,
    code: e.code,
    name: e.name,
    equipmentType: e.equipmentType as MoldEquipmentType,
    siteName: e.site.name,
    workCenterName: e.workCenter.name,
    status: e.status,
    updatedAt: e.updatedAt.toISOString(),
  }))

  return {
    summary: {
      total: rows.length,
      active: rows.filter((r) => r.status === "ACTIVE").length,
      inactive: rows.filter((r) => r.status === "INACTIVE").length,
      maintenance: rows.filter((r) => r.status === "MAINTENANCE").length,
    },
    rows,
  }
}


// ─── Lookup helpers ───────────────────────────────────────────────────────────

export async function getSitesForMold() {
  const tenantId = await getTenantId()
  return prisma.site.findMany({
    where: { tenantId },
    select: { id: true, code: true, name: true },
    orderBy: { name: "asc" },
  })
}


export async function getWorkCentersForMold(siteId?: string) {
  const tenantId = await getTenantId()
  return prisma.workCenter.findMany({
    where: { site: { tenantId }, ...(siteId ? { siteId } : {}) },
    select: { id: true, code: true, name: true, siteId: true },
    orderBy: { code: "asc" },
  })
}
