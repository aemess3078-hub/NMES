"use server"


import { prisma } from "@/lib/db/prisma"
import { getTenantId } from "@/lib/auth"
import { isMissingDbObjectError, isSchemaCompatibilityError } from "@/lib/db/prisma-error"
import { Prisma } from "@prisma/client"
import { monitoringEligibleEquipmentWhere } from "@/lib/actions/equipment-monitoring.utils"
import { getLatestEvents, getLatestSnapshots } from "@/lib/ncwatch/latest-values.server"
import { getKSTReportDate, parseNcwatchTimeToMinutes, normalizePercent, getLatestSnapshotFallbacks, getLatestEquipmentEvents, getNcwatchAvailabilityRates, getNcwatchTodayPartCounts, type EquipmentMonitorRow, type LatestTagValue, type LatestEquipmentEvent } from "./equipment-monitor.internal"
import { getEquipmentMonitorData } from "./equipment-monitor.internal"
export type { EquipmentMonitorRow } from "./equipment-monitor.internal"



// ─── 경량 조회 (모니터링/키오스크 폴링 전용) ──────────────────────────────────
// getEquipmentMonitorData와 동일한 EquipmentMonitorRow 형태를 반환하되,
// include(전체 컬럼) 대신 select로 화면 표시에 필요한 컬럼만 가져와 Supabase egress를
// 줄인다. 30초 폴링으로 반복 호출되므로 반환 페이로드를 최소화하는 것이 목적이다.
// (표시 항목은 동일 — recentTags 전체/좌표/파일명/알람/최종 수신시간 모두 유지)
export async function getEquipmentMonitorLive(): Promise<EquipmentMonitorRow[]> {
  const tenantId = await getTenantId()
  const today = getKSTReportDate()
  const todayEnd = new Date(today.getTime() + 24 * 60 * 60 * 1000 - 1)

  try {
    const equipments = await prisma.equipment.findMany({
      where: monitoringEligibleEquipmentWhere(tenantId),
      select: {
        id: true,
        code: true,
        name: true,
        equipmentType: true,
        status: true,
        workCenter: { select: { name: true } },
        connections: {
          where: { isActive: true },
          select: {
            tags: {
              where: { isActive: true, isEnabled: true, isVisible: true },
              orderBy: [{ displayOrder: "asc" }, { tagCode: "asc" }],
              select: {
                id: true,
                tagCode: true,
                displayName: true,
                unit: true,
                displayOrder: true,
                currentValue: { select: { value: true, timestamp: true } },
              },
            },
          },
        },
      },
      orderBy: { code: "asc" },
    })
    const equipmentIds = equipments.map((equipment) => equipment.id)

    const missingCurrentValueTagIds = equipments
      .flatMap((equipment) => equipment.connections)
      .flatMap((connection) => connection.tags)
      .filter((tag) => !tag.currentValue)
      .map((tag) => tag.id)

    const [todayPartCounts, snapshotFallbacks, latestEventByEquipmentId] = await Promise.all([
      getNcwatchTodayPartCounts(
        tenantId,
        equipmentIds,
        today,
        todayEnd,
      ),
      getLatestSnapshotFallbacks(missingCurrentValueTagIds),
      getLatestEquipmentEvents(equipmentIds),
    ])

    return equipments.map((eq) => {
      const tags = eq.connections
        .flatMap((connection) => connection.tags)
        .sort((a, b) => {
          const orderDiff = a.displayOrder - b.displayOrder
          return orderDiff !== 0 ? orderDiff : a.tagCode.localeCompare(b.tagCode)
        })

      return {
        id: eq.id,
        code: eq.code,
        name: eq.name,
        equipmentType: eq.equipmentType,
        status: eq.status,
        workCenter: eq.workCenter,
        latestEvent: latestEventByEquipmentId.get(eq.id) ?? null,
        openRepairs: 0,
        lastCheckResult: null,
        ncwatchTodayPartCount: todayPartCounts?.get(eq.id) ?? null,
        recentTags: tags.map((tag) => ({
          tagCode: tag.tagCode,
          displayName: tag.displayName,
          unit: tag.unit,
          latestValue: tag.currentValue?.value ?? snapshotFallbacks.get(tag.id)?.value ?? null,
          timestamp: tag.currentValue?.timestamp ?? snapshotFallbacks.get(tag.id)?.timestamp ?? null,
        })),
      }
    })
  } catch (error) {
    // 안전망: 스키마 호환성/누락 오류 시 검증된 기존 경로로 위임해 표시 데이터 누락을 방지한다.
    if (isSchemaCompatibilityError(error) || isMissingDbObjectError(error)) {
      return getEquipmentMonitorData()
    }
    throw error
  }
}


export async function getProductionKPIs() {
  const tenantId = await getTenantId()
  const today = getKSTReportDate()
  const todayEnd = new Date(today.getTime() + 24 * 60 * 60 * 1000 - 1)

  try {
    const [activeWorkOrders, todayResults, equipments] =
      await Promise.all([
        prisma.workOrder.count({
          where: { tenantId, status: { in: ["RELEASED", "IN_PROGRESS"] } },
        }),
        prisma.productionResult.aggregate({
          where: {
            workOrderOperation: { workOrder: { tenantId } },
            endedAt: { gte: today },
          },
          _sum: { goodQty: true, defectQty: true },
        }),
        prisma.equipment.findMany({
          where: monitoringEligibleEquipmentWhere(tenantId),
          select: { id: true, status: true },
        }),
      ])

    const goodQty = Number(todayResults._sum?.goodQty ?? 0)
    const defectQty = Number(todayResults._sum?.defectQty ?? 0)
    const totalQty = goodQty + defectQty
    const ncwatchRates = await getNcwatchAvailabilityRates(
      tenantId,
      equipments.map((equipment) => equipment.id),
      today,
      todayEnd,
    )
    const ncwatchRateValues = Array.from(ncwatchRates?.values() ?? [])
    const legacyAvailabilityTotal = equipments.reduce(
      (sum, equipment) => sum + (equipment.status === "ACTIVE" ? 100 : 0),
      0,
    )

    return {
      activeWorkOrders,
      todayGoodQty: goodQty,
      todayDefectQty: defectQty,
      defectRate: totalQty > 0 ? ((defectQty / totalQty) * 100).toFixed(1) : "0.0",
      openRepairs: 0,
      failedChecks: 0,
      equipmentAvailability:
        ncwatchRateValues.length > 0
          ? (ncwatchRateValues.reduce((sum, rate) => sum + rate, 0) / ncwatchRateValues.length).toFixed(1)
          : equipments.length > 0 ? (legacyAvailabilityTotal / equipments.length).toFixed(1) : "0.0",
    }
  } catch (error) {
    if (!isMissingDbObjectError(error)) throw error
    return {
      activeWorkOrders: 0,
      todayGoodQty: 0,
      todayDefectQty: 0,
      defectRate: "0.0",
      openRepairs: 0,
      failedChecks: 0,
      equipmentAvailability: "0.0",
    }
  }
}
