"use server"


import { prisma } from "@/lib/db/prisma"
import { getTenantId } from "@/lib/auth"
import { monitoringEligibleEquipmentWhere } from "@/lib/actions/equipment-monitoring.utils"
import { kstDateRangeToUtcBounds, kstDefaultDateRange, toKstDateKey } from "@/lib/date/kst"
import {
  actualProductionEquipmentWhere,
  resolveActualProductionEquipment,
} from "@/lib/equipment-result-attribution"
import { parseDateRange, defaultDateRange, fetchProductionStats, fetchErrorStats, fetchDowntimeStats, fetchWorkTimeStats, fetchAvailabilityStats, type EquipStatFilter, type ProductionStats, type ErrorStats, type DowntimeStats, type WorkTimeStats, type AvailabilityStats, type ErrorEventRow, type ErrorEventSummary, type ErrorEventAppliedFilter, type EquipmentOption, type EquipmentStatisticsData, type CapacityRow, type CapacityStats } from "./equipment-statistics.internal"
export type { EquipStatFilter, ProductionStats, ErrorStats, DowntimeStats, WorkTimeStats, AvailabilityStats, ErrorEventRow, ErrorEventSummary, ErrorEventAppliedFilter, EquipmentOption, EquipmentStatisticsData, CapacityRow, CapacityStats } from "./equipment-statistics.internal"


