// "use server" 파일 밖에 둔 서버 전용 코드(외부에서 서버 액션으로 호출할 수 없다). 원본: quality.actions.ts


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


export type DefectCodeRow = {
  id: string
  tenantId: string
  code: string
  name: string
  defectCategory: DefectCategory
}

export type InspectionSpecWithItems = {
  id: string
  tenantId: string
  itemId: string
  routingOperationId: string
  version: string
  status: InspectionSpecStatus
  createdAt: string
  updatedAt: string
  item: { id: string; code: string; name: string }
  routingOperation: { id: string; name: string; seq: number; routingId: string }
  inspectionItems: InspectionItemRow[]
}

export type InspectionItemRow = {
  id: string
  inspectionSpecId: string
  seq: number
  name: string
  inputType: InspectionInputType
  lowerLimit: number | null
  upperLimit: number | null
  unit: string | null
}

export type InspectionMeasurementRow = {
  id: string
  qualityInspectionId: string
  inspectionItemId: string
  sampleNo: number
  numericValue: number | null
  textValue: string | null
  booleanValue: boolean | null
  lowerLimitSnapshot: number | null
  upperLimitSnapshot: number | null
  itemNameSnapshot: string
  inputTypeSnapshot: InspectionInputType
  unitSnapshot: string | null
  judgement: InspectionJudgement | null
  measuredAt: string
}

export type QualityInspectionWithDetails = {
  id: string
  workOrderOperationId: string
  inspectionSpecId: string | null
  inspectorId: string
  lotId: string | null
  stage: InspectionStage
  result: InspectionResult | null
  inspectedQty: number
  inspectedAt: string
  lot: { id: string; lotNo: string; status: string; item: { code: string; name: string } } | null
  workOrderOperation: {
    id: string
    seq: number
    workOrderId: string
    routingOperationId: string
    workOrder: {
      id: string
      orderNo: string
      manufacturingNo: string | null
      item: { code: string; name: string }
    }
    routingOperation: { id: string; name: string; seq: number }
  }
  // 검사기준 없이 등록된 불량(A-01)은 null
  inspectionSpec: { id: string; version: string; item: { name: string } } | null
  inspector: { id: string; name: string }
  defectRecords: DefectRecordRow[]
  measurements: InspectionMeasurementRow[]
}

export type DefectRecordRow = {
  id: string
  qualityInspectionId: string
  defectCodeId: string
  qty: number
  severity: DefectSeverity
  disposition: DefectDisposition | null
  defectCode: { id: string; code: string; name: string; defectCategory: DefectCategory }
}

export type CreateDefectCodeInput = {
  code: string
  name: string
  defectCategory: DefectCategory
}

export type UpdateDefectCodeInput = {
  name?: string
  defectCategory?: DefectCategory
}

export type CreateInspectionSpecInput = {
  itemId: string
  routingOperationId: string
  version: string
  status: InspectionSpecStatus
}

export type UpdateInspectionSpecInput = {
  version?: string
  status?: InspectionSpecStatus
}

export type UpsertInspectionItemInput = {
  seq: number
  name: string
  inputType: InspectionInputType
  lowerLimit?: number | null
  upperLimit?: number | null
  unit?: string | null
}

export type CreateQualityInspectionInput = {
  workOrderOperationId: string
  inspectionSpecId: string
  inspectorId: string
  lotId?: string | null
  result: InspectionResult | null
  inspectedQty: number
  inspectedAt: string
  measurements: CreateMeasurementInput[]
  defectRecords: {
    defectCodeId: string
    qty: number
    severity: DefectSeverity
    disposition?: DefectDisposition | null
  }[]
}

export type InspectionSpecRecord = Awaited<ReturnType<typeof getInspectionSpecRecord>>
export type QualityInspectionRecord = Awaited<ReturnType<typeof getQualityInspectionRecords>>[number]

export function serializeInspectionSpec(spec: NonNullable<InspectionSpecRecord>): InspectionSpecWithItems {
  return {
    id: spec.id,
    tenantId: spec.tenantId,
    itemId: spec.itemId,
    routingOperationId: spec.routingOperationId,
    version: spec.version,
    status: spec.status,
    createdAt: spec.createdAt.toISOString(),
    updatedAt: spec.updatedAt.toISOString(),
    item: spec.item,
    routingOperation: spec.routingOperation,
    inspectionItems: spec.inspectionItems.map((item) => ({
      id: item.id,
      inspectionSpecId: item.inspectionSpecId,
      seq: item.seq,
      name: item.name,
      inputType: item.inputType,
      lowerLimit: item.lowerLimit == null ? null : Number(item.lowerLimit),
      upperLimit: item.upperLimit == null ? null : Number(item.upperLimit),
      unit: item.unit,
    })),
  }
}

export function serializeMeasurement(
  measurement: QualityInspectionRecord["measurements"][number]
): InspectionMeasurementRow {
  return {
    id: measurement.id,
    qualityInspectionId: measurement.qualityInspectionId,
    inspectionItemId: measurement.inspectionItemId,
    sampleNo: measurement.sampleNo,
    numericValue: measurement.numericValue == null ? null : Number(measurement.numericValue),
    textValue: measurement.textValue,
    booleanValue: measurement.booleanValue,
    lowerLimitSnapshot:
      measurement.lowerLimitSnapshot == null ? null : Number(measurement.lowerLimitSnapshot),
    upperLimitSnapshot:
      measurement.upperLimitSnapshot == null ? null : Number(measurement.upperLimitSnapshot),
    itemNameSnapshot: measurement.itemNameSnapshot,
    inputTypeSnapshot: measurement.inputTypeSnapshot,
    unitSnapshot: measurement.unitSnapshot,
    judgement: measurement.judgement,
    measuredAt: measurement.measuredAt.toISOString(),
  }
}

export function serializeQualityInspection(inspection: QualityInspectionRecord): QualityInspectionWithDetails {
  return {
    id: inspection.id,
    workOrderOperationId: inspection.workOrderOperationId,
    inspectionSpecId: inspection.inspectionSpecId,
    inspectorId: inspection.inspectorId,
    lotId: inspection.lotId,
    stage: inspection.stage,
    result: inspection.result,
    inspectedQty: Number(inspection.inspectedQty),
    inspectedAt: inspection.inspectedAt.toISOString(),
    lot: inspection.lot,
    workOrderOperation: {
      id: inspection.workOrderOperation.id,
      seq: inspection.workOrderOperation.seq,
      workOrderId: inspection.workOrderOperation.workOrderId,
      routingOperationId: inspection.workOrderOperation.routingOperationId,
      workOrder: {
        id: inspection.workOrderOperation.workOrder.id,
        orderNo: inspection.workOrderOperation.workOrder.orderNo,
        manufacturingNo: inspection.workOrderOperation.workOrder.manufacturingNo,
        item: inspection.workOrderOperation.workOrder.item,
      },
      routingOperation: inspection.workOrderOperation.routingOperation,
    },
    inspectionSpec: inspection.inspectionSpec
      ? {
          id: inspection.inspectionSpec.id,
          version: inspection.inspectionSpec.version,
          item: inspection.inspectionSpec.item,
        }
      : null,
    inspector: inspection.inspector,
    defectRecords: inspection.defectRecords.map((record) => ({
      id: record.id,
      qualityInspectionId: record.qualityInspectionId,
      defectCodeId: record.defectCodeId,
      qty: Number(record.qty),
      severity: record.severity,
      disposition: record.disposition,
      defectCode: record.defectCode,
    })),
    measurements: inspection.measurements
      .slice()
      .sort((a, b) => a.inspectionItemId.localeCompare(b.inspectionItemId) || a.sampleNo - b.sampleNo)
      .map(serializeMeasurement),
  }
}

export function revalidateQualityViews() {
  revalidatePath("/app/mes/inspection")
  revalidatePath("/app/mes/manufacturing-traceability")
  revalidatePath("/app/mes/final-inspection")
  revalidatePath("/app/mes/finished-goods-receipt")
}

export async function getInspectionSpecRecord(routingOperationId: string, tenantId: string) {
  return prisma.inspectionSpec.findFirst({
    where: {
      tenantId,
      routingOperationId,
      status: "ACTIVE",
    },
    include: {
      item: { select: { id: true, code: true, name: true } },
      routingOperation: { select: { id: true, name: true, seq: true, routingId: true } },
      inspectionItems: { orderBy: { seq: "asc" } },
    },
  })
}

export async function getQualityInspectionRecords(tenantId: string) {
  return prisma.qualityInspection.findMany({
    where: {
      workOrderOperation: {
        workOrder: { tenantId },
      },
    },
    include: {
      workOrderOperation: {
        include: {
          workOrder: {
            include: {
              item: { select: { code: true, name: true } },
            },
          },
          routingOperation: { select: { id: true, name: true, seq: true } },
        },
      },
      inspectionSpec: {
        include: {
          item: { select: { name: true } },
        },
      },
      inspector: { select: { id: true, name: true } },
      lot: {
        select: {
          id: true,
          lotNo: true,
          status: true,
          item: { select: { code: true, name: true } },
        },
      },
      defectRecords: {
        include: {
          defectCode: {
            select: { id: true, code: true, name: true, defectCategory: true },
          },
        },
      },
      measurements: true,
    },
    orderBy: { inspectedAt: "desc" },
  })
}

export type DefectCodeDeleteCandidate = {
  id: string
  code: string
  name: string
  canDelete: boolean
  reasons: string[]
}

export type BulkDeleteDefectCodesResult = {
  deleted: { id: string; code: string; name: string }[]
  blocked: { id: string; code: string; name: string; reasons: string[] }[]
  failed: { id: string; code: string; name: string; error: string }[]
}

/**
 * upsertInspectionItems는 항목 전체를 deleteMany + createMany로 교체한다(부분 수정 미지원).
 * 측정 이력(InspectionMeasurement)이 하나라도 있는 스펙은 이 교체 자체를 막는다 —
 * 그렇지 않으면 과거 측정값이 스냅샷을 갖고 있어도 판정 기준이 되는 항목 자체가
 * 사라져 표시/추적이 불가능해진다. 항목을 바꿔야 하면 새 버전을 생성해야 한다.
 */
export type InspectionTx = Parameters<Parameters<typeof prisma.$transaction>[0]>[0]

/**
 * 검사항목을 순번 기준으로 비교해 반영한다(트랜잭션 안에서 호출).
 * - 변경이 없으면 아무것도 건드리지 않는다(측정 이력이 있어도 저장 가능).
 * - 측정 이력이 있는 검사표준에서 항목을 바꾸면 막는다(새 버전을 만들어야 한다).
 * - 이력이 없으면 같은 순번의 행을 제자리에서 수정해 항목 ID(SPC 프로파일 연결)를 유지한다.
 * - SPC 프로파일이 연결된 항목은 삭제할 수 없다.
 */
export async function applyInspectionItems(tx: InspectionTx, inspectionSpecId: string, items: UpsertInspectionItemInput[]) {
  validateInspectionItems(items)
  const existing = await tx.inspectionItem.findMany({ where: { inspectionSpecId }, orderBy: { seq: "asc" } })
  const diff = diffInspectionItems(existing, items)
  if (!hasInspectionItemChanges(diff)) return

  const measuredCount = await tx.inspectionMeasurement.count({ where: { inspectionItem: { inspectionSpecId } } })
  if (measuredCount > 0) {
    throw new UserError("이 검사표준은 이미 측정 이력이 있어 검사항목을 수정할 수 없습니다. 새 버전을 생성해 주세요.", "SPEC_HAS_MEASUREMENTS")
  }
  if (diff.toDelete.length > 0) {
    const spc = await tx.spcProfile.count({ where: { inspectionItemId: { in: diff.toDelete.map((d) => d.id) } } })
    if (spc > 0) {
      throw new UserError("SPC 관리도가 연결된 검사항목은 삭제할 수 없습니다. 먼저 SPC 설정을 정리해 주세요.", "ITEM_HAS_SPC")
    }
    await tx.inspectionItem.deleteMany({ where: { id: { in: diff.toDelete.map((d) => d.id) } } })
  }
  for (const { existing: row, next } of diff.toUpdate) {
    await tx.inspectionItem.update({
      where: { id: row.id },
      data: {
        name: next.name.trim(),
        inputType: next.inputType,
        lowerLimit: next.lowerLimit ?? null,
        upperLimit: next.upperLimit ?? null,
        unit: (next.unit ?? "").trim() || null,
      },
    })
  }
  if (diff.toCreate.length > 0) {
    await tx.inspectionItem.createMany({
      data: diff.toCreate.map((item) => ({
        inspectionSpecId,
        seq: item.seq,
        name: item.name.trim(),
        inputType: item.inputType,
        lowerLimit: item.lowerLimit ?? null,
        upperLimit: item.upperLimit ?? null,
        unit: (item.unit ?? "").trim() || null,
      })),
    })
  }
}

export type WorkOrderOperationForInspection = {
  id: string
  workOrderId: string
  routingOperationId: string
  seq: number
  status: string
  workOrder: {
    id: string
    orderNo: string
    manufacturingNo: string | null
    item: { code: string; name: string }
  }
  routingOperation: { id: string; name: string; seq: number }
}


export async function getDefectCodes(tenantId: string): Promise<DefectCodeRow[]> {
  return prisma.defectCode.findMany({
    where: { tenantId },
    orderBy: [{ defectCategory: "asc" }, { code: "asc" }],
  })
}


export async function getInspectionSpecs(tenantId: string): Promise<InspectionSpecWithItems[]> {
  const specs = await prisma.inspectionSpec.findMany({
    where: { tenantId },
    include: {
      item: { select: { id: true, code: true, name: true } },
      routingOperation: { select: { id: true, name: true, seq: true, routingId: true } },
      inspectionItems: { orderBy: { seq: "asc" } },
    },
    orderBy: { createdAt: "desc" },
  })
  return specs.map(serializeInspectionSpec)
}


export async function getItemsForQuality() {
  return prisma.item.findMany({
    select: { id: true, code: true, name: true },
    where: { status: "ACTIVE" },
    orderBy: { code: "asc" },
  })
}


export async function getRoutingOperationsForQuality(tenantId: string) {
  return prisma.routingOperation.findMany({
    where: { routing: { tenantId } },
    select: {
      id: true,
      name: true,
      seq: true,
      routingId: true,
      routing: { select: { id: true, code: true, name: true, version: true } },
    },
    orderBy: [{ routing: { code: "asc" } }, { seq: "asc" }],
  })
}


export async function getWorkOrderOperationsForInspection(
  tenantId: string
): Promise<WorkOrderOperationForInspection[]> {
  const ops = await prisma.workOrderOperation.findMany({
    where: {
      workOrder: { tenantId },
      status: { in: ["IN_PROGRESS", "COMPLETED"] },
    },
    include: {
      workOrder: {
        include: {
          item: { select: { code: true, name: true } },
        },
      },
      routingOperation: { select: { id: true, name: true, seq: true } },
    },
    orderBy: { workOrder: { createdAt: "desc" } },
  })

  return ops.map((op) => ({
    id: op.id,
    workOrderId: op.workOrderId,
    routingOperationId: op.routingOperationId,
    seq: op.seq,
    status: op.status,
    workOrder: {
      id: op.workOrder.id,
      orderNo: op.workOrder.orderNo,
      manufacturingNo: op.workOrder.manufacturingNo,
      item: op.workOrder.item,
    },
    routingOperation: op.routingOperation,
  }))
}


export async function getProfilesForInspection(tenantId: string) {
  return prisma.profile.findMany({
    where: { tenantUsers: { some: { tenantId, isActive: true } } },
    select: { id: true, name: true, email: true },
    orderBy: { name: "asc" },
  })
}
