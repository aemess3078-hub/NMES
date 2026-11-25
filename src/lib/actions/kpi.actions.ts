"use server"


import { requireResourceReadAccess } from "@/lib/auth/role-permissions"
import { prisma } from "@/lib/db/prisma"
import { getTenantId } from "@/lib/auth"
import { actualProductionEquipmentWhere } from "@/lib/equipment-result-attribution"
import { kstDateRangeToUtcBounds, kstDefaultDateRange, toKstDateKey } from "@/lib/date/kst"
import { aggregateUph, computeManufacturingLeadTime, earliestActualStart } from "@/lib/kpi/kpi-calc"
import { parseDateRange, defaultKpiDateRange, fetchManufacturingLeadTime, fetchDefectRate, fetchLaborEffort, fetchDeliveryLeadTime, fetchUph, fetchEquipmentAvailability, type KpiFilter, type KpiFilterOptions, type ManufacturingLeadTimeKpi, type DefectRateKpi, type LaborEffortKpi, type DeliveryLeadTimeKpi, type PowerUsageKpi, type UphKpi, type EquipmentAvailabilityKpi, type KpiDashboardData } from "./kpi.internal"
export type { KpiFilter, KpiFilterOptions, ManufacturingLeadTimeKpi, DefectRateKpi, LaborEffortKpi, DeliveryLeadTimeKpi, PowerUsageKpi, UphKpi, EquipmentAvailabilityKpi, KpiDashboardData } from "./kpi.internal"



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
