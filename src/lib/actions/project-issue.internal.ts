// "use server" 파일 밖에 둔 서버 전용 코드(외부에서 서버 액션으로 호출할 수 없다). 원본: project-issue.actions.ts


import { prisma } from "@/lib/db/prisma"
import { ProjectIssueType, ProjectIssueSeverity, Prisma } from "@prisma/client"
import { revalidatePath } from "next/cache"
import { requireRole, getTenantId } from "@/lib/auth"
import { getErrorMessage } from "@/lib/utils"
import { toKstDateKey } from "@/lib/date/kst"
import { PROJECT_ISSUE_BLOCKED_ORDER_STATUSES } from "@/lib/project-issue-status"
import { requireResourcePermission, requireResourceReadAccess } from "@/lib/auth/role-permissions"


// ─── 청운커팅 사업계획서 "프로젝트관리 > 이슈 관리" ───────────────────────────────
//
// ProjectOrder 하위에서 발생하는 문제/리스크(ProjectIssue)를 등록→담당자지정→
// 조치진행→해결 흐름으로 추적한다. 품질검사의 불량 원인분석/시정조치/재발방지와는
// 완전히 분리된 별개 도메인이다 — 품질 불량은 DefectRecord/QualityInspection 쪽
// 책임이고, 이 파일은 프로젝트 일정/업무 문제만 다룬다. 이번 PR에서는 ProjectStage와
// 직접 FK를 연결하지 않는다(Issue는 ProjectOrder 단위로만 관리, §2/§17).
// 모든 조회/등록/수정/삭제/상태변경 액션은 클라이언트가 넘긴 tenantId를 신뢰하지
// 않고 getTenantId()로 세션에서 직접 구한다.

export const MENU_NAME = "이슈 관리"
export const CODE_GENERATION_MAX_ATTEMPTS = 3

export function revalidateProjectIssuePaths() {
  revalidatePath("/app/mes/project-issues")
  revalidatePath("/app/mes/project-progress")
}

export async function assertProjectOrderOwned(tenantId: string, projectOrderId: string) {
  const projectOrder = await prisma.projectOrder.findFirst({
    where: { id: projectOrderId, tenantId },
    select: { id: true, status: true },
  })
  if (!projectOrder) throw new Error("프로젝트 오더를 찾을 수 없습니다.")
  return projectOrder
}

// §14: ProjectOrder가 COMPLETED/CANCELLED면 Issue 신규등록/수정/시작/해결/삭제를
// 모두 차단한다 — 종료된 프로젝트의 업무이력 변조를 막기 위함이다. ON_HOLD는
// 계속 허용한다(보류 사유 자체를 Issue/Risk로 관리할 수 있으므로).
export function assertProjectOrderIssueEditable(status: string) {
  if ((PROJECT_ISSUE_BLOCKED_ORDER_STATUSES as readonly string[]).includes(status)) {
    throw new Error("완료되었거나 취소된 프로젝트의 이슈는 수정·삭제·상태변경할 수 없습니다.")
  }
}

// §16: dueDate < occurredAt 저장 차단. client + server 양쪽 검증(여기는 server쪽).
export function assertIssueDateOrder(occurredAt: Date, dueDate: Date | null) {
  if (dueDate && dueDate.getTime() < occurredAt.getTime()) {
    throw new Error("목표일은 발생일보다 빠를 수 없습니다.")
  }
}

// §15: 담당자 지정 시 현재 tenant의 활성 TenantUser에 속한 Profile만 허용한다.
// 다른 tenant 사용자/비활성 사용자는 차단.
export async function assertAssigneeValid(tenantId: string, assigneeId: string | null | undefined) {
  if (!assigneeId) return
  const tenantUser = await prisma.tenantUser.findFirst({
    where: { profileId: assigneeId, tenantId, isActive: true },
    select: { profileId: true },
  })
  if (!tenantUser) {
    throw new Error("담당자를 찾을 수 없습니다. 활성 상태인 담당자만 지정할 수 있습니다.")
  }
}

// ─── 번호 생성 (내부 전용, Server Action으로 export하지 않음) ───────────────────
//
// project-order.actions.ts의 generateProjectOrderNo와 동일한 원칙(prefix+findFirst
// desc). 연도는 KST 달력일 기준(§9). 동시 등록 시 unique 충돌은 createProjectIssue의
// 재시도 루프에서 방어한다. client에서 code를 전달하지 않고 서버 내부에서만 채번한다.

export async function generateProjectIssueNo(tenantId: string): Promise<string> {
  const kstYear = toKstDateKey(new Date()).slice(0, 4)
  const prefix = `ISS-${kstYear}-`
  const last = await prisma.projectIssue.findFirst({
    where: { tenantId, code: { startsWith: prefix } },
    orderBy: { code: "desc" },
    select: { code: true },
  })
  const seq = last ? (parseInt(last.code.split("-")[2] ?? "0", 10) || 0) + 1 : 1
  return `${prefix}${String(seq).padStart(3, "0")}`
}

// ─── 조회 ───────────────────────────────────────────────────────────────────

export type ProjectIssueRow = {
  id: string
  code: string
  type: ProjectIssueType
  severity: ProjectIssueSeverity
  status: "OPEN" | "IN_PROGRESS" | "RESOLVED"
  title: string
  occurredAt: Date
  dueDate: Date | null
  resolvedAt: Date | null
  createdAt: Date
  projectOrder: { id: string; code: string; name: string; status: string }
  customer: { id: string; name: string }
  assignee: { id: string; name: string } | null
}

export const ISSUE_LIST_SELECT = {
  id: true,
  code: true,
  type: true,
  severity: true,
  status: true,
  title: true,
  occurredAt: true,
  dueDate: true,
  resolvedAt: true,
  createdAt: true,
  projectOrder: {
    select: {
      id: true,
      code: true,
      name: true,
      status: true,
      customer: { select: { id: true, name: true } },
    },
  },
  assignee: { select: { id: true, name: true } },
} satisfies Prisma.ProjectIssueSelect

export type ProjectIssueDetail = ProjectIssueRow & {
  description: string | null
  resolution: string | null
  createdBy: { id: string; name: string }
}

// ─── 등록 ───────────────────────────────────────────────────────────────────

export type CreateProjectIssueInput = {
  projectOrderId: string
  title: string
  type: ProjectIssueType
  severity: ProjectIssueSeverity
  occurredAt: Date
  assigneeId?: string | null
  dueDate?: Date | null
  description?: string | null
}

// ─── 수정 ───────────────────────────────────────────────────────────────────
//
// OPEN: 제목/유형/중요도/담당자/발생일/목표일/내용 모두 수정 가능.
// IN_PROGRESS: 중요도/담당자/목표일/내용만 수정 가능 — 제목/유형/발생일 변경은
// 차단한다(§11). RESOLVED: 수정 금지. 서버가 최종 검증하며 UI disabled만 믿지 않는다.

export type UpdateProjectIssueInput = {
  id: string
  title?: string
  type?: ProjectIssueType
  severity?: ProjectIssueSeverity
  assigneeId?: string | null
  occurredAt?: Date
  dueDate?: Date | null
  description?: string | null
}


// 프로젝트 진행현황 목록의 "미해결 이슈 수" 표시용 — 진행률 계산에는 절대 포함하지
// 않는다(§21). tenant 범위 전체를 한 번에 groupBy해서 화면에서 map으로 붙인다.
export async function getOpenProjectIssueCounts(): Promise<Record<string, number>> {
  const tenantId = await getTenantId()
  const rows = await prisma.projectIssue.groupBy({
    by: ["projectOrderId"],
    where: { tenantId, status: { not: "RESOLVED" } },
    _count: { _all: true },
  })
  return Object.fromEntries(rows.map((r) => [r.projectOrderId, r._count._all]))
}
