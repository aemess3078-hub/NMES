/**
 * 불량통계 순수 집계 (A-16). 'use server' 없음, DB 접근 없음.
 *
 * 집계 단위는 QualityInspection + DefectRecord 이다. 검사기준(InspectionSpec)을 거치지 않으므로
 * 검사기준 없이 등록된 불량(A-01, inspectionSpecId = null)도 그대로 포함된다.
 * 측정값(InspectionMeasurement)은 이 집계에 쓰지 않는다 — SPC 측정 집계와 섞이지 않는다.
 */
import { toKstDateKey } from "@/lib/date/kst"
import type {
  DefectStatsByItem,
  DefectStatsByOperation,
  DefectStatsByType,
  DefectStatsDailyPoint,
  DefectStatsResult,
  DefectStatsRow,
} from "@/lib/actions/defect-stats.actions"

export type DefectStatsInspectionInput = {
  id: string
  inspectedAt: Date
  stage: DefectStatsRow["stage"]
  result: DefectStatsRow["result"]
  inspectedQty: unknown
  inspector: { name: string }
  workOrderOperation: {
    workOrder: {
      orderNo: string
      manufacturingNo: string | null
      item: { id: string; code: string; name: string }
    }
    routingOperation: { id: string; name: string; seq: number }
  }
  defectRecords: Array<{
    qty: unknown
    defectCode: { id: string; code: string; name: string; defectCategory: DefectStatsByType["category"] }
  }>
}

export function aggregateDefectStats(inspections: DefectStatsInspectionInput[], truncated: boolean): DefectStatsResult {
  let inspectedQtySum = 0
  let passQtySum = 0
  let failQtySum = 0
  let defectQtySum = 0

  const dailyMap = new Map<string, { inspectedQty: number; defectQty: number }>()
  const byTypeMap = new Map<string, { defectCodeId: string; code: string; name: string; category: DefectStatsByType["category"]; qty: number }>()
  const byItemMap = new Map<string, { itemId: string; code: string; name: string; inspectedQty: number; defectQty: number }>()
  const byOperationMap = new Map<string, { routingOperationId: string; routingOperationName: string; seq: number; inspectedQty: number; defectQty: number }>()
  const rows: DefectStatsRow[] = []

  for (const insp of inspections) {
    const inspectedQty = Number(insp.inspectedQty)
    const defectQty = insp.defectRecords.reduce((sum, dr) => sum + Number(dr.qty), 0)

    inspectedQtySum += inspectedQty
    if (insp.result === "PASS") passQtySum += inspectedQty
    if (insp.result === "FAIL") failQtySum += inspectedQty
    defectQtySum += defectQty

    const dateKey = toKstDateKey(insp.inspectedAt)
    const dailyEntry = dailyMap.get(dateKey) ?? { inspectedQty: 0, defectQty: 0 }
    dailyEntry.inspectedQty += inspectedQty
    dailyEntry.defectQty += defectQty
    dailyMap.set(dateKey, dailyEntry)

    const item = insp.workOrderOperation.workOrder.item
    const itemEntry = byItemMap.get(item.id) ?? { itemId: item.id, code: item.code, name: item.name, inspectedQty: 0, defectQty: 0 }
    itemEntry.inspectedQty += inspectedQty
    itemEntry.defectQty += defectQty
    byItemMap.set(item.id, itemEntry)

    const op = insp.workOrderOperation.routingOperation
    const opEntry = byOperationMap.get(op.id) ?? { routingOperationId: op.id, routingOperationName: op.name, seq: op.seq, inspectedQty: 0, defectQty: 0 }
    opEntry.inspectedQty += inspectedQty
    opEntry.defectQty += defectQty
    byOperationMap.set(op.id, opEntry)

    for (const dr of insp.defectRecords) {
      const dc = dr.defectCode
      const typeEntry = byTypeMap.get(dc.id) ?? { defectCodeId: dc.id, code: dc.code, name: dc.name, category: dc.defectCategory, qty: 0 }
      typeEntry.qty += Number(dr.qty)
      byTypeMap.set(dc.id, typeEntry)
    }

    rows.push({
      id: insp.id,
      inspectedAt: insp.inspectedAt.toISOString(),
      manufacturingNo: insp.workOrderOperation.workOrder.manufacturingNo,
      orderNo: insp.workOrderOperation.workOrder.orderNo,
      itemCode: item.code,
      itemName: item.name,
      routingOperationName: op.name,
      routingOperationSeq: op.seq,
      stage: insp.stage,
      result: insp.result,
      inspectedQty,
      defectQty,
      defectLabels: insp.defectRecords.map((dr) => `[${dr.defectCode.code}] ${dr.defectCode.name}`),
      inspectorName: insp.inspector.name,
    })
  }

  const rate = (defect: number, inspected: number) => (inspected > 0 ? defect / inspected : 0)

  const daily: DefectStatsDailyPoint[] = Array.from(dailyMap.entries())
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([date, v]) => ({ date, inspectedQty: v.inspectedQty, defectQty: v.defectQty, defectRate: rate(v.defectQty, v.inspectedQty) }))

  const totalDefectForType = Array.from(byTypeMap.values()).reduce((s, t) => s + t.qty, 0)
  const byType: DefectStatsByType[] = Array.from(byTypeMap.values())
    .map((t) => ({ defectCodeId: t.defectCodeId, code: t.code, name: t.name, category: t.category, qty: t.qty, percentage: totalDefectForType > 0 ? t.qty / totalDefectForType : 0 }))
    .sort((a, b) => b.qty - a.qty)

  const byItem: DefectStatsByItem[] = Array.from(byItemMap.values())
    .map((it) => ({ itemId: it.itemId, code: it.code, name: it.name, inspectedQty: it.inspectedQty, defectQty: it.defectQty, defectRate: rate(it.defectQty, it.inspectedQty) }))
    .sort((a, b) => b.defectRate - a.defectRate)

  const byOperation: DefectStatsByOperation[] = Array.from(byOperationMap.values())
    .map((op) => ({ routingOperationId: op.routingOperationId, routingOperationName: op.routingOperationName, seq: op.seq, inspectedQty: op.inspectedQty, defectQty: op.defectQty, defectRate: rate(op.defectQty, op.inspectedQty) }))
    .sort((a, b) => a.seq - b.seq)

  return {
    summary: {
      inspectionCount: inspections.length,
      inspectedQty: inspectedQtySum,
      passQty: passQtySum,
      failQty: failQtySum,
      defectQty: defectQtySum,
      defectRate: rate(defectQtySum, inspectedQtySum),
    },
    daily,
    byType,
    byItem,
    byOperation,
    rows,
    truncated,
  }
}
