// "use server" 파일 밖에 둔 서버 전용 코드(외부에서 서버 액션으로 호출할 수 없다). 원본: wip-hold.actions.ts


import { prisma } from "@/lib/db/prisma"
import { WipUnitStatus, WipHoldStatus, WipMovementType } from "@prisma/client"
import { revalidatePath } from "next/cache"
import { requireRole, getTenantId } from "@/lib/auth"
import { getErrorMessage } from "@/lib/utils"
import { requireLogin, requireResourcePermission } from "@/lib/auth/role-permissions"


// ─── 청운커팅 사업계획서 "재작업/보류관리" — 보류(ON_HOLD) 조회/등록/수정/해제/취소 ──────
//
// REWORK(불량 재작업, process-progress.actions.ts)와는 완전히 별개 흐름이다.
// dispositionDefects/completeRework의 책임(재작업 종결)은 이 파일에서 절대 건드리지 않는다.
//
// 보류 대상: WipUnitStatus.WAITING / IN_PROCESS 인 work order 연결 WipUnit만 허용한다.
// COMPLETED/SCRAPPED/REWORK/ON_HOLD 상태는 보류 후보에서 제외한다(§5 참고).

export const HOLDABLE_STATUSES: WipUnitStatus[] = [WipUnitStatus.WAITING, WipUnitStatus.IN_PROCESS]
export const MENU_NAME = "재작업/보류관리"
export const REASON_MAX_LENGTH = 500

export function revalidateHoldPaths() {
  revalidatePath("/app/mes/rework")
  revalidatePath("/app/mes/production/wip-inventory")
  revalidatePath("/app/mes/production-progress")
  revalidatePath("/app/mes/traceability")
}

// ─── Types ────────────────────────────────────────────────────────────────────

export type HoldableWipRow = {
  id: string
  status: WipUnitStatus
  qty: number
  manufacturingNo: string | null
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

export type WipHoldRow = {
  id: string
  status: WipHoldStatus
  previousStatus: WipUnitStatus
  reason: string
  note: string | null
  heldAt: Date
  heldByName: string | null
  releasedAt: Date | null
  releasedByName: string | null
  releaseNote: string | null
  cancelledAt: Date | null
  cancelledByName: string | null
  cancelNote: string | null
  wipUnit: {
    id: string
    qty: number
    status: WipUnitStatus
    manufacturingNo: string | null
    workOrder: {
      id: string
      orderNo: string
      item: { id: string; code: string; name: string }
    } | null
    routingOperation: {
      name: string
      seq: number
      workCenter: { name: string } | null
    }
  }
}

// ─── 조회: 보류 목록/이력 (기본 ACTIVE만, 필터로 해제/취소 포함 조회 가능) ─────────────

export type HoldStatusFilter = "ACTIVE" | "RELEASED" | "CANCELLED" | "ALL"

// ─── 보류 등록 ──────────────────────────────────────────────────────────────────

export type CreateHoldInput = {
  wipUnitId: string
  reason: string
  note?: string | null
}

// ─── 보류 수정 (사유/메모, ACTIVE 건만) ───────────────────────────────────────────

export type UpdateHoldInput = {
  holdId: string
  reason: string
  note?: string | null
}

// ─── 보류 해제 (WIP을 previousStatus로 복원) ──────────────────────────────────────

export type ReleaseHoldInput = {
  holdId: string
  releaseNote?: string | null
}

// ─── 보류 취소 (등록 자체를 취소 — 사업계획서 "삭제"에 대응, hard delete는 하지 않는다) ──

export type CancelHoldInput = {
  holdId: string
  cancelNote?: string | null
}


// ─── 조회: 보류 가능한 WIP 목록 (보류 등록 다이얼로그의 대상 선택용) ───────────────────
//
// 보류 Tab은 필터를 바꿀 때마다 클라이언트 컴포넌트에서 이 조회 액션을 다시 호출한다.
// 클라이언트가 넘긴 tenantId를 신뢰하지 않기 위해(§13) 파라미터로 받지 않고 세션에서 직접 구한다.

export async function getHoldableWipUnits(): Promise<HoldableWipRow[]> {
  const tenantId = await getTenantId()
  const units = await prisma.wipUnit.findMany({
    where: {
      tenantId,
      status: { in: HOLDABLE_STATUSES },
      workOrderId: { not: null },
    },
    include: {
      workOrder: {
        select: { id: true, orderNo: true, item: { select: { id: true, code: true, name: true } } },
      },
      workOrderOperation: {
        include: { routingOperation: { include: { workCenter: { select: { name: true } } } } },
      },
    },
    orderBy: { updatedAt: "desc" },
  })

  return units
    .filter((u): u is typeof u & { workOrder: NonNullable<typeof u.workOrder> } => u.workOrder != null)
    .map((u) => ({
      id: u.id,
      status: u.status,
      qty: Number(u.qty),
      manufacturingNo: u.manufacturingNo,
      workOrder: {
        id: u.workOrder.id,
        orderNo: u.workOrder.orderNo,
        item: u.workOrder.item,
      },
      routingOperation: {
        name: u.workOrderOperation.routingOperation.name,
        seq: u.workOrderOperation.routingOperation.seq,
        workCenter: u.workOrderOperation.routingOperation.workCenter,
      },
    }))
}
