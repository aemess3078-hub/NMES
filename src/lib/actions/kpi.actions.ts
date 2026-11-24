"use server"

import { requireResourceReadAccess } from "@/lib/auth/role-permissions"
import { prisma } from "@/lib/db/prisma"
import { getTenantId } from "@/lib/auth"
import { actualProductionEquipmentWhere } from "@/lib/equipment-result-attribution"
import { kstDateRangeToUtcBounds, kstDefaultDateRange, toKstDateKey } from "@/lib/date/kst"
import { aggregateUph, computeManufacturingLeadTime, earliestActualStart } from "@/lib/kpi/kpi-calc"

// ─── 공통 ─────────────────────────────────────────────────────────────────────

export type KpiFilter = {
  from: string // YYYY-MM-DD
  to: string
  itemId?: string
  equipmentIds?: string[]
}

export type KpiFilterOptions = {
  items: { id: string; code: string; name: string }[]
  equipments: { id: string; code: string; name: string }[]
}

export async function getKpiFilterOptions(): Promise<KpiFilterOptions> {
  const tenantId = await getTenantId()
  const [items, equipments] = await Promise.all([
    prisma.item.findMany({
      where: { tenantId, status: "ACTIVE" },
      select: { id: true, code: true, name: true },
      orderBy: { name: "asc" },
    }),
    prisma.equipment.findMany({
      where: { tenantId },
      select: { id: true, code: true, name: true },
      orderBy: { name: "asc" },
    }),
  ])
  return { items, equipments }
}

function parseDateRange(f: KpiFilter) {
  const { fromDate, toExclusiveDate } = kstDateRangeToUtcBounds(f.from, f.to)
  return { from: fromDate, toExclusive: toExclusiveDate }
}

function defaultKpiDateRange(): KpiFilter {
  return kstDefaultDateRange(30)
}

// ─── 1. 제조리드타임 ──────────────────────────────────────────────────────────
// 완료된 작업지시의 "실제 작업착수일 → 완료일" 기간.
//  - 완료일: 마지막 ProductionResult.endedAt (없으면 updatedAt 폴백 — updatedAt 은 다른 항목을 고쳐도 갱신되는 시스템 필드라 최후 수단)
//  - 착수일: 공정 작업시작(WorkOrderOperation.startedAt)·생산실적 시작(ProductionResult.startedAt) 중 가장 이른 값.
//    기록이 없으면 작업지시 등록일로 대신하고 기준(startBasis)을 표시한다. 등록일과 착수일은 의미가 다르다.
//  - 완료일이 시작보다 빠른(사후 입력·잘못된 시각 순서) 건은 음수로 표시하지 않고 평균에서 제외한다(excludedCount).

export type ManufacturingLeadTimeKpi = {
  avgDays: number | null
  orderCount: number
  /** 시각 순서가 맞지 않아 평균에서 제외한 완료 작업지시 수 */
  excludedCount: number
  rows: Array<{
    orderNo: string
    itemName: string
    createdAt: string
    /** 실제 착수일(없으면 등록일) */
    startedAt: string
    startBasis: "ACTUAL_START" | "REGISTERED"
    completedAt: string
    leadTimeDays: number
  }>
}

async function fetchManufacturingLeadTime(
  tenantId: string,
  f: KpiFilter
): Promise<ManufacturingLeadTimeKpi> {
  const { from, toExclusive } = parseDateRange(f)

  const orders = await prisma.workOrder.findMany({
    where: {
      tenantId,
      status: "COMPLETED",
      ...(f.itemId && { itemId: f.itemId }),
    },
    select: {
      orderNo: true,
      createdAt: true,
      updatedAt: true,
      item: { select: { name: true } },
      operations: {
        select: {
          startedAt: true,
          productionResults: { select: { startedAt: true, endedAt: true } },
        },
      },
    },
  })

  let excludedCount = 0
  const valid: Array<{
    orderNo: string
    itemName: string
    createdAt: Date
    startedAt: Date
    startBasis: "ACTUAL_START" | "REGISTERED"
    completedAt: Date
    leadTimeDays: number
  }> = []
  for (const wo of orders) {
    const results = wo.operations.flatMap((op) => op.productionResults)
    const endTimes = results.map((pr) => pr.endedAt).filter((d): d is Date => d != null)
    const completedAt = endTimes.length > 0 ? new Date(Math.max(...endTimes.map((d) => d.getTime()))) : wo.updatedAt
    if (completedAt < from || completedAt >= toExclusive) continue
    const actualStartAt = earliestActualStart([...wo.operations.map((op) => op.startedAt), ...results.map((pr) => pr.startedAt)])
    const lt = computeManufacturingLeadTime({ registeredAt: wo.createdAt, actualStartAt, completedAt })
    if (!lt.valid) {
      excludedCount += 1
      continue
    }
    valid.push({ orderNo: wo.orderNo, itemName: wo.item.name, createdAt: wo.createdAt, startedAt: lt.startAt, startBasis: lt.basis, completedAt, leadTimeDays: lt.days })
  }

  const rows = valid
    .sort((a, b) => b.completedAt.getTime() - a.completedAt.getTime())
    .slice(0, 20)
    .map((r) => ({
      orderNo: r.orderNo,
      itemName: r.itemName,
      createdAt: r.createdAt.toISOString(),
      startedAt: r.startedAt.toISOString(),
      startBasis: r.startBasis,
      completedAt: r.completedAt.toISOString(),
      leadTimeDays: r.leadTimeDays,
    }))

  const avgDays =
    valid.length > 0 ? Math.round((valid.reduce((sum, r) => sum + r.leadTimeDays, 0) / valid.length) * 10) / 10 : null

  return { avgDays, orderCount: valid.length, excludedCount, rows }
}

// ─── 2. 품질불량률 ────────────────────────────────────────────────────────────

export type DefectRateKpi = {
  defectRate: number | null // 0–1
  inspectedQty: number
  defectQty: number
  inspectionCount: number
  topDefects: Array<{ name: string; qty: number; pct: number }>
}

async function fetchDefectRate(
  tenantId: string,
  f: KpiFilter
): Promise<DefectRateKpi> {
  const { from, toExclusive } = parseDateRange(f)

  const inspections = await prisma.qualityInspection.findMany({
    where: {
      inspectedAt: { gte: from, lt: toExclusive },
      workOrderOperation: {
        workOrder: { tenantId, ...(f.itemId && { itemId: f.itemId }) },
      },
    },
    select: {
      inspectedQty: true,
      defectRecords: {
        select: {
          qty: true,
          defectCode: { select: { name: true } },
        },
      },
    },
  })

  let inspectedQty = 0
  let defectQty = 0
  const typeMap = new Map<string, number>()

  for (const insp of inspections) {
    inspectedQty += Number(insp.inspectedQty)
    for (const dr of insp.defectRecords) {
      const q = Number(dr.qty)
      defectQty += q
      typeMap.set(dr.defectCode.name, (typeMap.get(dr.defectCode.name) ?? 0) + q)
    }
  }

  const defectRate = inspectedQty > 0 ? defectQty / inspectedQty : null

  const topDefects = Array.from(typeMap.entries())
    .sort((a, b) => b[1] - a[1])
    .slice(0, 5)
    .map(([name, qty]) => ({
      name,
      qty,
      pct: defectQty > 0 ? Math.round((qty / defectQty) * 1000) / 10 : 0,
    }))

  return { defectRate, inspectedQty, defectQty, inspectionCount: inspections.length, topDefects }
}

// ─── 3. 작업공수 ──────────────────────────────────────────────────────────────
// ProductionResult의 startedAt/endedAt 기반 실제 작업 시간 합산

export type LaborEffortKpi = {
  totalHours: number | null
  resultCount: number
  rows: Array<{ date: string; hours: number; goodQty: number }>
}

async function fetchLaborEffort(
  tenantId: string,
  f: KpiFilter
): Promise<LaborEffortKpi> {
  const { from, toExclusive } = parseDateRange(f)

  const results = await prisma.productionResult.findMany({
    where: {
      startedAt: { gte: from, lt: toExclusive },
      endedAt: { not: null },
      workOrderOperation: {
        workOrder: { tenantId, ...(f.itemId && { itemId: f.itemId }) },
      },
      ...actualProductionEquipmentWhere(f.equipmentIds),
    },
    select: { startedAt: true, endedAt: true, goodQty: true },
  })

  const dayMap = new Map<string, { hours: number; goodQty: number }>()
  let totalHours = 0

  for (const r of results) {
    if (!r.startedAt || !r.endedAt) continue
    const h = (r.endedAt.getTime() - r.startedAt.getTime()) / 3_600_000
    totalHours += h
    const date = toKstDateKey(r.startedAt)
    const e = dayMap.get(date) ?? { hours: 0, goodQty: 0 }
    e.hours += h
    e.goodQty += Number(r.goodQty)
    dayMap.set(date, e)
  }

  const rows = Array.from(dayMap.entries())
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([date, v]) => ({
      date,
      hours: Math.round(v.hours * 10) / 10,
      goodQty: Math.round(v.goodQty),
    }))

  return {
    totalHours: results.length > 0 ? Math.round(totalHours * 10) / 10 : null,
    resultCount: results.length,
    rows,
  }
}

// ─── 4. 수주/납품리드타임 ─────────────────────────────────────────────────────
// 납품 완료 건의 수주일 → 납품일 기간

export type DeliveryLeadTimeKpi = {
  avgDays: number | null
  count: number
  rows: Array<{
    shipmentNo: string
    orderDate: string
    deliveredDate: string
    leadTimeDays: number
  }>
}

async function fetchDeliveryLeadTime(
  tenantId: string,
  f: KpiFilter
): Promise<DeliveryLeadTimeKpi> {
  const { from, toExclusive } = parseDateRange(f)

  const shipments = await prisma.shipmentOrder.findMany({
    where: {
      tenantId,
      status: "DELIVERED",
      deliveredDate: { gte: from, lt: toExclusive },
    },
    select: {
      shipmentNo: true,
      deliveredDate: true,
      salesOrder: { select: { orderDate: true } },
    },
    orderBy: { deliveredDate: "desc" },
    take: 20,
  })

  const rows = shipments
    .filter((s): s is typeof s & { deliveredDate: Date } => s.deliveredDate != null)
    .map((s) => ({
      shipmentNo: s.shipmentNo,
      orderDate: s.salesOrder.orderDate.toISOString(),
      deliveredDate: s.deliveredDate.toISOString(),
      leadTimeDays:
        Math.round(
          ((s.deliveredDate.getTime() - s.salesOrder.orderDate.getTime()) / 86_400_000) * 10
        ) / 10,
    }))

  const avgDays =
    rows.length > 0
      ? Math.round((rows.reduce((s, r) => s + r.leadTimeDays, 0) / rows.length) * 10) / 10
      : null

  return { avgDays, count: rows.length, rows }
}

// ─── 5. 전력사용량 ────────────────────────────────────────────────────────────
// 전력 전용 태그/테이블 없음 — 연동 필요

export type PowerUsageKpi = {
  available: boolean
  reason: string
}

// ─── 6. UPH (Units Per Hour) ─────────────────────────────────────────────────
// UPH = 양품수량 ÷ 작업시간(분) × 60  (계산 규칙·제외 규칙은 lib/kpi/kpi-calc.ts)
//  - 작업시간 = 저장된 실적의 작업시작 ~ 실적 등록(endedAt), 0분 이하·시각 없음은 UPH 분자·분모에서 제외(생산수량 합계에는 포함)
//  - 외주 검사로 만들어진 실적(외주 발주 품목에 연결된 공정)은 사내 작업시간이 아니므로 UPH 에서 제외한다.
//  - 재작업 종결은 실적(ProductionResult)을 만들지 않으므로 재작업 양품이 이중으로 집계되지 않는다.
//  - 조회 기간·날짜는 실적 등록일(endedAt) 기준 KST. 설비 필터는 실적 귀속 설비 기준.

export type UphKpi = {
  avgUph: number | null
  totalGoodQty: number // 조회 기간 전체 양품수
  uphGoodQty: number // UPH 계산에 쓰인 양품수(작업시간이 확인된 실적만)
  totalMinutes: number // UPH 계산에 쓰인 작업시간(분)
  totalHours: number // totalMinutes / 60 (표시 호환용)
  excludedResultCount: number // 작업시간 미확인/0분으로 제외된 실적 수
  rows: Array<{
    date: string
    itemId: string
    itemCode: string
    itemName: string
    goodQty: number
    minutes: number
    hours: number
    uph: number | null
  }>
}

async function fetchUph(tenantId: string, f: KpiFilter): Promise<UphKpi> {
  const { from, toExclusive } = parseDateRange(f)

  const results = await prisma.productionResult.findMany({
    where: {
      endedAt: { gte: from, lt: toExclusive },
      workOrderOperation: {
        workOrder: { tenantId, ...(f.itemId && { itemId: f.itemId }) },
      },
      ...actualProductionEquipmentWhere(f.equipmentIds),
    },
    select: {
      workOrderOperationId: true,
      startedAt: true,
      endedAt: true,
      goodQty: true,
      workOrderOperation: {
        select: { workOrder: { select: { item: { select: { id: true, code: true, name: true } } } } },
      },
    },
  })

  const outsourcedOperationIds = new Set(
    (
      await prisma.purchaseOrderItem.findMany({
        where: { workOrderOperationId: { in: Array.from(new Set(results.map((r) => r.workOrderOperationId))) } },
        select: { workOrderOperationId: true },
      })
    )
      .map((row) => row.workOrderOperationId)
      .filter((id): id is string => !!id)
  )

  const agg = aggregateUph(
    results
      .filter((r) => !outsourcedOperationIds.has(r.workOrderOperationId))
      .map((r) => {
        const item = r.workOrderOperation.workOrder.item
        return { startedAt: r.startedAt, endedAt: r.endedAt, goodQty: Number(r.goodQty), itemId: item.id, itemCode: item.code, itemName: item.name }
      })
  )

  return {
    avgUph: agg.avgUph,
    totalGoodQty: agg.totalGoodQty,
    uphGoodQty: agg.uphGoodQty,
    totalMinutes: agg.totalMinutes,
    totalHours: Math.round((agg.totalMinutes / 60) * 10) / 10,
    excludedResultCount: agg.excludedResultCount,
    rows: agg.rows.map((r) => ({ ...r, hours: Math.round((r.minutes / 60) * 10) / 10 })),
  }
}

// ─── 7. 설비가동률 ────────────────────────────────────────────────────────────
// EquipmentEvent RUN 이벤트 기간의 합 / 조회 기간 전체

export type EquipmentAvailabilityKpi = {
  avgRate: number | null // 0–1
  equipmentCount: number
  rows: Array<{
    code: string
    name: string
    runMinutes: number
    rate: number | null
  }>
}

async function fetchEquipmentAvailability(
  tenantId: string,
  f: KpiFilter
): Promise<EquipmentAvailabilityKpi> {
  const { from, toExclusive } = parseDateRange(f)
  const totalMinutes = (toExclusive.getTime() - from.getTime()) / 60_000

  const equipments = await prisma.equipment.findMany({
    where: {
      tenantId,
      status: "ACTIVE",
      ...(f.equipmentIds?.length && { id: { in: f.equipmentIds } }),
    },
    select: {
      code: true,
      name: true,
      events: {
        where: {
          eventType: "RUN",
          startedAt: { gte: from, lt: toExclusive },
        },
        select: { startedAt: true, endedAt: true, duration: true },
      },
    },
    orderBy: { code: "asc" },
  })

  if (equipments.length === 0) {
    return { avgRate: null, equipmentCount: 0, rows: [] }
  }

  const rows = equipments.map((eq) => {
    const runMinutes = eq.events.reduce((sum, ev) => {
      if (ev.duration != null) return sum + ev.duration / 60
      if (ev.startedAt && ev.endedAt)
        return sum + (ev.endedAt.getTime() - ev.startedAt.getTime()) / 60_000
      return sum
    }, 0)
    return {
      code: eq.code,
      name: eq.name,
      runMinutes: Math.round(runMinutes),
      rate: totalMinutes > 0 ? runMinutes / totalMinutes : null,
    }
  })

  const withEvents = rows.filter((r) => r.runMinutes > 0)
  const avgRate =
    withEvents.length > 0
      ? withEvents.reduce((s, r) => s + (r.rate ?? 0), 0) / withEvents.length
      : null

  return { avgRate, equipmentCount: equipments.length, rows }
}

// ─── 전체 KPI 집계 ────────────────────────────────────────────────────────────

export type KpiDashboardData = {
  filter: KpiFilter
  manufacturingLeadTime: ManufacturingLeadTimeKpi
  defectRate: DefectRateKpi
  laborEffort: LaborEffortKpi
  deliveryLeadTime: DeliveryLeadTimeKpi
  powerUsage: PowerUsageKpi
  uph: UphKpi
  equipmentAvailability: EquipmentAvailabilityKpi
}

export async function getKpiDashboardData(
  filterOverride?: Partial<KpiFilter>
): Promise<KpiDashboardData> {
  await requireResourceReadAccess("DASHBOARD")
  const tenantId = await getTenantId()
  const defaults = defaultKpiDateRange()
  const filter: KpiFilter = {
    from: filterOverride?.from ?? defaults.from,
    to: filterOverride?.to ?? defaults.to,
    itemId: filterOverride?.itemId,
    equipmentIds: filterOverride?.equipmentIds,
  }

  const [mlt, dr, le, dlt, uph, ea] = await Promise.all([
    fetchManufacturingLeadTime(tenantId, filter),
    fetchDefectRate(tenantId, filter),
    fetchLaborEffort(tenantId, filter),
    fetchDeliveryLeadTime(tenantId, filter),
    fetchUph(tenantId, filter),
    fetchEquipmentAvailability(tenantId, filter),
  ])

  return {
    filter,
    manufacturingLeadTime: mlt,
    defectRate: dr,
    laborEffort: le,
    deliveryLeadTime: dlt,
    powerUsage: { available: false, reason: "전력 데이터 연동 필요" },
    uph,
    equipmentAvailability: ea,
  }
}
