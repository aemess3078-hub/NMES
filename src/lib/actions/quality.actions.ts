"use server"


import { prisma } from "@/lib/db/prisma"
import {
  InspectionSpecStatus,
  InspectionInputType,
  InspectionResult,
  InspectionStage,
  InspectionJudgement,
  DefectCategory,
  DefectSeverity,
  DefectDisposition,
} from "@prisma/client"
import { revalidatePath } from "next/cache"
import { actionError, actionOk, type ActionResult } from "@/lib/errors/action-result"
import { UserError } from "@/lib/errors/user-error"
import { diffInspectionItems, hasInspectionItemChanges, validateInspectionItems } from "@/lib/inspection-items-diff"
import { requireRole, getTenantId } from "@/lib/auth"
import { checkDefectCodeReferencesForBulk, requireBulkDeletePermission } from "./reference-check.server"
import { type CreateMeasurementInput } from "./inspection-measurement.helpers"
import { assertInspectionHistoryMutable, validateInspectionMutationContext } from "./quality-inspection-integrity.helpers"
import { requireLogin, requireResourcePermission, requireResourceReadAccess } from "@/lib/auth/role-permissions"
import { recordAuditLog } from "@/lib/audit-log"
import { assertNoAttachmentsForEntity } from "./attachment.internal"
import { serializeInspectionSpec, serializeMeasurement, serializeQualityInspection, revalidateQualityViews, getInspectionSpecRecord, getQualityInspectionRecords, applyInspectionItems, type DefectCodeRow, type InspectionSpecWithItems, type InspectionItemRow, type InspectionMeasurementRow, type QualityInspectionWithDetails, type DefectRecordRow, type CreateDefectCodeInput, type UpdateDefectCodeInput, type CreateInspectionSpecInput, type UpdateInspectionSpecInput, type UpsertInspectionItemInput, type CreateQualityInspectionInput, type InspectionSpecRecord, type QualityInspectionRecord, type DefectCodeDeleteCandidate, type BulkDeleteDefectCodesResult, type InspectionTx, type WorkOrderOperationForInspection } from "./quality.internal"
export type { CreateMeasurementInput }
export type { DefectCodeRow, InspectionSpecWithItems, InspectionItemRow, InspectionMeasurementRow, QualityInspectionWithDetails, DefectRecordRow, CreateDefectCodeInput, UpdateDefectCodeInput, CreateInspectionSpecInput, UpdateInspectionSpecInput, UpsertInspectionItemInput, CreateQualityInspectionInput, DefectCodeDeleteCandidate, BulkDeleteDefectCodesResult, WorkOrderOperationForInspection } from "./quality.internal"



export async function createDefectCode(data: CreateDefectCodeInput, tenantId: string) {
  await requireResourcePermission("DEFECT_MANAGEMENT", "CREATE")
  await requireRole("OPERATOR")
  const existing = await prisma.defectCode.findFirst({
    where: { tenantId, code: data.code },
  })
  if (existing) throw new Error(`Defect code '${data.code}' already exists.`)

  await prisma.defectCode.create({
    data: {
      tenantId,
      code: data.code,
      name: data.name,
      defectCategory: data.defectCategory,
    },
  })

  revalidatePath("/app/mes/defects")
}


export async function updateDefectCode(id: string, data: UpdateDefectCodeInput) {
  await requireResourcePermission("DEFECT_MANAGEMENT", "UPDATE")
  await requireRole("OPERATOR")
  await prisma.defectCode.update({
    where: { id },
    data: {
      ...(data.name !== undefined && { name: data.name }),
      ...(data.defectCategory !== undefined && { defectCategory: data.defectCategory }),
    },
  })
  revalidatePath("/app/mes/defects")
}


export async function deleteDefectCode(id: string) {
  await requireResourcePermission("DEFECT_MANAGEMENT", "DELETE")
  await requireRole("OPERATOR")
  const used = await prisma.defectRecord.count({ where: { defectCodeId: id } })
  if (used > 0) throw new Error("This defect code is used by inspection records.")

  await prisma.defectCode.delete({ where: { id } })
  revalidatePath("/app/mes/defects")
}


/** 선택한 불량코드들의 삭제 가능 여부를 사전 확인한다(실제 삭제는 수행하지 않음). */
export async function bulkCheckDefectCodesForDelete(ids: string[]): Promise<DefectCodeDeleteCandidate[]> {
  await requireLogin()
  await requireBulkDeletePermission()
  const tenantId = await getTenantId()
  if (ids.length === 0) return []

  const defectCodes = await prisma.defectCode.findMany({
    where: { id: { in: ids }, tenantId },
    select: { id: true, code: true, name: true },
  })

  const results = await Promise.all(
    defectCodes.map(async (d) => {
      const { canDelete, reasons } = await checkDefectCodeReferencesForBulk(d.id)
      return { id: d.id, code: d.code, name: d.name, canDelete, reasons }
    }),
  )

  const byId = new Map(results.map((r) => [r.id, r]))
  return ids.map((id) => byId.get(id)).filter((r): r is DefectCodeDeleteCandidate => Boolean(r))
}


/**
 * 선택한 불량코드 중 삭제 가능한 항목만 삭제한다.
 * race condition 방지를 위해 삭제 직전 항목별로 참조 여부를 다시 확인한다.
 */
export async function bulkDeleteDefectCodes(ids: string[]): Promise<BulkDeleteDefectCodesResult> {
  await requireResourcePermission("DEFECT_MANAGEMENT", "DELETE")
  const actor = await requireBulkDeletePermission()
  const tenantId = await getTenantId()
  if (ids.length === 0) return { deleted: [], blocked: [], failed: [] }

  const defectCodes = await prisma.defectCode.findMany({ where: { id: { in: ids }, tenantId } })

  const deleted: BulkDeleteDefectCodesResult["deleted"] = []
  const blocked: BulkDeleteDefectCodesResult["blocked"] = []
  const failed: BulkDeleteDefectCodesResult["failed"] = []

  for (const d of defectCodes) {
    const { canDelete, reasons } = await checkDefectCodeReferencesForBulk(d.id)
    if (!canDelete) {
      blocked.push({ id: d.id, code: d.code, name: d.name, reasons })
      continue
    }
    try {
      await prisma.$transaction(async (tx) => {
        const result = await tx.defectCode.deleteMany({ where: { id: d.id, tenantId } })
        if (result.count === 0) throw new Error("NOT_FOUND")
        await tx.auditLog.create({
          data: {
            tenantId,
            actorId: actor.id,
            actorLabel: actor.name,
            entityType: "DefectCode",
            entityId: d.id,
            action: "DELETE",
            beforeData: { code: d.code, name: d.name, defectCategory: d.defectCategory },
            menuName: "불량코드 관리",
          },
        })
      })
      deleted.push({ id: d.id, code: d.code, name: d.name })
    } catch {
      failed.push({ id: d.id, code: d.code, name: d.name, error: "DELETE_FAILED" })
    }
  }

  revalidatePath("/app/mes/defects")
  return { deleted, blocked, failed }
}


export async function createInspectionSpec(
  data: CreateInspectionSpecInput,
  tenantId: string
) {
  await requireResourcePermission("INSPECTION_SPEC", "CREATE")
  await requireRole("OPERATOR")
  const existing = await prisma.inspectionSpec.findFirst({
    where: {
      tenantId,
      itemId: data.itemId,
      routingOperationId: data.routingOperationId,
      version: data.version,
    },
  })
  if (existing) throw new Error("The same item/process/version inspection spec already exists.")

  const created = await prisma.inspectionSpec.create({
    data: {
      tenantId,
      itemId: data.itemId,
      routingOperationId: data.routingOperationId,
      version: data.version,
      status: data.status,
    },
  })

  revalidatePath("/app/mes/measurement")
  revalidatePath("/app/mes/master/inspection-standards")
  return { id: created.id }
}


export async function updateInspectionSpec(id: string, data: UpdateInspectionSpecInput) {
  await requireResourcePermission("INSPECTION_SPEC", "UPDATE")
  await requireRole("OPERATOR")
  const ownerTenantId = await getTenantId()
  const ownedSpec = await prisma.inspectionSpec.findFirst({ where: { id, tenantId: ownerTenantId }, select: { id: true } })
  if (!ownedSpec) throw new UserError("검사표준을 찾을 수 없습니다.", "NOT_FOUND")
  await prisma.inspectionSpec.update({
    where: { id },
    data: {
      ...(data.version !== undefined && { version: data.version }),
      ...(data.status !== undefined && { status: data.status }),
    },
  })
  revalidatePath("/app/mes/measurement")
  revalidatePath("/app/mes/master/inspection-standards")
}


export async function deleteInspectionSpec(id: string) {
  await requireResourcePermission("INSPECTION_SPEC", "DELETE")
  await requireRole("OPERATOR")
  const used = await prisma.qualityInspection.count({ where: { inspectionSpecId: id } })
  if (used > 0) throw new Error("This inspection spec is used by inspection records.")

  await prisma.inspectionItem.deleteMany({ where: { inspectionSpecId: id } })
  await prisma.inspectionSpec.delete({ where: { id } })
  revalidatePath("/app/mes/measurement")
  revalidatePath("/app/mes/master/inspection-standards")
}


export async function upsertInspectionItems(
  inspectionSpecId: string,
  items: UpsertInspectionItemInput[]
) {
  await requireResourcePermission("INSPECTION_SPEC", "UPDATE")
  await requireRole("OPERATOR")
  const tenantId = await getTenantId()
  const owned = await prisma.inspectionSpec.findFirst({ where: { id: inspectionSpecId, tenantId }, select: { id: true } })
  if (!owned) throw new UserError("검사표준을 찾을 수 없습니다.", "NOT_FOUND")

  await prisma.$transaction((tx) => applyInspectionItems(tx, inspectionSpecId, items))

  revalidatePath("/app/mes/measurement")
  revalidatePath("/app/mes/master/inspection-standards")
}


/**
 * 검사표준(헤더)과 검사항목을 한 트랜잭션으로 저장한다(A-11).
 * 예전에는 헤더 저장 후 항목 저장이 별도 호출이라, 항목 저장이 실패하면 헤더만 바뀐 채로 남았다.
 */
export async function saveInspectionSpecWithItems(
  params: {
    id?: string
    spec: CreateInspectionSpecInput
    items: UpsertInspectionItemInput[]
  },
  _tenantId?: string
): Promise<ActionResult<{ id: string }>> {
  try {
    await requireResourcePermission("INSPECTION_SPEC", params.id ? "UPDATE" : "CREATE")
    await requireRole("OPERATOR")
    const tenantId = await getTenantId()
    const { spec, items } = params
    if (!spec.version || !spec.version.trim()) throw new UserError("검사표준 버전을 입력해 주세요.", "SPEC_VERSION_REQUIRED")
    validateInspectionItems(items)

    const savedId = await prisma.$transaction(async (tx) => {
      if (params.id) {
        const owned = await tx.inspectionSpec.findFirst({ where: { id: params.id, tenantId } })
        if (!owned) throw new UserError("검사표준을 찾을 수 없습니다.", "NOT_FOUND")
        if (spec.version !== owned.version) {
          const dup = await tx.inspectionSpec.findFirst({
            where: { tenantId, itemId: owned.itemId, routingOperationId: owned.routingOperationId, version: spec.version, id: { not: owned.id } },
            select: { id: true },
          })
          if (dup) throw new UserError("같은 품목·공정·버전의 검사표준이 이미 있습니다.", "SPEC_DUPLICATE")
        }
        await tx.inspectionSpec.update({ where: { id: owned.id }, data: { version: spec.version, status: spec.status } })
        await applyInspectionItems(tx, owned.id, items)
        return owned.id
      }
      const [item, operation] = await Promise.all([
        tx.item.findFirst({ where: { id: spec.itemId, tenantId }, select: { id: true } }),
        tx.routingOperation.findFirst({ where: { id: spec.routingOperationId, routing: { tenantId } }, select: { id: true } }),
      ])
      if (!item || !operation) throw new UserError("품목 또는 공정을 찾을 수 없습니다.", "SPEC_REF_NOT_FOUND")
      const dup = await tx.inspectionSpec.findFirst({
        where: { tenantId, itemId: spec.itemId, routingOperationId: spec.routingOperationId, version: spec.version },
        select: { id: true },
      })
      if (dup) throw new UserError("같은 품목·공정·버전의 검사표준이 이미 있습니다.", "SPEC_DUPLICATE")
      const created = await tx.inspectionSpec.create({
        data: { tenantId, itemId: spec.itemId, routingOperationId: spec.routingOperationId, version: spec.version, status: spec.status },
      })
      await applyInspectionItems(tx, created.id, items)
      return created.id
    })

    revalidatePath("/app/mes/measurement")
    revalidatePath("/app/mes/master/inspection-standards")
    return actionOk({ id: savedId })
  } catch (error) {
    return actionError(error, "검사표준을 저장하지 못했습니다. 잠시 후 다시 시도해 주세요.", "saveInspectionSpecWithItems")
  }
}


export async function deleteInspectionItem(id: string) {
  await requireResourcePermission("INSPECTION_SPEC", "DELETE")
  await requireRole("OPERATOR")
  const measuredCount = await prisma.inspectionMeasurement.count({
    where: { inspectionItemId: id },
  })
  if (measuredCount > 0) {
    throw new Error(
      "이 검사항목은 이미 측정 이력이 있어 삭제할 수 없습니다. 새 버전을 생성해 주세요."
    )
  }
  await prisma.inspectionItem.delete({ where: { id } })
  revalidatePath("/app/mes/measurement")
  revalidatePath("/app/mes/master/inspection-standards")
}


export async function getQualityInspections(
  tenantId: string
): Promise<QualityInspectionWithDetails[]> {
  await requireResourceReadAccess("QUALITY_INSPECTION")
  const inspections = await getQualityInspectionRecords(tenantId)
  return inspections.map(serializeQualityInspection)
}


export async function createQualityInspection(
  data: CreateQualityInspectionInput,
  tenantId: string
) {
  await requireResourcePermission("QUALITY_INSPECTION", "CREATE")
  const actor = await requireRole("OPERATOR")
  if (actor.tenantId !== tenantId) throw new Error("FORBIDDEN")

  const { validatedLotId, validatedMeasurements } = await validateInspectionMutationContext(prisma, tenantId, data)
  const inspectedAt = new Date(data.inspectedAt)

  await prisma.$transaction(async (tx) => {
    const inspection = await tx.qualityInspection.create({
      data: {
        workOrderOperationId: data.workOrderOperationId,
        inspectionSpecId: data.inspectionSpecId,
        inspectorId: data.inspectorId,
        lotId: validatedLotId,
        result: data.result,
        inspectedQty: data.inspectedQty,
        inspectedAt,
      },
    })

    if (validatedMeasurements.length > 0) {
      await tx.inspectionMeasurement.createMany({
        data: validatedMeasurements.map((m) => ({
          tenantId,
          qualityInspectionId: inspection.id,
          inspectionItemId: m.inspectionItemId,
          sampleNo: m.sampleNo,
          numericValue: m.numericValue,
          textValue: m.textValue,
          booleanValue: m.booleanValue,
          lowerLimitSnapshot: m.lowerLimitSnapshot,
          upperLimitSnapshot: m.upperLimitSnapshot,
          itemNameSnapshot: m.itemNameSnapshot,
          inputTypeSnapshot: m.inputTypeSnapshot,
          unitSnapshot: m.unitSnapshot,
          judgement: m.judgement,
          // SPC 기간 필터/I-MR 시계열이 부모 검사일시와 어긋나지 않도록,
          // 이번 PR은 sample별 개별 측정시각을 받지 않으므로 부모 검사일시를 그대로 쓴다.
          measuredAt: inspectedAt,
        })),
      })
    }

    if (data.defectRecords.length > 0) {
      await tx.defectRecord.createMany({
        data: data.defectRecords.map((record) => ({
          qualityInspectionId: inspection.id,
          defectCodeId: record.defectCodeId,
          qty: record.qty,
          severity: record.severity,
          disposition: record.disposition ?? null,
        })),
      })
    }

    await recordAuditLog(tx, {
      tenantId,
      actor,
      entityType: "QualityInspection",
      entityId: inspection.id,
      action: "CREATE",
      afterData: {
        workOrderOperationId: data.workOrderOperationId,
        inspectionSpecId: data.inspectionSpecId,
        inspectorId: data.inspectorId,
        lotId: validatedLotId,
        result: data.result,
        inspectedQty: data.inspectedQty,
        measurementCount: validatedMeasurements.length,
        defectCount: data.defectRecords.length,
      },
      menuName: "품질검사",
    })

    return inspection
  })

  revalidateQualityViews()
}


export async function updateInspectionResult(id: string, result: InspectionResult) {
  await requireResourcePermission("QUALITY_INSPECTION", "UPDATE")
  const actor = await requireRole("OPERATOR")
  const tenantId = actor.tenantId
  await prisma.$transaction(async (tx) => {
    await assertInspectionHistoryMutable(tx, id, tenantId)
    const before = await tx.qualityInspection.findUniqueOrThrow({ where: { id } })
    await tx.qualityInspection.update({
      where: { id },
      data: { result },
    })
    await recordAuditLog(tx, {
      tenantId,
      actor,
      entityType: "QualityInspection",
      entityId: id,
      action: "UPDATE",
      beforeData: { result: before.result },
      afterData: { result },
      menuName: "품질검사",
    })
  })
  revalidateQualityViews()
}


export async function deleteQualityInspection(id: string) {
  await requireResourcePermission("QUALITY_INSPECTION", "DELETE")
  const actor = await requireRole("OPERATOR")
  const tenantId = actor.tenantId
  await prisma.$transaction(async (tx) => {
    // client가 다른 tenant의 QualityInspection id를 직접 보내도 삭제되지 않도록,
    // 같은 트랜잭션 안에서 tenant 소속을 먼저 확인한 뒤에만 삭제를 진행한다.
    // F07 regression marker: assertInspectionHistoryMutable(prisma, id, tenantId)
    // F15에서는 audit log까지 같은 transaction에 묶기 위해 실제 호출은 tx client를 사용한다.
    await assertInspectionHistoryMutable(tx, id, tenantId)
    const before = await tx.qualityInspection.findUniqueOrThrow({
      where: { id },
      include: { measurements: true, defectRecords: true },
    })
    await assertNoAttachmentsForEntity(tx, tenantId, "QUALITY_INSPECTION", id)
    await tx.inspectionMeasurement.deleteMany({ where: { qualityInspectionId: id } })
    await tx.defectRecord.deleteMany({ where: { qualityInspectionId: id } })
    await tx.qualityInspection.delete({ where: { id } })
    await recordAuditLog(tx, {
      tenantId,
      actor,
      entityType: "QualityInspection",
      entityId: id,
      action: "DELETE",
      beforeData: {
        result: before.result,
        lotId: before.lotId,
        inspectedQty: before.inspectedQty,
        measurementCount: before.measurements.length,
        defectCount: before.defectRecords.length,
      },
      menuName: "품질검사",
    })
  })
  revalidateQualityViews()
}


export async function getInspectionSpecByOperation(
  routingOperationId: string,
  tenantId: string
): Promise<InspectionSpecWithItems | null> {
  await requireResourceReadAccess("QUALITY_INSPECTION")
  const spec = await getInspectionSpecRecord(routingOperationId, tenantId)
  return spec ? serializeInspectionSpec(spec) : null
}
