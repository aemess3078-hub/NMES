// "use server" 파일 밖에 둔 서버 전용 코드(외부에서 서버 액션으로 호출할 수 없다). 원본: production-progress.actions.ts


import { requireLogin, requireResourceReadAccess } from "@/lib/auth/role-permissions"
import { WipMovementType, WorkOrderStatus } from "@prisma/client"
import { prisma } from "@/lib/db/prisma"
import { getTenantId } from "@/lib/auth"
import { buildProductionProgressRow } from "@/lib/actions/production-progress.service"
import {
  buildKstDateKeyRange,
  isValidKstDateKey,
  kstDateKeyToNextUtcStart,
  kstDateKeyToUtcStart,
  kstDateRangeToUtcBounds,
  toKstDateKey,
} from "@/lib/date/kst"
import type {
  DailyProductionTrendPoint,
  ProductionProgressData,
  ProductionProgressFilter,
  ProductionProgressFilterOptions,
  ProductionProgressOperationInput,
  ProductionProgressRow,
  ProductionProgressSummary,
  ProductionProgressWipInput,
  ProductionProgressWipMovementInput,
  ProductionProgressWorkOrderInput,
} from "@/lib/actions/production-progress.types"


// ─── 생산진행 현황(NewMES 전용) — DB 조회 Server Action ─────────────────────────
//
// 역할: Prisma 조회 → ProductionProgressWorkOrderInput 매핑 → buildProductionProgressRow()
// 호출 → ProductionProgressRow[] 반환. 계획수량/생산실적/진행률/현재공정/재공수량 계산은
// 전부 production-progress.service.ts(2단계에서 확정)에 위임하며, 이 파일에서 다시
// 계산하지 않는다(정본이 두 개가 되는 것을 방지).
//
// "use server" 규칙(docs/server-actions-rules.md): 이 파일이 export하는 것은
// async function만 허용된다. 브랜드 가드(assertNewMesBrand)는 비-export 헬퍼로
// 파일 내부에만 존재한다.

// ─── NewMES 전용 기능 보호 ────────────────────────────────────────────────────
//
// 이 저장소(NMES.git)는 NewMES와 CNS Medical이 동일 코드베이스를 공유하며,
// 배포 브랜드는 기존 관례인 NEXT_PUBLIC_BRAND 환경변수로만 구분된다
// (src/app/layout.tsx, src/components/cns-logo.tsx 참고 — 두 곳 모두 서버에서
// process.env.NEXT_PUBLIC_BRAND를 직접 읽는다. NEXT_PUBLIC_ 접두사는 클라이언트에도
// 노출된다는 의미일 뿐, 서버 코드에서 읽는 것을 막지 않는다).
// 이 화면은 NewMES 전용이므로 두 Server Action 진입 시점에 동일한 값을 재사용해
// CNS 배포(NEXT_PUBLIC_BRAND가 "newmes"가 아님)에서는 데이터를 반환하지 않는다.
// 새 환경변수나 별도 브랜드 판정 모듈은 추가하지 않았다 — 프로젝트에 Server Action
// 레벨의 기존 브랜드 가드 패턴이 없어(레포 전체에 NEXT_PUBLIC_BRAND 참조가 위 2곳뿐),
// requireRole()의 throw 스타일(`throw new Error('FORBIDDEN')`)을 그대로 따르는
// 최소한의 로컬 guard 함수로 구현했다.
export function assertNewMesBrand(): void {
  if (process.env.NEXT_PUBLIC_BRAND !== "newmes") {
    throw new Error("이 기능은 NewMES 전용입니다.")
  }
}

// ─── 내부 헬퍼 (비-export — "use server" 파일은 async function만 export 가능) ─────

// ─── 정렬 ─────────────────────────────────────────────────────────────────────
// 1) DELAYED → WARNING → NORMAL
// 2) dueDate ASC (null은 뒤)
// 3) createdAt DESC
// UI 요구가 아직 확정되지 않았으므로 이 이상 복잡하게 만들지 않되, 결과는 결정적이어야 한다.

export const HEALTH_SORT_RANK: Record<ProductionProgressRow["healthStatus"], number> = {
  DELAYED: 0,
  WARNING: 1,
  NORMAL: 2,
}

export function compareDueDateAsc(a: Date | null, b: Date | null): number {
  if (a == null && b == null) return 0
  if (a == null) return 1 // null은 뒤로
  if (b == null) return -1
  return a.getTime() - b.getTime()
}

export function sortProductionProgressRows(
  rows: ProductionProgressRow[],
  createdAtByWorkOrderId: Map<string, Date>
): void {
  rows.sort((a, b) => {
    const healthDiff = HEALTH_SORT_RANK[a.healthStatus] - HEALTH_SORT_RANK[b.healthStatus]
    if (healthDiff !== 0) return healthDiff

    const dueDiff = compareDueDateAsc(a.dueDate, b.dueDate)
    if (dueDiff !== 0) return dueDiff

    const createdAtA = createdAtByWorkOrderId.get(a.workOrderId)?.getTime() ?? 0
    const createdAtB = createdAtByWorkOrderId.get(b.workOrderId)?.getTime() ?? 0
    return createdAtB - createdAtA
  })
}

// ─── KPI 요약 ──────────────────────────────────────────────────────────────────
// 계획수량/생산실적은 Row에 이미 확정된 값(§생산실적 규칙 — 공정 goodQty 재합산 금지)을
// 그대로 합산한다. 전체 진행률은 "개별 진행률의 평균"이 아니라 총 실적/총 계획수량 비율이다
// (작업지시 규모가 다르면 단순 평균은 왜곡되므로).

export function summarizeProductionProgressRows(
  rows: ProductionProgressRow[]
): ProductionProgressSummary {
  let totalPlannedQty = 0
  let totalProductionOutputQty = 0
  let normalCount = 0
  let warningCount = 0
  let delayedCount = 0

  for (const row of rows) {
    totalPlannedQty += row.plannedQty
    totalProductionOutputQty += row.productionOutputQty
    if (row.healthStatus === "NORMAL") normalCount += 1
    else if (row.healthStatus === "WARNING") warningCount += 1
    else delayedCount += 1
  }

  const uoms = Array.from(new Set(rows.map((row) => row.itemUom)))
  const isMixedUom = uoms.length > 1
  const overallProgressRate =
    !isMixedUom && totalPlannedQty > 0
      ? Math.min(100, Math.max(0, (totalProductionOutputQty / totalPlannedQty) * 100))
      : 0

  return {
    totalWorkOrders: rows.length,
    totalPlannedQty,
    totalProductionOutputQty,
    uom: isMixedUom ? null : (uoms[0] ?? null),
    isMixedUom,
    overallProgressRate,
    normalCount,
    warningCount,
    delayedCount,
  }
}

// ─── 일별 생산실적 추이 필터 검증 ────────────────────────────────────────────────
// UI는 이미 올바른 값을 보내지만, Server Action은 직접 호출될 수도 있으므로
// production-progress-client.tsx의 기존 from>to 검증과 동일한 기준을 서버에도 둔다.

export function resolveOptionalKstRange(
  from?: string,
  to?: string
): { gte?: Date; lt?: Date } | null {
  if (!from && !to) return null
  if (from && !isValidKstDateKey(from)) {
    throw new Error("조회 시작일이 올바르지 않습니다. YYYY-MM-DD 형식의 실제 KST 날짜를 입력해 주세요.")
  }
  if (to && !isValidKstDateKey(to)) {
    throw new Error("조회 종료일이 올바르지 않습니다. YYYY-MM-DD 형식의 실제 KST 날짜를 입력해 주세요.")
  }
  if (from && to && from > to) {
    throw new Error("시작일이 종료일보다 늦을 수 없습니다.")
  }
  return {
    ...(from ? { gte: kstDateKeyToUtcStart(from) } : {}),
    ...(to ? { lt: kstDateKeyToNextUtcStart(to) } : {}),
  }
}

export function validateDailyTrendRange(filter: ProductionProgressFilter): {
  from: string
  to: string
  fromUtc: Date
  toExclusiveUtc: Date
} {
  const { from, to } = filter
  if (!from || !to) {
    throw new Error("조회 기간(시작일, 종료일)을 입력해 주세요.")
  }
  const { fromDate, toExclusiveDate } = kstDateRangeToUtcBounds(from, to)
  return { from, to, fromUtc: fromDate, toExclusiveUtc: toExclusiveDate }
}


// ─── 필터 옵션 조회 ────────────────────────────────────────────────────────────

export async function getProductionProgressFilterOptions(): Promise<ProductionProgressFilterOptions> {
  assertNewMesBrand()
  const tenantId = await getTenantId()

  const [sites, items, operationRows] = await Promise.all([
    prisma.site.findMany({
      where: { tenantId },
      select: { id: true, code: true, name: true },
      orderBy: { name: "asc" },
    }),
    prisma.item.findMany({
      where: { tenantId, workOrders: { some: {} } },
      select: { id: true, code: true, name: true },
      orderBy: { code: "asc" },
    }),
    prisma.workOrderOperation.findMany({
      where: { workOrder: { tenantId } },
      select: {
        routingOperation: { select: { id: true, name: true } },
      },
    }),
  ])

  // routingOperation은 여러 작업지시에서 중복 사용되므로 id 기준으로 중복 제거한다.
  // (Prisma distinct + relation orderBy 조합의 불확실성을 피하기 위해 메모리에서 처리)
  const operationMap = new Map<string, { id: string; name: string }>()
  for (const row of operationRows) {
    operationMap.set(row.routingOperation.id, row.routingOperation)
  }
  const operations = Array.from(operationMap.values()).sort((a, b) =>
    a.name.localeCompare(b.name, "ko")
  )

  return {
    sites,
    items,
    operations,
    workOrderStatuses: Object.values(WorkOrderStatus),
  }
}
