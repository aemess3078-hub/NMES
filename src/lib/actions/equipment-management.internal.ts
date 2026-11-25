// "use server" 파일 밖에 둔 서버 전용 코드(외부에서 서버 액션으로 호출할 수 없다). 원본: equipment-management.actions.ts


import { prisma } from "@/lib/db/prisma"
import { getTenantId, getCurrentUser, getCurrentUserId } from "@/lib/auth"
import { isMissingDbObjectError } from "@/lib/db/prisma-error"
import {
  RepairRequestStatus,
  RepairPriority,
  CheckResult,
  EquipmentEventType,
  EquipmentDowntimeKind,
  PreventiveMaintenanceCycleUnit,
} from "@prisma/client"
import { revalidatePath } from "next/cache"
import { requireResourcePermission } from "@/lib/auth/role-permissions"
import { recordAuditLog } from "@/lib/audit-log"
import { assertNoAttachmentsForEntity } from "./attachment.internal"


// ─── Types ────────────────────────────────────────────────────────────────────

export type ProblemTypeRow = {
  id: string
  tenantId: string
  code: string
  name: string
  category: string | null
  description: string | null
  isActive: boolean
  createdAt: Date
  _count: { repairRequests: number }
}

export type RepairRequestRow = {
  id: string
  tenantId: string
  siteId: string
  equipmentId: string
  problemTypeId: string | null
  requestNo: string
  title: string
  description: string | null
  priority: RepairPriority
  status: RepairRequestStatus
  requestedBy: string
  assignedTo: string | null
  startedAt: Date | null
  completedAt: Date | null
  note: string | null
  createdAt: Date
  updatedAt: Date
  equipment: { id: string; code: string; name: string }
  problemType: { id: string; name: string } | null
  requester: { id: string; name: string }
  assignee: { id: string; name: string } | null
  site: { id: string; name: string }
}
export type EquipmentDowntimeRow = {
  id: string
  tenantId: string
  siteId: string
  equipmentId: string
  reasonId: string
  eventType: EquipmentEventType
  kind: EquipmentDowntimeKind
  startedAt: Date
  endedAt: Date | null
  note: string | null
  equipmentEventId: string | null
  repairRequestId: string | null
  createdAt: Date
  equipment: { id: string; code: string; name: string }
  reason: { id: string; code: string; name: string }
  repairRequest: { id: string; requestNo: string; title: string } | null
}

export type MaintenancePlanRow = {
  id: string
  tenantId: string
  siteId: string
  equipmentId: string
  title: string
  description: string | null
  cycleValue: number
  cycleUnit: PreventiveMaintenanceCycleUnit
  startDate: Date
  nextDueAt: Date
  lastCompletedAt: Date | null
  isActive: boolean
  createdAt: Date
  equipment: { id: string; code: string; name: string }
  histories: Array<{
    id: string
    scheduledAt: Date
    completedAt: Date
    result: CheckResult
    note: string | null
    performer: { id: string; name: string }
  }>
}

export type DailyCheckRow = {
  id: string
  tenantId: string
  siteId: string
  equipmentId: string
  checkDate: Date
  checkedBy: string
  result: CheckResult
  note: string | null
  items: any
  createdAt: Date
  equipment: { id: string; code: string; name: string }
  checker: { id: string; name: string }
  site: { id: string; name: string }
}

// ─── Daily Check Status (read-only, serializable) ────────────────────────────

export type DailyCheckStatusRow = {
  id: string
  checkDate: string         // YYYY-MM-DD
  equipmentCode: string
  equipmentName: string
  siteName: string
  checkerName: string
  result: CheckResult
  note: string | null
}

export type DailyCheckStatusSummary = {
  total: number
  passCount: number
  failCount: number
  naCount: number
}

export type DailyCheckStatusData = {
  summary: DailyCheckStatusSummary
  rows: DailyCheckStatusRow[]
}

// ─── Downtime records ─────────────────────────────────────────────────────────

export const DOWNTIME_REASON_GROUP_CODE = "DOWNTIME_REASON"
export const EQUIPMENT_MAINTENANCE_PATH = "/app/mes/equipment-check"
export const EQUIPMENT_REPAIR_PATH = "/app/mes/equipment-repair"
export const EQUIPMENT_STATISTICS_PATH = "/app/mes/equipment-statistics"
export const DOWNTIME_REASON_PATH = "/app/mes/master/downtime-reasons"

export function secondsBetween(startedAt: Date, endedAt: Date): number {
  return Math.max(0, Math.round((endedAt.getTime() - startedAt.getTime()) / 1000))
}

export function assertValidDowntimeEventType(eventType: EquipmentEventType) {
  if (eventType !== "STOP" && eventType !== "MAINTENANCE") {
    throw new Error("비가동 이력은 STOP 또는 MAINTENANCE 이벤트만 연결할 수 있습니다.")
  }
}

export function assertValidRange(startedAt: Date, endedAt?: Date | null) {
  if (Number.isNaN(startedAt.getTime())) throw new Error("시작일시가 올바르지 않습니다.")
  if (endedAt && Number.isNaN(endedAt.getTime())) throw new Error("종료일시가 올바르지 않습니다.")
  if (endedAt && endedAt <= startedAt) throw new Error("종료일시는 시작일시보다 늦어야 합니다.")
}

export async function getDefaultSiteId(tenantId: string, userId: string): Promise<string> {
  const tenantUser = await prisma.tenantUser.findFirst({ where: { tenantId, profileId: userId } })
  const siteId = tenantUser?.siteId ?? (await prisma.site.findFirst({ where: { tenantId }, orderBy: { createdAt: "asc" } }))?.id
  if (!siteId) throw new Error("사이트를 찾을 수 없습니다.")
  return siteId
}

export async function requireDowntimeReason(tenantId: string, reasonId: string) {
  const reason = await prisma.commonCode.findFirst({
    where: {
      id: reasonId,
      isActive: true,
      group: { tenantId, groupCode: DOWNTIME_REASON_GROUP_CODE, isActive: true },
    },
    select: { id: true, code: true, name: true },
  })
  if (!reason) throw new Error("사용 가능한 비가동 사유를 찾을 수 없습니다.")
  return reason
}

export async function assertNoDowntimeOverlap(input: {
  tenantId: string
  equipmentId: string
  startedAt: Date
  endedAt: Date | null
  excludeId?: string
}) {
  const overlap = await prisma.equipmentDowntime.findFirst({
    where: {
      tenantId: input.tenantId,
      equipmentId: input.equipmentId,
      ...(input.excludeId ? { id: { not: input.excludeId } } : {}),
      AND: [
        { startedAt: { lt: input.endedAt ?? new Date("9999-12-31T23:59:59.999Z") } },
        { OR: [{ endedAt: null }, { endedAt: { gt: input.startedAt } }] },
      ],
    },
    select: { id: true },
  })
  if (overlap) throw new Error("같은 설비에 겹치는 비가동 이력이 이미 있습니다.")
}

// ─── Preventive maintenance ──────────────────────────────────────────────────

export function addMaintenanceCycle(base: Date, cycleValue: number, cycleUnit: PreventiveMaintenanceCycleUnit): Date {
  const next = new Date(base)
  if (cycleUnit === "DAY") next.setDate(next.getDate() + cycleValue)
  else if (cycleUnit === "WEEK") next.setDate(next.getDate() + cycleValue * 7)
  else next.setMonth(next.getMonth() + cycleValue)
  return next
}

export function normalizeDateInput(value: Date | string): Date {
  const date = value instanceof Date ? value : new Date(value)
  if (Number.isNaN(date.getTime())) throw new Error("일시 값이 올바르지 않습니다.")
  return date
}

// ─── Problem Types ─────────────────────────────────────────────────────────────

export async function getProblemTypes(): Promise<ProblemTypeRow[]> {
  const tenantId = await getTenantId()
  try {
    return (await prisma.equipmentProblemType.findMany({
      where: { tenantId },
      include: { _count: { select: { repairRequests: true } } },
      orderBy: { code: "asc" },
    })) as any
  } catch (error) {
    if (isMissingDbObjectError(error)) return []
    throw error
  }
}


// ─── Repair Requests ───────────────────────────────────────────────────────────

export async function getRepairRequests(filters?: {
  equipmentId?: string
  status?: RepairRequestStatus
  priority?: RepairPriority
}): Promise<RepairRequestRow[]> {
  const tenantId = await getTenantId()
  try {
    return (await prisma.equipmentRepairRequest.findMany({
      where: { tenantId, ...filters },
      include: {
        equipment: { select: { id: true, code: true, name: true } },
        problemType: { select: { id: true, name: true } },
        requester: { select: { id: true, name: true } },
        assignee: { select: { id: true, name: true } },
        site: { select: { id: true, name: true } },
      },
      orderBy: { createdAt: "desc" },
    })) as any
  } catch (error) {
    if (isMissingDbObjectError(error)) return []
    throw error
  }
}


// ─── Daily Checks ──────────────────────────────────────────────────────────────

export async function getDailyChecks(filters?: {
  equipmentId?: string
  from?: Date
  to?: Date
}): Promise<DailyCheckRow[]> {
  const tenantId = await getTenantId()
  try {
    return (await prisma.equipmentDailyCheck.findMany({
      where: {
        tenantId,
        ...(filters?.equipmentId && { equipmentId: filters.equipmentId }),
        ...(filters?.from && { checkDate: { gte: filters.from } }),
        ...(filters?.to && { checkDate: { lte: filters.to } }),
      },
      include: {
        equipment: { select: { id: true, code: true, name: true } },
        checker: { select: { id: true, name: true } },
        site: { select: { id: true, name: true } },
      },
      orderBy: { checkDate: "desc" },
    })) as any
  } catch (error) {
    if (isMissingDbObjectError(error)) return []
    throw error
  }
}


// ─── Equipment list helper ────────────────────────────────────────────────────

export async function getEquipmentsForLMS() {
  const tenantId = await getTenantId()
  return prisma.equipment.findMany({
    where: { tenantId },
    include: { workCenter: { select: { name: true } } },
    orderBy: { code: "asc" },
  })
}


export async function getProfilesForLMS() {
  const tenantId = await getTenantId()
  const users = await prisma.tenantUser.findMany({
    where: { tenantId, isActive: true },
    include: { profile: true },
  })
  return users.map((u) => ({ id: u.profileId, name: u.profile.name }))
}


export async function getDailyCheckStatusData(filter: {
  from: string  // YYYY-MM-DD
  to: string
  equipmentId?: string
  result?: CheckResult
}): Promise<DailyCheckStatusData> {
  const tenantId = await getTenantId()
  const from = new Date(filter.from)
  const to = new Date(filter.to)

  let checks: any[]
  try {
    checks = await prisma.equipmentDailyCheck.findMany({
      where: {
        tenantId,
        checkDate: { gte: from, lte: to },
        ...(filter.equipmentId ? { equipmentId: filter.equipmentId } : {}),
        ...(filter.result ? { result: filter.result } : {}),
      },
      select: {
        id: true,
        checkDate: true,
        result: true,
        note: true,
        equipment: { select: { code: true, name: true } },
        site: { select: { name: true } },
        checker: { select: { name: true } },
      },
      orderBy: { checkDate: "desc" },
    })
  } catch (error) {
    if (!isMissingDbObjectError(error)) throw error
    checks = []
  }

  const rows: DailyCheckStatusRow[] = checks.map((c) => {
    const d = c.checkDate
    const checkDate = `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, "0")}-${String(d.getUTCDate()).padStart(2, "0")}`
    return {
      id: c.id,
      checkDate,
      equipmentCode: c.equipment.code,
      equipmentName: c.equipment.name,
      siteName: c.site.name,
      checkerName: c.checker.name,
      result: c.result,
      note: c.note,
    }
  })

  return {
    summary: {
      total: rows.length,
      passCount: rows.filter((r) => r.result === "PASS").length,
      failCount: rows.filter((r) => r.result === "FAIL").length,
      naCount: rows.filter((r) => r.result === "NA").length,
    },
    rows,
  }
}


export async function getEquipmentDowntimeRecords(filters?: {
  equipmentId?: string
  from?: Date
  to?: Date
}): Promise<EquipmentDowntimeRow[]> {
  const tenantId = await getTenantId()
  try {
    return (await prisma.equipmentDowntime.findMany({
      where: {
        tenantId,
        ...(filters?.equipmentId ? { equipmentId: filters.equipmentId } : {}),
        ...(filters?.from || filters?.to
          ? { startedAt: { ...(filters?.from ? { gte: filters.from } : {}), ...(filters?.to ? { lte: filters.to } : {}) } }
          : {}),
      },
      include: {
        equipment: { select: { id: true, code: true, name: true } },
        reason: { select: { id: true, code: true, name: true } },
        repairRequest: { select: { id: true, requestNo: true, title: true } },
      },
      orderBy: { startedAt: "desc" },
    })) as any
  } catch (error) {
    if (isMissingDbObjectError(error)) return []
    throw error
  }
}


export async function getMaintenancePlans(): Promise<MaintenancePlanRow[]> {
  const tenantId = await getTenantId()
  try {
    return (await prisma.equipmentMaintenancePlan.findMany({
      where: { tenantId },
      include: {
        equipment: { select: { id: true, code: true, name: true } },
        histories: {
          orderBy: { completedAt: "desc" },
          take: 5,
          select: { id: true, scheduledAt: true, completedAt: true, result: true, note: true, performer: { select: { id: true, name: true } } },
        },
      },
      orderBy: [{ isActive: "desc" }, { nextDueAt: "asc" }],
    })) as any
  } catch (error) {
    if (isMissingDbObjectError(error)) return []
    throw error
  }
}
