// "use server" 파일 밖에 둔 서버 전용 코드(외부에서 서버 액션으로 호출할 수 없다). 원본: inspection-stages.actions.ts


import { prisma } from "@/lib/db/prisma"
import { getTenantId, getCurrentUserId } from "@/lib/auth"
import { isMissingDbObjectError } from "@/lib/db/prisma-error"
import { InspectionStage, InspectionResult } from "@prisma/client"
import { revalidatePath } from "next/cache"
import { assertInspectionHistoryMutable, validateInspectionMutationContext } from "./quality-inspection-integrity.helpers"
import { requireResourcePermission, requireResourceReadAccess } from "@/lib/auth/role-permissions"


export type InspectionStageRow = {
  id: string
  workOrderOperationId: string
  inspectionSpecId: string | null
  inspectorId: string
  lotId: string | null
  stage: InspectionStage
  result: InspectionResult | null
  inspectedQty: number
  inspectedAt: Date
  lot: { id: string; lotNo: string; status: string } | null
  workOrderOperation: {
    id: string
    workOrder: {
      id: string
      orderNo: string
      item: { id: string; code: string; name: string }
    }
    routingOperation: { id: string; name: string; seq: number }
    plannedQty: number
    completedQty: number
  }
  inspector: { id: string; name: string }
}


export async function getWorkOrdersForInspection() {
  const tenantId = await getTenantId()
  const ops = await prisma.workOrderOperation.findMany({
    where: {
      workOrder: { tenantId, status: { in: ["RELEASED", "IN_PROGRESS", "COMPLETED"] } },
    },
    include: {
      workOrder: {
        include: { item: { select: { id: true, code: true, name: true } } },
      },
      routingOperation: { select: { id: true, name: true, seq: true } },
    },
    orderBy: { workOrder: { orderNo: "asc" } },
  })

  // Attach inspection spec for each routingOperation
  const specMap = new Map<string, { id: string }>()
  const routingOpIds = Array.from(new Set(ops.map((o) => o.routingOperationId)))
  if (routingOpIds.length > 0) {
    const specs = await prisma.inspectionSpec.findMany({
      where: { tenantId, routingOperationId: { in: routingOpIds }, status: "ACTIVE" },
      select: { id: true, itemId: true, routingOperationId: true },
      orderBy: [{ updatedAt: "desc" }, { createdAt: "desc" }, { id: "desc" }],
    })
    specs.forEach((s) => {
      const key = `${s.itemId}:${s.routingOperationId}`
      if (!specMap.has(key)) specMap.set(key, { id: s.id })
    })
  }

  return ops.map((op) => ({
    ...op,
    plannedQty:       Number(op.plannedQty),
    completedQty:     Number(op.completedQty),
    // workOrder.plannedQty (Decimal) 누출 방지 — 필요 필드만 명시 재구성
    workOrder: {
      id:      op.workOrder.id,
      orderNo: op.workOrder.orderNo,
      item:    op.workOrder.item,
    },
    inspectionSpecs: specMap.has(`${op.workOrder.item.id}:${op.routingOperationId}`)
      ? [specMap.get(`${op.workOrder.item.id}:${op.routingOperationId}`)!]
      : [],
  }))
}


export async function getInspectionStageSummary() {
  const tenantId = await getTenantId()
  const today = new Date()
  today.setHours(0, 0, 0, 0)

  const counts = await Promise.all([
    prisma.qualityInspection.count({
      where: { workOrderOperation: { workOrder: { tenantId } }, stage: "FIRST", inspectedAt: { gte: today } },
    }),
    prisma.qualityInspection.count({
      where: { workOrderOperation: { workOrder: { tenantId } }, stage: "MID", inspectedAt: { gte: today } },
    }),
    prisma.qualityInspection.count({
      where: { workOrderOperation: { workOrder: { tenantId } }, stage: "FINAL", inspectedAt: { gte: today } },
    }),
    prisma.qualityInspection.count({
      where: { workOrderOperation: { workOrder: { tenantId } }, result: "PASS", inspectedAt: { gte: today } },
    }),
    prisma.qualityInspection.count({
      where: { workOrderOperation: { workOrder: { tenantId } }, result: "FAIL", inspectedAt: { gte: today } },
    }),
  ]).catch((error) => {
    if (isMissingDbObjectError(error)) return [0, 0, 0, 0, 0]
    throw error
  })

  const [first, mid, final, passCount, failCount] = counts
  return { first, mid, final, passCount, failCount }
}
