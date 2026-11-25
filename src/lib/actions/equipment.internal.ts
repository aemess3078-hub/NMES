// "use server" 파일 밖에 둔 서버 전용 코드(외부에서 서버 액션으로 호출할 수 없다). 원본: equipment.actions.ts


import { prisma } from "@/lib/db/prisma"
import { getTenantId, requireRole } from "@/lib/auth"
import { EquipmentType, EquipmentStatus } from "@prisma/client"
import { revalidatePath } from "next/cache"
import { requireLogin, requireResourcePermission } from "@/lib/auth/role-permissions"


// ─── Types ────────────────────────────────────────────────────────────────────

export type EquipmentWithDetails = {
  id: string
  tenantId: string
  siteId: string
  workCenterId: string
  code: string
  name: string
  equipmentType: EquipmentType
  status: EquipmentStatus
  createdAt: Date
  updatedAt: Date
  site: { id: string; code: string; name: string }
  workCenter: { id: string; code: string; name: string }
  _count: { connections: number }
}

// ─── 등록 ─────────────────────────────────────────────────────────────────────

export type CreateEquipmentInput = {
  siteId: string
  workCenterId: string
  code: string
  name: string
  equipmentType: EquipmentType
  status?: EquipmentStatus
}

// ─── 수정 ─────────────────────────────────────────────────────────────────────

export type UpdateEquipmentInput = {
  workCenterId?: string
  name?: string
  equipmentType?: EquipmentType
  status?: EquipmentStatus
}


// ─── 조회 ─────────────────────────────────────────────────────────────────────

export async function getEquipmentsWithDetails(): Promise<EquipmentWithDetails[]> {
  const tenantId = await getTenantId()
  return prisma.equipment.findMany({
    where: { tenantId },
    include: {
      site: { select: { id: true, code: true, name: true } },
      workCenter: { select: { id: true, code: true, name: true } },
      _count: { select: { connections: true } },
    },
    orderBy: [{ site: { name: "asc" } }, { code: "asc" }],
  }) as any
}


// ─── Lookup helpers ───────────────────────────────────────────────────────────

export async function getSitesForEquipment() {
  const tenantId = await getTenantId()
  return prisma.site.findMany({
    where: { tenantId },
    select: { id: true, code: true, name: true },
    orderBy: { name: "asc" },
  })
}
