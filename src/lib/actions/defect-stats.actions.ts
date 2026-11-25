"use server"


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
import { ROW_LIMIT, emptyDefectStats, toDateOnly, parseDateRange, type DefectStatsFilter, type DefectStatsSummary, type DefectStatsDailyPoint, type DefectStatsByType, type DefectStatsByItem, type DefectStatsByOperation, type DefectStatsRow, type DefectStatsResult, type DefectStatsFilterOptions } from "./defect-stats.internal"
export type { DefectSeverity }
export type { DefectStatsFilter, DefectStatsSummary, DefectStatsDailyPoint, DefectStatsByType, DefectStatsByItem, DefectStatsByOperation, DefectStatsRow, DefectStatsResult, DefectStatsFilterOptions } from "./defect-stats.internal"



// ─── 메인 통계 조회 ───────────────────────────────────────────────────────────

export async function getDefectStats(
  filter: DefectStatsFilter = {}
): Promise<DefectStatsResult> {
  await requireResourceReadAccess("DEFECT_MANAGEMENT")
  const tenantId = await getTenantId()
  const { from, toExclusive } = parseDateRange(filter)

  const inspections = await prisma.qualityInspection.findMany({
    where: {
      inspectedAt: { gte: from, lt: toExclusive },
      ...(filter.stage && { stage: filter.stage }),
      workOrderOperation: {
        ...(filter.routingOperationId && {
          routingOperationId: filter.routingOperationId,
        }),
        workOrder: {
          tenantId,
          ...(filter.itemId && { itemId: filter.itemId }),
          ...(filter.manufacturingNo && {
            manufacturingNo: filter.manufacturingNo,
          }),
        },
      },
    },
    include: {
      workOrderOperation: {
        include: {
          workOrder: {
            select: {
              id: true,
              orderNo: true,
              manufacturingNo: true,
              item: { select: { id: true, code: true, name: true } },
            },
          },
          routingOperation: { select: { id: true, name: true, seq: true } },
        },
      },
      inspector: { select: { id: true, name: true } },
      defectRecords: {
        include: {
          defectCode: {
            select: { id: true, code: true, name: true, defectCategory: true },
          },
        },
      },
    },
    orderBy: { inspectedAt: "desc" },
    take: ROW_LIMIT + 1, // truncated 여부 판단용
  }).catch((error) => {
    if (isMissingDbObjectError(error)) return null
    throw error
  })

  if (!inspections) return emptyDefectStats()

  const truncated = inspections.length > ROW_LIMIT
  const sliced = truncated ? inspections.slice(0, ROW_LIMIT) : inspections

  // 집계는 순수 함수(src/lib/quality/defect-stats-aggregate.ts)가 한다. 검사기준 없는 불량도 포함된다.
  return aggregateDefectStats(sliced, truncated)
}
