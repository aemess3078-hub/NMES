"use server"


import { prisma } from "@/lib/db/prisma"
import { requireRole, getTenantId } from "@/lib/auth"
import { getDefectStats, type DefectStatsDailyPoint, type DefectStatsByItem, type DefectStatsByOperation } from "./defect-stats.actions"
import { getDefectStatsFilterOptions } from "./defect-stats.internal"
import { getDefectCauseAnalysisList } from "./defect-cause-analysis.actions"
import { getDefectCorrectiveActionList } from "./defect-corrective-action.actions"
import { getDefectRecurrencePreventionList } from "./defect-recurrence-prevention.actions"
import {
  buildQualityDashboardKpi,
  topDefectTypes,
  buildCapaStageBreakdown,
  buildQualityIssues,
  buildRecentQualityIssues,
  latestStatusByDefectRecord,
  type QualityDashboardKpi,
  type CapaStageBreakdown,
  type QualityIssueItem,
  type RecentQualityIssueRow,
} from "./quality-dashboard.helpers"
import type { DefectStatsByType } from "./defect-stats.actions"
import { type QualityDashboardFilter, type QualityDashboardData } from "./quality-dashboard.internal"
export type {
  QualityDashboardKpi,
  CapaStageBreakdown,
  QualityIssueItem,
  RecentQualityIssueRow,
  DefectStatsDailyPoint,
  DefectStatsByType,
  DefectStatsByItem,
  DefectStatsByOperation,
}
export type { QualityDashboardFilter, QualityDashboardData } from "./quality-dashboard.internal"



export async function getQualityDashboardData(
  filter: QualityDashboardFilter = {}
): Promise<QualityDashboardData> {
  await requireRole("VIEWER")
  const tenantId = await getTenantId()

  // 불량분석/원인분석/조치관리/재발방지관리와 동일한 from/to/itemId/routingOperationId
  // 필터를 그대로 전달한다 — 각 화면이 이미 검증한 필터 해석(KST 기간 등)을 재사용.
  const sharedFilter = {
    from: filter.from,
    to: filter.to,
    itemId: filter.itemId,
    routingOperationId: filter.routingOperationId,
  }

  const [stats, causeRows, correctiveRows, preventionRows] = await Promise.all([
    getDefectStats(sharedFilter),
    getDefectCauseAnalysisList(sharedFilter),
    getDefectCorrectiveActionList(sharedFilter),
    getDefectRecurrencePreventionList(sharedFilter),
  ])

  const kpi = buildQualityDashboardKpi(stats.summary, correctiveRows, preventionRows)
  const capa = buildCapaStageBreakdown(causeRows, correctiveRows, preventionRows)
  const issues = buildQualityIssues(causeRows, correctiveRows, preventionRows)

  // 최근 품질이슈: causeRows(이미 inspectedAt desc로 정렬됨)에서 상위 N건의
  // defectRecordId만 뽑아, 그 건들에 대한 조치/재발방지 최신 상태를 direct FK로
  // 배치 조회한다(추측성 join 아님 — defectRecordId 등호 조건만 사용).
  const recentDefectRecordIds = causeRows.slice(0, 8).map((r) => r.defectRecordId)

  const [correctiveForRecent, preventionForRecent] = recentDefectRecordIds.length
    ? await Promise.all([
        prisma.defectCorrectiveAction.findMany({
          where: { defectRecordId: { in: recentDefectRecordIds }, tenantId },
          select: { defectRecordId: true, status: true },
          orderBy: { createdAt: "desc" },
        }),
        prisma.defectRecurrencePrevention.findMany({
          where: { defectRecordId: { in: recentDefectRecordIds }, tenantId },
          select: { defectRecordId: true, status: true },
          orderBy: { createdAt: "desc" },
        }),
      ])
    : [[], []]

  const recentIssues = buildRecentQualityIssues(
    causeRows,
    latestStatusByDefectRecord(correctiveForRecent),
    latestStatusByDefectRecord(preventionForRecent)
  )

  return {
    kpi,
    daily: stats.daily,
    topDefectTypes: topDefectTypes(stats.byType),
    byItem: stats.byItem,
    byOperation: stats.byOperation,
    capa,
    issues,
    recentIssues,
    truncated: stats.truncated,
  }
}
