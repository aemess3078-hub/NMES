// "use server" 파일 밖에 둔 서버 전용 코드(외부에서 서버 액션으로 호출할 수 없다). 원본: project-order.actions.ts


import { prisma } from "@/lib/db/prisma"
import { ProjectOrderStatus, ProjectOrderPriority, Prisma } from "@prisma/client"
import { revalidatePath } from "next/cache"
import { requireRole, getTenantId } from "@/lib/auth"
import { getErrorMessage } from "@/lib/utils"
import { toKstDateKey } from "@/lib/date/kst"
import {
  PROJECT_ORDER_STATUS_TRANSITIONS,
  PROJECT_ORDER_CREATABLE_STATUSES,
} from "@/lib/project-order-status"
import { requireResourcePermission, requireResourceReadAccess } from "@/lib/auth/role-permissions"


// ─── 청운커팅 사업계획서 "영업관리 > 프로젝트 오더" ────────────────────────────────
//
// 수주(SalesOrder)와 생산실행 사이를 잇는 프로젝트 단위 업무 Header.
// 프로젝트 진행률/단계관리/이슈관리/대금관리는 이 파일의 책임이 아니다(PR #48+,
// 이슈 CRUD/상태전이는 project-issue.actions.ts). 다만 COMPLETED 전환 시 미완료
// ProjectStage/미해결 ProjectIssue 정합성 검증만은 이 파일의 updateProjectOrder가
// 계속 담당한다(PR #48 §16, PR #49 §13) — ProjectOrder.status를 쓰는 유일한
// 파일이라는 원칙을 유지하기 위함이다.
// 모든 조회/등록/수정/삭제 액션은 클라이언트가 넘긴 tenantId를 신뢰하지 않고
// getTenantId()로 세션에서 직접 구한다. 채번 함수는 client tenantId를 받는
// 공개 Server Action으로 만들지 않고 파일 내부 helper로만 둔다(§3).

export const MENU_NAME = "프로젝트 오더"
export const DELETABLE_STATUSES: ProjectOrderStatus[] = ["DRAFT"]
export const CODE_GENERATION_MAX_ATTEMPTS = 3

export function revalidateProjectOrderPaths() {
  revalidatePath("/app/mes/project-orders")
}

// ─── 조회 ───────────────────────────────────────────────────────────────────

export type ProjectOrderRow = {
  id: string
  code: string
  name: string
  siteId: string
  site: { id: string; code: string; name: string }
  priority: ProjectOrderPriority
  status: ProjectOrderStatus
  plannedStartDate: Date | null
  dueDate: Date | null
  description: string | null
  createdAt: Date
  updatedAt: Date
  customer: { id: string; code: string; name: string }
  item: { id: string; code: string; name: string } | null
  salesOrder: { id: string; orderNo: string } | null
  owner: { id: string; name: string }
}

export type ProjectOrderSalesOrderOption = {
  id: string
  orderNo: string
  customerId: string
  customer: { id: string; code: string; name: string }
  siteId: string
  deliveryDate: Date
  items: { id: string; code: string; name: string; itemType: string }[]
}

// ─── 번호 생성 (내부 전용, Server Action으로 export하지 않음) ───────────────────
//
// prefix+findFirst desc 방식은 sibling 영업관리 모델들(SalesOrder/PurchaseOrder/
// Quotation)의 기존 관례를 따른 것이다. 별도 NumberingSequence 테이블은 현재
// LOT/SERIAL 채번 전용이라 이번 PR에서 새 타입을 얹어 재사용하지 않는다 — sibling
// 모델과의 일관성을 우선했다. 동시 등록 시 unique 충돌은 createProjectOrder에서
// 재시도로 방어한다. 연도는 UTC가 아니라 KST 달력일 기준으로 계산한다(§3) —
// 자정 직후 UTC 연도가 아직 안 넘어간 KST 새해에도 올바른 prefix가 나오도록.

export async function generateProjectOrderNo(tenantId: string): Promise<string> {
  const kstYear = toKstDateKey(new Date()).slice(0, 4)
  const prefix = `PROJ-${kstYear}-`
  const last = await prisma.projectOrder.findFirst({
    where: { tenantId, code: { startsWith: prefix } },
    orderBy: { code: "desc" },
    select: { code: true },
  })
  const seq = last ? (parseInt(last.code.split("-")[2] ?? "0", 10) || 0) + 1 : 1
  return `${prefix}${String(seq).padStart(3, "0")}`
}

// ─── 참조값 검증 (§3/§4/§6/§11) ─────────────────────────────────────────────
//
// client select 목록만 믿지 않고, UI 필터와 동일한 조건(거래처 partnerType,
// 담당자 isActive+tenant 일치, 품목 status+itemType, 사업장 tenant 일치)을
// 서버에서도 매번 다시 확인한다. siteId는 이제 항상 필수로 함께 검증한다 —
// 연결 수주가 있으면 SalesOrder.siteId와 반드시 일치해야 한다(§11/§12).

export async function assertReferencesValid(
  tenantId: string,
  input: {
    customerId: string
    ownerId: string
    siteId: string
    itemId?: string | null
    salesOrderId?: string | null
  }
): Promise<void> {
  const [customer, owner, site] = await Promise.all([
    prisma.businessPartner.findFirst({
      where: { id: input.customerId, tenantId, partnerType: { in: ["CUSTOMER", "BOTH"] } },
      select: { id: true },
    }),
    prisma.tenantUser.findFirst({
      where: { profileId: input.ownerId, tenantId, isActive: true },
      select: { profileId: true },
    }),
    prisma.site.findFirst({
      where: { id: input.siteId, tenantId },
      select: { id: true },
    }),
  ])
  if (!customer) throw new Error("거래처를 찾을 수 없습니다.")
  if (!owner) throw new Error("담당자를 찾을 수 없습니다. 활성 상태인 담당자만 지정할 수 있습니다.")
  if (!site) throw new Error("사업장을 찾을 수 없습니다.")

  if (input.itemId) {
    const item = await prisma.item.findFirst({
      where: { id: input.itemId, tenantId, status: "ACTIVE", itemType: { in: ["FINISHED", "SEMI_FINISHED"] } },
      select: { id: true },
    })
    if (!item) throw new Error("품목을 찾을 수 없습니다. 완제품 또는 반제품만 선택할 수 있습니다.")
  }

  if (input.salesOrderId) {
    const salesOrder = await prisma.salesOrder.findFirst({
      where: { id: input.salesOrderId, tenantId },
      select: {
        status: true,
        customerId: true,
        siteId: true,
        items: { select: { itemId: true } },
      },
    })
    if (!salesOrder) throw new Error("연결할 수주를 찾을 수 없습니다.")
    if (salesOrder.status === "CANCELLED") throw new Error("취소된 수주는 연결할 수 없습니다.")
    if (salesOrder.customerId !== input.customerId) {
      throw new Error("연결한 수주의 거래처와 일치하지 않습니다.")
    }
    if (salesOrder.siteId !== input.siteId) {
      throw new Error("연결한 수주와 사업장이 일치하지 않습니다.")
    }
    if (input.itemId && !salesOrder.items.some((i) => i.itemId === input.itemId)) {
      throw new Error("선택한 품목이 연결된 수주의 품목 목록에 없습니다.")
    }
  }
}

export function assertDateOrder(plannedStartDate: Date | null, dueDate: Date | null) {
  if (plannedStartDate && dueDate && plannedStartDate.getTime() > dueDate.getTime()) {
    throw new Error("시작 예정일은 납기 예정일보다 늦을 수 없습니다.")
  }
}

// ─── 등록 ───────────────────────────────────────────────────────────────────
//
// §9: 과거에는 siteId를 수주/로그인 사용자/tenant 단일 Site 중 하나로 자동
// 추정했고(resolveCreateSiteId), 다중 사업장 tenant에서 수주 미선택 + 사용자
// siteId 미지정이면 사용자가 고칠 방법이 없는 채로 "사업장을 결정할 수
// 없습니다" 오류가 발생했다. 이제 siteId는 Form의 필수 입력 필드이므로 그
// 추정 로직 자체를 제거했다 — client가 보낸 siteId는 assertReferencesValid가
// tenant 소속 여부(및 연결 수주가 있으면 그 siteId와 일치하는지)를 검증한다.

export type CreateProjectOrderInput = {
  name: string
  siteId: string
  customerId: string
  ownerId: string
  status: ProjectOrderStatus
  priority?: ProjectOrderPriority
  itemId?: string | null
  salesOrderId?: string | null
  plannedStartDate?: Date | null
  dueDate?: Date | null
  description?: string | null
}

// ─── 수정 ───────────────────────────────────────────────────────────────────

export type UpdateProjectOrderInput = {
  id: string
  name?: string
  siteId?: string
  customerId?: string
  ownerId?: string
  status?: ProjectOrderStatus
  priority?: ProjectOrderPriority
  itemId?: string | null
  salesOrderId?: string | null
  plannedStartDate?: Date | null
  dueDate?: Date | null
  description?: string | null
}


export async function getProjectOrderCustomers() {
  const tenantId = await getTenantId()
  return prisma.businessPartner.findMany({
    where: { tenantId, partnerType: { in: ["CUSTOMER", "BOTH"] } },
    select: { id: true, code: true, name: true },
    orderBy: { name: "asc" },
  })
}


// §4: 프로젝트 오더에서 선택 가능한 품목은 완제품/반제품만 허용한다 — 원자재/소모품은
// 생산실행 대상이 아니라 프로젝트 산출물이 아니므로 제외한다. itemType은
// SearchableItemCombobox가 뱃지 표시에 쓰므로 select에 포함한다.
export async function getProjectOrderItems() {
  const tenantId = await getTenantId()
  return prisma.item.findMany({
    where: { tenantId, status: "ACTIVE", itemType: { in: ["FINISHED", "SEMI_FINISHED"] } },
    select: { id: true, code: true, name: true, itemType: true },
    orderBy: { name: "asc" },
  })
}


// 등록/수정 Form의 사업장 선택지 — tenant 범위로만 스코프한다(§9).
export async function getProjectOrderSites() {
  const tenantId = await getTenantId()
  return prisma.site.findMany({
    where: { tenantId },
    select: { id: true, code: true, name: true },
    orderBy: { name: "asc" },
  })
}


export async function getProjectOrderAssignableUsers() {
  const tenantId = await getTenantId()
  const users = await prisma.tenantUser.findMany({
    where: { tenantId, isActive: true },
    select: { profileId: true, profile: { select: { name: true } } },
  })
  return users.map((u) => ({ id: u.profileId, name: u.profile.name }))
}
