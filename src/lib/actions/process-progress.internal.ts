// "use server" 파일 밖에 둔 서버 전용 코드(외부에서 서버 액션으로 호출할 수 없다). 원본: process-progress.actions.ts


import { prisma } from "@/lib/db/prisma"
import { OperationStatus, WipMovementType, WipUnitStatus } from "@prisma/client"
import { revalidatePath } from "next/cache"
import { requireRole, getTenantId } from "@/lib/auth"
import { completeReworkInTx } from "@/lib/actions/rework-return.helpers"
import { startOperation } from "@/lib/actions/pop.actions"
import { assertDirectOperationStatusRequestAllowed } from "@/lib/operation-status-integrity"
import { requireLogin, requireResourcePermission } from "@/lib/auth/role-permissions"


// ─── Types ────────────────────────────────────────────────────────────────────

export type OperationProgressRow = {
  id: string
  seq: number
  status: OperationStatus
  plannedQty: number
  completedQty: number
  workOrder: {
    id: string
    orderNo: string
    status: string
    dueDate: Date | null
    item: { id: string; code: string; name: string }
  }
  routingOperation: {
    id: string
    name: string
    seq: number
    workCenter: { id: string; name: string } | null
  }
  equipment: { id: string; code: string; name: string } | null
  productionResults: {
    id: string
    goodQty: number
    defectQty: number
    reworkQty: number
    startedAt: Date | null
    endedAt: Date | null
  }[]
  totalGoodQty: number
  totalDefectQty: number
  totalReworkQty: number
}

export type ReworkRow = {
  id: string // rework WipUnit.id
  manufacturingNo: string | null
  workOrderOperationId: string
  reworkQty: number
  defectQty: number
  startedAt: Date | null
  canComplete: boolean
  blockedReason: string | null
  /** 합격 수량이 복귀하는 공정(재작업 발생 공정의 다음 공정). 최종공정 재작업이면 null(완료 재공에 복귀). */
  returnToOperation: { name: string; seq: number } | null
  parentWipUnit: {
    id: string
    qty: number
    status: WipUnitStatus
  } | null
  workOrder: {
    id: string
    orderNo: string
    item: { id: string; code: string; name: string }
  }
  routingOperation: {
    name: string
    seq: number
    workCenter: { name: string } | null
  }
}

// ─── 최종공정 재작업 WIP 일괄 종결 ───────────────────────────────────────────────

export type CompleteReworkInput = {
  reworkWipUnitId: string
  mergedQty: number
  scrapQty: number
}


// ─── 재작업 대기 목록 조회 ───────────────────────────────────────────────────────

export async function getReworkPendingList(
  tenantId: string
): Promise<ReworkRow[]> {
  const reworkWipUnits = await prisma.wipUnit.findMany({
    where: {
      tenantId,
      status: WipUnitStatus.REWORK,
      parentWipUnitId: { not: null },
      sourceProductionResultId: { not: null },
    },
    include: {
      sourceProductionResult: {
        select: {
          defectQty: true,
          startedAt: true,
        },
      },
      parentWipUnit: {
        select: {
          id: true,
          qty: true,
          status: true,
          workOrderOperationId: true,
        },
      },
      workOrderOperation: {
        include: {
          workOrder: {
            select: {
              id: true,
              orderNo: true,
              item: { select: { id: true, code: true, name: true } },
              operations: {
                select: { id: true, seq: true, routingOperation: { select: { name: true } } },
                orderBy: { seq: "asc" },
              },
            },
          },
          routingOperation: {
            include: {
              workCenter: { select: { name: true } },
            },
          },
        },
      },
    },
    orderBy: { createdAt: "desc" },
  })

  return reworkWipUnits.map((wipUnit) => {
    const allOps = wipUnit.workOrderOperation.workOrder.operations
    const lastOperation = allOps[allOps.length - 1] ?? null
    const isFinalOperation = lastOperation?.id === wipUnit.workOrderOperationId
    const hasCompletedParent =
      wipUnit.parentWipUnit?.status === WipUnitStatus.COMPLETED &&
      wipUnit.parentWipUnit.workOrderOperationId === wipUnit.workOrderOperationId
    const reworkOpSeq = wipUnit.workOrderOperation.seq
    const nextOp = isFinalOperation ? null : allOps.find((op) => op.seq > reworkOpSeq) ?? null
    // 최종공정 재작업은 완료 root 에 복귀. 중간공정 재작업은 다음 공정부터 정상 흐름에 복귀(복귀 가능 여부는 종결 시 서버가 검증한다).
    const blockedReason = isFinalOperation
      ? hasCompletedParent
        ? null
        : "최종공정 완료 root WipUnit을 확인할 수 없습니다."
      : nextOp
        ? null
        : "복귀할 후속 공정을 찾을 수 없습니다."

    return {
      id: wipUnit.id,
      manufacturingNo: wipUnit.manufacturingNo,
      workOrderOperationId: wipUnit.workOrderOperationId,
      reworkQty: Number(wipUnit.qty),
      defectQty: Number(wipUnit.sourceProductionResult?.defectQty ?? 0),
      startedAt: wipUnit.sourceProductionResult?.startedAt ?? wipUnit.createdAt,
      canComplete: blockedReason == null,
      blockedReason,
      returnToOperation: nextOp ? { name: nextOp.routingOperation.name, seq: nextOp.seq } : null,
      parentWipUnit: wipUnit.parentWipUnit
        ? {
            id: wipUnit.parentWipUnit.id,
            qty: Number(wipUnit.parentWipUnit.qty),
            status: wipUnit.parentWipUnit.status,
          }
        : null,
      workOrder: {
        id: wipUnit.workOrderOperation.workOrder.id,
        orderNo: wipUnit.workOrderOperation.workOrder.orderNo,
        item: wipUnit.workOrderOperation.workOrder.item,
      },
      routingOperation: {
        name: wipUnit.workOrderOperation.routingOperation.name,
        seq: wipUnit.workOrderOperation.routingOperation.seq,
        workCenter: wipUnit.workOrderOperation.routingOperation.workCenter,
      },
    }
  })
}
