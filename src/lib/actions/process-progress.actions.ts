"use server"


import { getErrorMessage } from "@/lib/utils"
import { prisma } from "@/lib/db/prisma"
import { OperationStatus, WipMovementType, WipUnitStatus } from "@prisma/client"
import { revalidatePath } from "next/cache"
import { requireRole, getTenantId } from "@/lib/auth"
import { completeReworkInTx } from "@/lib/actions/rework-return.helpers"
import { startOperation } from "@/lib/actions/pop.actions"
import { assertDirectOperationStatusRequestAllowed } from "@/lib/operation-status-integrity"
import { requireLogin, requireResourcePermission } from "@/lib/auth/role-permissions"
import { type OperationProgressRow, type ReworkRow, type CompleteReworkInput } from "./process-progress.internal"
export type { OperationProgressRow, ReworkRow, CompleteReworkInput } from "./process-progress.internal"



// ─── 공정진행 조회 ──────────────────────────────────────────────────────────────

export async function getOperationProgressList(
  tenantId: string
): Promise<OperationProgressRow[]> {
  await requireLogin()
  const operations = await prisma.workOrderOperation.findMany({
    where: {
      workOrder: {
        tenantId,
        status: { in: ["RELEASED", "IN_PROGRESS", "COMPLETED"] },
      },
    },
    include: {
      workOrder: {
        include: {
          item: { select: { id: true, code: true, name: true } },
        },
      },
      routingOperation: {
        include: {
          workCenter: { select: { id: true, name: true } },
        },
      },
      equipment: { select: { id: true, code: true, name: true } },
      productionResults: {
        orderBy: { startedAt: "asc" },
      },
    },
    orderBy: [
      { workOrder: { dueDate: "asc" } },
      { workOrder: { orderNo: "asc" } },
      { seq: "asc" },
    ],
  })

  return operations.map((op) => {
    const totalGoodQty = op.productionResults.reduce(
      (s, r) => s + Number(r.goodQty),
      0
    )
    const totalDefectQty = op.productionResults.reduce(
      (s, r) => s + Number(r.defectQty),
      0
    )
    const totalReworkQty = op.productionResults.reduce(
      (s, r) => s + Number(r.reworkQty),
      0
    )
    return {
      id: op.id,
      seq: op.seq,
      status: op.status,
      plannedQty: Number(op.plannedQty),
      completedQty: Number(op.completedQty),
      workOrder: {
        id: op.workOrder.id,
        orderNo: op.workOrder.orderNo,
        status: op.workOrder.status,
        dueDate: op.workOrder.dueDate,
        item: op.workOrder.item,
      },
      routingOperation: {
        id: op.routingOperation.id,
        name: op.routingOperation.name,
        seq: op.routingOperation.seq,
        workCenter: op.routingOperation.workCenter,
      },
      equipment: op.equipment,
      productionResults: op.productionResults.map((r) => ({
        id: r.id,
        goodQty: Number(r.goodQty),
        defectQty: Number(r.defectQty),
        reworkQty: Number(r.reworkQty),
        startedAt: r.startedAt,
        endedAt: r.endedAt,
      })),
      totalGoodQty,
      totalDefectQty,
      totalReworkQty,
    }
  })
}


// ─── 공정 상태 변경 ─────────────────────────────────────────────────────────────

export async function updateOperationStatusAction(
  operationId: string,
  status: OperationStatus
): Promise<{ ok: boolean; error?: string }> {
  await requireResourcePermission("WORK_RESULT", "UPDATE")
  try {
    await requireRole("OPERATOR")
    const tenantId = await getTenantId()

    const op = await prisma.workOrderOperation.findFirst({
      where: { id: operationId, workOrder: { tenantId } },
      select: {
        status: true,
      },
    })
    if (!op) return { ok: false, error: "공정을 찾을 수 없습니다." }

    assertDirectOperationStatusRequestAllowed(op.status, status)
    const result = await startOperation(operationId)
    if (!result.success) return { ok: false, error: result.error }

    revalidatePath("/app/mes/process-progress")
    return { ok: true }
  } catch (e) {
    return { ok: false, error: getErrorMessage(e) }
  }
}


// ─── 공정부적합 처리 (재작업수량 설정) ────────────────────────────────────────────

export async function dispositionDefects(
  productionResultId: string,
  reworkQty: number
): Promise<{ ok: boolean; error?: string }> {
  await requireResourcePermission("DEFECT_MANAGEMENT", "CREATE")
  try {
    await prisma.$transaction(async (tx) => {
      const productionResult = await tx.productionResult.findUnique({
        where: { id: productionResultId },
        select: { defectQty: true, reworkQty: true },
      })
      if (!productionResult) {
        throw new Error("생산실적을 찾을 수 없습니다.")
      }

      const defectQty = Number(productionResult.defectQty)
      if (!Number.isFinite(reworkQty) || reworkQty < 0 || reworkQty > defectQty) {
        throw new Error(`재작업 수량은 0 ~ ${defectQty} 범위여야 합니다.`)
      }

      if (reworkQty === Number(productionResult.reworkQty)) return

      const scrappedChildWipUnit = await tx.wipUnit.findFirst({
        where: {
          sourceProductionResultId: productionResultId,
          parentWipUnitId: { not: null },
          status: WipUnitStatus.SCRAPPED,
        },
        select: { id: true },
      })
      if (scrappedChildWipUnit) {
        throw new Error(
          "이미 SCRAPPED WipUnit으로 분리된 불량 실적은 재작업으로 재분류할 수 없습니다."
        )
      }

      await tx.productionResult.update({
        where: { id: productionResultId },
        data: { reworkQty },
      })
    })
    revalidatePath("/app/mes/process-progress")
    revalidatePath("/app/mes/rework")
    return { ok: true }
  } catch (e) {
    return { ok: false, error: getErrorMessage(e) }
  }
}


export async function completeRework(
  input: CompleteReworkInput
): Promise<{ ok: boolean; error?: string }> {
  await requireResourcePermission("WORK_RESULT", "UPDATE")
  try {
    await prisma.$transaction((tx) => completeReworkInTx(tx, input))
    revalidatePath("/app/mes/process-progress")
    revalidatePath("/app/mes/rework")
    revalidatePath("/app/mes/finished-goods-receipt")
    revalidatePath("/app/mes/manufacturing-traceability")
    return { ok: true }
  } catch (e) {
    return { ok: false, error: getErrorMessage(e) }
  }
}
