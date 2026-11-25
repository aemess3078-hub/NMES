"use server"


import { requireLogin } from "@/lib/auth/role-permissions"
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
import { DOWNTIME_REASON_GROUP_CODE, EQUIPMENT_MAINTENANCE_PATH, EQUIPMENT_REPAIR_PATH, EQUIPMENT_STATISTICS_PATH, DOWNTIME_REASON_PATH, secondsBetween, assertValidDowntimeEventType, assertValidRange, getDefaultSiteId, requireDowntimeReason, assertNoDowntimeOverlap, addMaintenanceCycle, normalizeDateInput, type ProblemTypeRow, type RepairRequestRow, type EquipmentDowntimeRow, type MaintenancePlanRow, type DailyCheckRow, type DailyCheckStatusRow, type DailyCheckStatusSummary, type DailyCheckStatusData } from "./equipment-management.internal"
export type { ProblemTypeRow, RepairRequestRow, EquipmentDowntimeRow, MaintenancePlanRow, DailyCheckRow, DailyCheckStatusRow, DailyCheckStatusSummary, DailyCheckStatusData } from "./equipment-management.internal"



export async function createProblemType(data: {
  code: string
  name: string
  category?: string
  description?: string
}) {
  await requireResourcePermission("EQUIPMENT_REPAIR", "CREATE")
  const actor = await getCurrentUser()
  if (!actor) throw new Error("UNAUTHORIZED")
  const tenantId = actor.tenantId
  await prisma.$transaction(async (tx) => {
    const created = await tx.equipmentProblemType.create({
      data: { tenantId, ...data },
    })
    await recordAuditLog(tx, {
      tenantId,
      actor,
      entityType: "EquipmentProblemType",
      entityId: created.id,
      action: "CREATE",
      afterData: data,
      menuName: "설비보전",
    })
  })
  revalidatePath("/app/mes/equipment-problems")
}


export async function updateProblemType(
  id: string,
  data: { name?: string; category?: string; description?: string; isActive?: boolean }
) {
  await requireResourcePermission("EQUIPMENT_REPAIR", "UPDATE")
  const actor = await getCurrentUser()
  if (!actor) throw new Error("UNAUTHORIZED")
  const tenantId = actor.tenantId
  await prisma.$transaction(async (tx) => {
    const before = await tx.equipmentProblemType.findUniqueOrThrow({ where: { id, tenantId } })
    await tx.equipmentProblemType.update({
      where: { id, tenantId },
      data,
    })
    await recordAuditLog(tx, {
      tenantId,
      actor,
      entityType: "EquipmentProblemType",
      entityId: id,
      action: "UPDATE",
      beforeData: before,
      afterData: data,
      menuName: "설비보전",
    })
  })
  revalidatePath("/app/mes/equipment-problems")
}


export async function deleteProblemType(id: string) {
  await requireResourcePermission("EQUIPMENT_REPAIR", "DELETE")
  const actor = await getCurrentUser()
  if (!actor) throw new Error("UNAUTHORIZED")
  const tenantId = actor.tenantId
  const repairCount = await prisma.equipmentRepairRequest.count({ where: { tenantId, problemTypeId: id } })
  if (repairCount > 0) {
    throw new Error(`수리요청 이력이 ${repairCount}건 있어 문제유형을 삭제할 수 없습니다. 비활성화로 관리해 주세요.`)
  }
  await prisma.$transaction(async (tx) => {
    const before = await tx.equipmentProblemType.findUniqueOrThrow({ where: { id, tenantId } })
    await tx.equipmentProblemType.delete({ where: { id, tenantId } })
    await recordAuditLog(tx, {
      tenantId,
      actor,
      entityType: "EquipmentProblemType",
      entityId: id,
      action: "DELETE",
      beforeData: before,
      menuName: "설비보전",
    })
  })
  revalidatePath("/app/mes/equipment-problems")
}


export async function createRepairRequest(data: {
  equipmentId: string
  problemTypeId?: string
  title: string
  description?: string
  priority?: RepairPriority
}) {
  await requireResourcePermission("EQUIPMENT_REPAIR", "CREATE")
  const actor = await getCurrentUser()
  if (!actor) throw new Error("UNAUTHORIZED")
  const tenantId = actor.tenantId
  const userId = await getCurrentUserId()

  const tenantUser = await prisma.tenantUser.findFirst({
    where: { tenantId, profileId: userId },
    include: { site: true },
  })
  const siteId = tenantUser?.siteId ?? (await prisma.site.findFirst({ where: { tenantId } }))?.id
  if (!siteId) throw new Error("사이트를 찾을 수 없습니다.")

  const count = await prisma.equipmentRepairRequest.count({ where: { tenantId } })
  const requestNo = `REP-${new Date().getFullYear()}-${String(count + 1).padStart(4, "0")}`

  await prisma.$transaction(async (tx) => {
    const created = await tx.equipmentRepairRequest.create({
      data: {
        tenantId,
        siteId,
        equipmentId: data.equipmentId,
        problemTypeId: data.problemTypeId ?? null,
        requestNo,
        title: data.title,
        description: data.description ?? null,
        priority: data.priority ?? "MEDIUM",
        requestedBy: userId,
      },
    })
    await recordAuditLog(tx, {
      tenantId,
      actor,
      entityType: "EquipmentRepairRequest",
      entityId: created.id,
      action: "CREATE",
      afterData: { requestNo, ...data },
      menuName: "설비보전",
    })
  })
  revalidatePath("/app/mes/equipment-repair")
}


export async function updateRepairStatus(
  id: string,
  status: RepairRequestStatus,
  extra?: { assignedTo?: string; note?: string }
) {
  await requireResourcePermission("EQUIPMENT_REPAIR", "UPDATE")
  const actor = await getCurrentUser()
  if (!actor) throw new Error("UNAUTHORIZED")
  const tenantId = actor.tenantId
  const now = new Date()
  await prisma.$transaction(async (tx) => {
    const before = await tx.equipmentRepairRequest.findUniqueOrThrow({ where: { id, tenantId } })
    await tx.equipmentRepairRequest.update({
      where: { id, tenantId },
      data: {
        status,
        ...(status === "IN_PROGRESS" && { startedAt: now }),
        ...(status === "COMPLETED" && { completedAt: now }),
        ...extra,
      },
    })
    await recordAuditLog(tx, {
      tenantId,
      actor,
      entityType: "EquipmentRepairRequest",
      entityId: id,
      action: "UPDATE",
      beforeData: { status: before.status, assignedTo: before.assignedTo },
      afterData: { status, ...extra },
      menuName: "설비보전",
    })
  })
  revalidatePath("/app/mes/equipment-repair")
}


export async function updateRepairRequest(
  id: string,
  data: {
    title?: string
    description?: string
    priority?: RepairPriority
    problemTypeId?: string
    assignedTo?: string
    note?: string
  }
) {
  await requireResourcePermission("EQUIPMENT_REPAIR", "UPDATE")
  const actor = await getCurrentUser()
  if (!actor) throw new Error("UNAUTHORIZED")
  const tenantId = actor.tenantId
  const current = await prisma.equipmentRepairRequest.findFirst({ where: { id, tenantId } })
  if (!current) throw new Error("수리요청을 찾을 수 없습니다.")
  if (current.status === "COMPLETED" || current.status === "CANCELLED") {
    throw new Error("완료 또는 취소된 수리요청은 수정할 수 없습니다.")
  }
  await prisma.$transaction(async (tx) => {
    await tx.equipmentRepairRequest.update({
      where: { id, tenantId },
      data,
    })
    await recordAuditLog(tx, {
      tenantId,
      actor,
      entityType: "EquipmentRepairRequest",
      entityId: id,
      action: "UPDATE",
      beforeData: current,
      afterData: data,
      menuName: "설비보전",
    })
  })
  revalidatePath("/app/mes/equipment-repair")
}


export async function deleteRepairRequest(id: string) {
  await requireResourcePermission("EQUIPMENT_REPAIR", "DELETE")
  const actor = await getCurrentUser()
  if (!actor) throw new Error("UNAUTHORIZED")
  const tenantId = actor.tenantId
  const current = await prisma.equipmentRepairRequest.findFirst({
    where: { id, tenantId },
  })
  if (!current) throw new Error("수리요청을 찾을 수 없습니다.")
  if (current.status !== "OPEN" || current.startedAt || current.completedAt) {
    throw new Error("처리 이력이 없는 OPEN 상태의 수리요청만 삭제할 수 있습니다. 진행/완료/취소 이력은 보존됩니다.")
  }
  await prisma.$transaction(async (tx) => {
    await assertNoAttachmentsForEntity(tx, tenantId, "EQUIPMENT_REPAIR_REQUEST", id)
    await tx.equipmentRepairRequest.delete({ where: { id, tenantId } })
    await recordAuditLog(tx, {
      tenantId,
      actor,
      entityType: "EquipmentRepairRequest",
      entityId: id,
      action: "DELETE",
      beforeData: current,
      menuName: "설비보전",
    })
  })
  revalidatePath("/app/mes/equipment-repair")
}


export async function createDailyCheck(data: {
  equipmentId: string
  checkDate: Date
  result: CheckResult
  note?: string
  items?: Record<string, string>
}) {
  await requireResourcePermission("EQUIPMENT_REPAIR", "CREATE")
  const tenantId = await getTenantId()
  const userId = await getCurrentUserId()

  const tenantUser = await prisma.tenantUser.findFirst({
    where: { tenantId, profileId: userId },
  })
  const siteId = tenantUser?.siteId ?? (await prisma.site.findFirst({ where: { tenantId } }))?.id
  if (!siteId) throw new Error("사이트를 찾을 수 없습니다.")

  await prisma.equipmentDailyCheck.upsert({
    where: {
      equipmentId_checkDate: {
        equipmentId: data.equipmentId,
        checkDate: data.checkDate,
      },
    },
    update: {
      result: data.result,
      note: data.note ?? null,
      items: data.items ?? undefined,
      checkedBy: userId,
    },
    create: {
      tenantId,
      siteId,
      equipmentId: data.equipmentId,
      checkDate: data.checkDate,
      checkedBy: userId,
      result: data.result,
      note: data.note ?? null,
      items: data.items ?? undefined,
    },
  })
  revalidatePath("/app/mes/equipment-check")
}


// ─── Stats ────────────────────────────────────────────────────────────────────

export async function getRepairStats() {
  await requireLogin()
  const tenantId = await getTenantId()
  try {
    const [open, inProgress, completed, critical] = await Promise.all([
      prisma.equipmentRepairRequest.count({ where: { tenantId, status: "OPEN" } }),
      prisma.equipmentRepairRequest.count({ where: { tenantId, status: "IN_PROGRESS" } }),
      prisma.equipmentRepairRequest.count({ where: { tenantId, status: "COMPLETED" } }),
      prisma.equipmentRepairRequest.count({ where: { tenantId, priority: "CRITICAL", status: { not: "COMPLETED" } } }),
    ])
    return { open, inProgress, completed, critical }
  } catch (error) {
    if (isMissingDbObjectError(error)) return { open: 0, inProgress: 0, completed: 0, critical: 0 }
    throw error
  }
}


export async function createEquipmentDowntime(data: {
  equipmentId: string
  reasonId: string
  eventType?: EquipmentEventType
  kind?: EquipmentDowntimeKind
  startedAt: Date
  endedAt?: Date | null
  repairRequestId?: string | null
  note?: string | null
}) {
  await requireResourcePermission("EQUIPMENT_REPAIR", "CREATE")
  const actor = await getCurrentUser()
  if (!actor) throw new Error("UNAUTHORIZED")
  const tenantId = actor.tenantId
  const userId = await getCurrentUserId()
  const eventType = data.eventType ?? "STOP"
  const kind = data.kind ?? (eventType === "MAINTENANCE" ? "PLANNED" : "UNPLANNED")
  const startedAt = new Date(data.startedAt)
  const endedAt = data.endedAt ? new Date(data.endedAt) : null
  assertValidDowntimeEventType(eventType)
  assertValidRange(startedAt, endedAt)

  const [equipment, reason] = await Promise.all([
    prisma.equipment.findFirst({ where: { id: data.equipmentId, tenantId }, select: { id: true, code: true, name: true } }),
    requireDowntimeReason(tenantId, data.reasonId),
  ])
  if (!equipment) throw new Error("설비를 찾을 수 없습니다.")

  let repairRequest: { id: string; requestNo: string } | null = null
  if (data.repairRequestId) {
    repairRequest = await prisma.equipmentRepairRequest.findFirst({
      where: { id: data.repairRequestId, tenantId, equipmentId: data.equipmentId },
      select: { id: true, requestNo: true },
    })
    if (!repairRequest) throw new Error("같은 설비의 수리요청을 찾을 수 없습니다.")
  }

  const siteId = await getDefaultSiteId(tenantId, userId)
  await assertNoDowntimeOverlap({ tenantId, equipmentId: data.equipmentId, startedAt, endedAt })

  await prisma.$transaction(async (tx) => {
    const event = await tx.equipmentEvent.create({
      data: {
        equipmentId: data.equipmentId,
        eventType,
        message: reason.name,
        startedAt,
        endedAt,
        duration: endedAt ? secondsBetween(startedAt, endedAt) : null,
      },
    })
    const created = await tx.equipmentDowntime.create({
      data: {
        tenantId,
        siteId,
        equipmentId: data.equipmentId,
        reasonId: data.reasonId,
        eventType,
        kind,
        startedAt,
        endedAt,
        note: data.note ?? null,
        equipmentEventId: event.id,
        repairRequestId: data.repairRequestId ?? null,
        createdById: userId,
      },
    })
    if (!endedAt) {
      await tx.equipment.update({
        where: { id: data.equipmentId },
        data: { status: eventType === "MAINTENANCE" ? "MAINTENANCE" : "INACTIVE" },
      })
    }
    await recordAuditLog(tx, {
      tenantId,
      actor,
      entityType: "EquipmentDowntime",
      entityId: created.id,
      action: "CREATE",
      afterData: { equipment, reason, repairRequest, eventType, kind, startedAt, endedAt, note: data.note ?? null },
      menuName: "설비 비가동",
    })
  })
  revalidatePath(EQUIPMENT_REPAIR_PATH)
  revalidatePath(EQUIPMENT_STATISTICS_PATH)
  revalidatePath(DOWNTIME_REASON_PATH)
}


export async function endEquipmentDowntime(id: string, endedAtInput?: Date | null) {
  await requireResourcePermission("EQUIPMENT_REPAIR", "UPDATE")
  const actor = await getCurrentUser()
  if (!actor) throw new Error("UNAUTHORIZED")
  const tenantId = actor.tenantId
  const endedAt = endedAtInput ? new Date(endedAtInput) : new Date()

  const current = await prisma.equipmentDowntime.findFirst({
    where: { id, tenantId },
    include: { equipment: { select: { id: true, code: true, name: true } }, reason: { select: { id: true, code: true, name: true } } },
  })
  if (!current) throw new Error("비가동 이력을 찾을 수 없습니다.")
  if (current.endedAt) throw new Error("이미 종료된 비가동 이력입니다.")
  assertValidRange(current.startedAt, endedAt)

  await prisma.$transaction(async (tx) => {
    const updated = await tx.equipmentDowntime.update({ where: { id }, data: { endedAt } })
    if (current.equipmentEventId) {
      await tx.equipmentEvent.update({
        where: { id: current.equipmentEventId },
        data: { endedAt, duration: secondsBetween(current.startedAt, endedAt) },
      })
    }
    const activeSibling = await tx.equipmentDowntime.count({
      where: { tenantId, equipmentId: current.equipmentId, id: { not: id }, endedAt: null },
    })
    if (activeSibling === 0) {
      await tx.equipment.update({ where: { id: current.equipmentId }, data: { status: "ACTIVE" } })
    }
    await recordAuditLog(tx, {
      tenantId,
      actor,
      entityType: "EquipmentDowntime",
      entityId: id,
      action: "UPDATE",
      beforeData: { endedAt: current.endedAt },
      afterData: { endedAt: updated.endedAt, durationSeconds: secondsBetween(current.startedAt, endedAt) },
      menuName: "설비 비가동",
    })
  })
  revalidatePath(EQUIPMENT_REPAIR_PATH)
  revalidatePath(EQUIPMENT_STATISTICS_PATH)
}


export async function createMaintenancePlan(data: {
  equipmentId: string
  title: string
  description?: string | null
  cycleValue: number
  cycleUnit: PreventiveMaintenanceCycleUnit
  startDate: Date | string
  nextDueAt?: Date | string | null
}) {
  await requireResourcePermission("EQUIPMENT_REPAIR", "CREATE")
  const actor = await getCurrentUser()
  if (!actor) throw new Error("UNAUTHORIZED")
  const tenantId = actor.tenantId
  const userId = await getCurrentUserId()
  if (!Number.isInteger(data.cycleValue) || data.cycleValue <= 0) throw new Error("점검 주기는 1 이상이어야 합니다.")
  const startDate = normalizeDateInput(data.startDate)
  const nextDueAt = data.nextDueAt ? normalizeDateInput(data.nextDueAt) : startDate
  const equipment = await prisma.equipment.findFirst({ where: { id: data.equipmentId, tenantId }, select: { id: true, code: true, name: true } })
  if (!equipment) throw new Error("설비를 찾을 수 없습니다.")
  const siteId = await getDefaultSiteId(tenantId, userId)

  await prisma.$transaction(async (tx) => {
    const created = await tx.equipmentMaintenancePlan.create({
      data: { tenantId, siteId, equipmentId: data.equipmentId, title: data.title, description: data.description ?? null, cycleValue: data.cycleValue, cycleUnit: data.cycleUnit, startDate, nextDueAt, createdById: userId },
    })
    await recordAuditLog(tx, { tenantId, actor, entityType: "EquipmentMaintenancePlan", entityId: created.id, action: "CREATE", afterData: { ...data, startDate, nextDueAt, equipment }, menuName: "예방점검" })
  })
  revalidatePath(EQUIPMENT_MAINTENANCE_PATH)
}


export async function updateMaintenancePlan(
  id: string,
  data: Partial<{ title: string; description: string | null; cycleValue: number; cycleUnit: PreventiveMaintenanceCycleUnit; nextDueAt: Date | string; isActive: boolean }>,
) {
  await requireResourcePermission("EQUIPMENT_REPAIR", "UPDATE")
  const actor = await getCurrentUser()
  if (!actor) throw new Error("UNAUTHORIZED")
  const tenantId = actor.tenantId
  if (data.cycleValue !== undefined && (!Number.isInteger(data.cycleValue) || data.cycleValue <= 0)) throw new Error("점검 주기는 1 이상이어야 합니다.")
  const before = await prisma.equipmentMaintenancePlan.findFirst({ where: { id, tenantId } })
  if (!before) throw new Error("예방점검 계획을 찾을 수 없습니다.")
  const updateData = { ...data, ...(data.nextDueAt ? { nextDueAt: normalizeDateInput(data.nextDueAt) } : {}) }
  await prisma.$transaction(async (tx) => {
    await tx.equipmentMaintenancePlan.update({ where: { id }, data: updateData })
    await recordAuditLog(tx, { tenantId, actor, entityType: "EquipmentMaintenancePlan", entityId: id, action: "UPDATE", beforeData: before, afterData: updateData, menuName: "예방점검" })
  })
  revalidatePath(EQUIPMENT_MAINTENANCE_PATH)
}


export async function deleteMaintenancePlan(id: string) {
  await requireResourcePermission("EQUIPMENT_REPAIR", "DELETE")
  const actor = await getCurrentUser()
  if (!actor) throw new Error("UNAUTHORIZED")
  const tenantId = actor.tenantId
  const before = await prisma.equipmentMaintenancePlan.findFirst({ where: { id, tenantId }, include: { _count: { select: { histories: true } } } })
  if (!before) throw new Error("예방점검 계획을 찾을 수 없습니다.")
  if (before._count.histories > 0) throw new Error("실시 이력이 있는 예방점검 계획은 삭제할 수 없습니다. 비활성화로 관리해 주세요.")
  await prisma.$transaction(async (tx) => {
    await tx.equipmentMaintenancePlan.delete({ where: { id } })
    await recordAuditLog(tx, { tenantId, actor, entityType: "EquipmentMaintenancePlan", entityId: id, action: "DELETE", beforeData: before, menuName: "예방점검" })
  })
  revalidatePath(EQUIPMENT_MAINTENANCE_PATH)
}


export async function completeMaintenancePlan(id: string, data?: { completedAt?: Date | string; result?: CheckResult; note?: string | null }) {
  await requireResourcePermission("EQUIPMENT_REPAIR", "UPDATE")
  const actor = await getCurrentUser()
  if (!actor) throw new Error("UNAUTHORIZED")
  const tenantId = actor.tenantId
  const userId = await getCurrentUserId()
  const completedAt = data?.completedAt ? normalizeDateInput(data.completedAt) : new Date()
  const plan = await prisma.equipmentMaintenancePlan.findFirst({ where: { id, tenantId }, include: { equipment: { select: { id: true, code: true, name: true } } } })
  if (!plan) throw new Error("예방점검 계획을 찾을 수 없습니다.")
  if (!plan.isActive) throw new Error("비활성 예방점검 계획은 완료 처리할 수 없습니다.")
  if (completedAt < plan.nextDueAt) throw new Error("예정일 이전에는 해당 회차를 완료 처리할 수 없습니다.")

  const scheduledAt = plan.nextDueAt
  const nextDueAt = addMaintenanceCycle(completedAt, plan.cycleValue, plan.cycleUnit)
  await prisma.$transaction(async (tx) => {
    const alreadyCompleted = await tx.equipmentMaintenanceHistory.findUnique({ where: { planId_scheduledAt: { planId: id, scheduledAt } }, select: { id: true } })
    if (alreadyCompleted) throw new Error("이미 완료된 예방점검 회차입니다.")
    const history = await tx.equipmentMaintenanceHistory.create({
      data: { tenantId, siteId: plan.siteId, equipmentId: plan.equipmentId, planId: id, scheduledAt, completedAt, result: data?.result ?? "PASS", note: data?.note ?? null, performedBy: userId },
    })
    await tx.equipmentMaintenancePlan.update({ where: { id }, data: { lastCompletedAt: completedAt, nextDueAt } })
    await recordAuditLog(tx, { tenantId, actor, entityType: "EquipmentMaintenanceHistory", entityId: history.id, action: "CREATE", afterData: { planId: id, equipment: plan.equipment, scheduledAt, completedAt, nextDueAt, result: data?.result ?? "PASS" }, menuName: "예방점검" })
    await recordAuditLog(tx, { tenantId, actor, entityType: "EquipmentMaintenancePlan", entityId: id, action: "UPDATE", beforeData: { nextDueAt: plan.nextDueAt, lastCompletedAt: plan.lastCompletedAt }, afterData: { nextDueAt, lastCompletedAt: completedAt }, menuName: "예방점검" })
  })
  revalidatePath(EQUIPMENT_MAINTENANCE_PATH)
}
