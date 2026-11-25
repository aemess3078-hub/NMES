// "use server" 파일 밖에 둔 서버 전용 코드(외부에서 서버 액션으로 호출할 수 없다). 원본: defect-stats.actions.ts


import { requireResourceReadAccess } from "@/lib/auth/role-permissions"
import { prisma } from "@/lib/db/prisma"
import { getTenantId } from "@/lib/auth"
import { aggregateDefectStats } from "@/lib/quality/defect-stats-aggregate"
import { isMissingDbObjectError } from "@/lib/db/prisma-error"
import {
  kstDateRangeToUtcBounds,
  kstDefaultDateRange,
  toKstDateKey,
} from "@/lib/date/kst"
import {
  InspectionStage,
  InspectionResult,
  DefectCategory,
  DefectSeverity,
} from "@prisma/client"


// ─── 타입 ─────────────────────────────────────────────────────────────────────

export type DefectStatsFilter = {
  from?: string // ISO date (YYYY-MM-DD)
  to?: string
  itemId?: string
  routingOperationId?: string
  manufacturingNo?: string
  stage?: InspectionStage
}

export type DefectStatsSummary = {
  inspectionCount: number
  inspectedQty: number
  passQty: number
  failQty: number
  defectQty: number
  defectRate: number // 0~1
}

export type DefectStatsDailyPoint = {
  date: string // YYYY-MM-DD
  inspectedQty: number
  defectQty: number
  defectRate: number
}

export type DefectStatsByType = {
  defectCodeId: string
  code: string
  name: string
  category: DefectCategory
  qty: number
  percentage: number // 0~1 (전체 불량 중 비중)
}

export type DefectStatsByItem = {
  itemId: string
  code: string
  name: string
  inspectedQty: number
  defectQty: number
  defectRate: number
}

export type DefectStatsByOperation = {
  routingOperationId: string
  routingOperationName: string
  seq: number
  inspectedQty: number
  defectQty: number
  defectRate: number
}

export type DefectStatsRow = {
  id: string
  inspectedAt: string // ISO
  manufacturingNo: string | null
  orderNo: string
  itemCode: string
  itemName: string
  routingOperationName: string
  routingOperationSeq: number
  stage: InspectionStage
  result: InspectionResult | null
  inspectedQty: number
  defectQty: number
  defectLabels: string[] // 불량코드 표시용 ("[CODE] 이름")
  inspectorName: string
}

export type DefectStatsResult = {
  summary: DefectStatsSummary
  daily: DefectStatsDailyPoint[]
  byType: DefectStatsByType[]
  byItem: DefectStatsByItem[]
  byOperation: DefectStatsByOperation[]
  rows: DefectStatsRow[]
  truncated: boolean // rows가 limit에 걸려 잘렸는지
}

export type DefectStatsFilterOptions = {
  items: { id: string; code: string; name: string }[]
  routingOperations: {
    id: string
    name: string
    seq: number
    routingCode: string
    routingName: string
  }[]
}

// ─── 유틸 ─────────────────────────────────────────────────────────────────────

export const ROW_LIMIT = 500

export function emptyDefectStats(): DefectStatsResult {
  return {
    summary: {
      inspectionCount: 0,
      inspectedQty: 0,
      passQty: 0,
      failQty: 0,
      defectQty: 0,
      defectRate: 0,
    },
    daily: [],
    byType: [],
    byItem: [],
    byOperation: [],
    rows: [],
    truncated: false,
  }
}

export function toDateOnly(d: Date): string {
  return toKstDateKey(d)
}

export function parseDateRange(filter: DefectStatsFilter): { from: Date; toExclusive: Date } {
  const fallback = kstDefaultDateRange(30)
  const fromKey = filter.from ?? fallback.from
  const toKey = filter.to ?? fallback.to
  const { fromDate, toExclusiveDate } = kstDateRangeToUtcBounds(fromKey, toKey)
  return { from: fromDate, toExclusive: toExclusiveDate }
}


// ─── 필터 옵션 ────────────────────────────────────────────────────────────────

export async function getDefectStatsFilterOptions(): Promise<DefectStatsFilterOptions> {
  const tenantId = await getTenantId()

  const [items, ops] = await Promise.all([
    prisma.item.findMany({
      where: { tenantId, status: "ACTIVE" },
      select: { id: true, code: true, name: true },
      orderBy: { code: "asc" },
    }),
    prisma.routingOperation.findMany({
      where: { routing: { tenantId } },
      select: {
        id: true,
        name: true,
        seq: true,
        routing: { select: { code: true, name: true } },
      },
      orderBy: [{ routing: { code: "asc" } }, { seq: "asc" }],
    }),
  ])

  return {
    items,
    routingOperations: ops.map((op) => ({
      id: op.id,
      name: op.name,
      seq: op.seq,
      routingCode: op.routing.code,
      routingName: op.routing.name,
    })),
  }
}
