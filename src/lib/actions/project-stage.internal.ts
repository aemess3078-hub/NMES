// "use server" 파일 밖에 둔 서버 전용 코드(외부에서 서버 액션으로 호출할 수 없다). 원본: project-stage.actions.ts


import { prisma } from "@/lib/db/prisma"
import { revalidatePath } from "next/cache"
import { requireRole, getTenantId } from "@/lib/auth"
import { getErrorMessage } from "@/lib/utils"
import { validateRoutingForItem } from "@/lib/actions/routing.actions"
import { getRoutingsForItem } from "@/lib/actions/work-order.actions"
import { requireResourcePermission, requireResourceReadAccess } from "@/lib/auth/role-permissions"


// ─── 청운커팅 사업계획서 "프로젝트관리 > 프로젝트 진행현황" ──────────────────────────
//
// ProjectOrder 하위의 순차 단계(ProjectStage) 관리. 진행률/현재단계/지연여부는
// DB에 저장하지 않고 화면/서비스에서 계산한다(src/lib/project-stage-progress.ts).
// ProjectStage 상태변경이 ProjectOrder.status를 자동 변경하지 않는다(§16) —
// 이 파일은 ProjectOrder.status를 절대 쓰지 않는다.
// 모든 조회/등록/수정/삭제/상태변경/import 액션은 클라이언트가 넘긴 tenantId를
// 신뢰하지 않고 getTenantId()로 세션에서 직접 구한다.

export const MENU_NAME = "프로젝트 진행현황"
export const SEQ_STEP = 10

// §2: 완료/취소된 프로젝트는 단계 구조(추가/수정/삭제/라우팅import)를 바꿀 수 없다.
// 단계 실행(시작/완료)은 프로젝트가 IN_PROGRESS일 때만 허용한다. 이 파일은
// ProjectStage 상태변경으로 ProjectOrder.status를 절대 자동 변경하지 않는다는
// 기존 원칙을 그대로 유지한다 — 여기서 하는 일은 읽기 전용 게이트 확인뿐이다.
export const STRUCTURE_BLOCKED_ORDER_STATUSES = ["COMPLETED", "CANCELLED"]

export function revalidateProjectStagePaths() {
  revalidatePath("/app/mes/project-progress")
  revalidatePath("/app/mes/project-orders")
}

export async function assertProjectOrderOwned(tenantId: string, projectOrderId: string) {
  const projectOrder = await prisma.projectOrder.findFirst({
    where: { id: projectOrderId, tenantId },
    select: { id: true, itemId: true, status: true },
  })
  if (!projectOrder) throw new Error("프로젝트 오더를 찾을 수 없습니다.")
  return projectOrder
}

export function assertProjectOrderStructureEditable(status: string) {
  if (STRUCTURE_BLOCKED_ORDER_STATUSES.includes(status)) {
    throw new Error("완료되었거나 취소된 프로젝트는 단계를 변경할 수 없습니다.")
  }
}

// §3: 서버 공통 날짜 검증 helper — createProjectStage/updateProjectStage 양쪽에서 사용.
export function assertStageDateOrder(plannedStartDate: Date | null, dueDate: Date | null) {
  if (plannedStartDate && dueDate && plannedStartDate.getTime() > dueDate.getTime()) {
    throw new Error("계획 시작일은 계획 완료일보다 늦을 수 없습니다.")
  }
}

// ─── 조회 ───────────────────────────────────────────────────────────────────

export type ProjectStageRow = {
  id: string
  projectOrderId: string
  seq: number
  name: string
  status: "PENDING" | "IN_PROGRESS" | "COMPLETED"
  plannedStartDate: Date | null
  dueDate: Date | null
  startedAt: Date | null
  completedAt: Date | null
  note: string | null
  sourceRoutingOperationId: string | null
}

export type ProjectProgressRow = {
  id: string
  code: string
  name: string
  priority: "LOW" | "MEDIUM" | "HIGH"
  status: "DRAFT" | "CONFIRMED" | "IN_PROGRESS" | "ON_HOLD" | "COMPLETED" | "CANCELLED"
  plannedStartDate: Date | null
  dueDate: Date | null
  customer: { id: string; name: string }
  owner: { id: string; name: string }
  stages: { seq: number; name: string; status: "PENDING" | "IN_PROGRESS" | "COMPLETED"; dueDate: Date | null }[]
}

export type ProjectStageDetailHeader = {
  id: string
  code: string
  name: string
  priority: "LOW" | "MEDIUM" | "HIGH"
  status: "DRAFT" | "CONFIRMED" | "IN_PROGRESS" | "ON_HOLD" | "COMPLETED" | "CANCELLED"
  plannedStartDate: Date | null
  dueDate: Date | null
  itemId: string | null
  customer: { id: string; name: string }
  owner: { id: string; name: string }
}

// ─── 단계 추가 ───────────────────────────────────────────────────────────────

export type CreateProjectStageInput = {
  projectOrderId: string
  name: string
  plannedStartDate?: Date | null
  dueDate?: Date | null
  note?: string | null
}

// ─── 단계 수정 ───────────────────────────────────────────────────────────────
//
// PENDING: 기본정보 자유 수정. IN_PROGRESS: 일정/비고만 수정 가능(name 변경 차단).
// COMPLETED: 수정 금지(§9).

export type UpdateProjectStageInput = {
  id: string
  name?: string
  plannedStartDate?: Date | null
  dueDate?: Date | null
  note?: string | null
}


export async function getProjectStages(projectOrderId: string): Promise<ProjectStageRow[]> {
  const tenantId = await getTenantId()
  await assertProjectOrderOwned(tenantId, projectOrderId)
  return prisma.projectStage.findMany({
    where: { tenantId, projectOrderId },
    select: {
      id: true,
      projectOrderId: true,
      seq: true,
      name: true,
      status: true,
      plannedStartDate: true,
      dueDate: true,
      startedAt: true,
      completedAt: true,
      note: true,
      sourceRoutingOperationId: true,
    },
    orderBy: { seq: "asc" },
  })
}
