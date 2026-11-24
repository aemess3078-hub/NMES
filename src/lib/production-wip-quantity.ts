/**
 * 작업지시의 최종 양품·폐기 확정 수량 (R-1 보충생산, P3-1 재작업 회복 양품). 'use server' 없음, DB 접근 없음.
 *
 *  - 최종 양품(finalGood): 최종공정에 COMPLETED 로 도달한 root 재공 수량 합계. 최종공정 재작업 양품 복귀(MERGE)와
 *    중간공정 재작업 복귀 root 가 모두 여기 들어오므로 회복된 양품이 한 번만 반영된다. 재공 추적이 없는 작업지시는
 *    기존 방식(가장 높은 실적 공정의 양품 합계)을 쓴다. 중간공정 재작업 종결만으로는 최종 양품이 늘지 않는다.
 *  - 폐기 확정(scrapped): SCRAPPED 상태 재공 + 재작업 종결에서 기록한 SCRAP 이동(양품 복귀분이 있는 재작업 child 의 폐기분).
 *    재작업·보류·외주 진행 중인 수량은 폐기가 아니므로 포함하지 않는다(회복 가능 수량 제외).
 */
export type WipUnitForQuantity = {
  id: string
  qty: unknown
  status: string
  parentWipUnitId: string | null
  sourceProductionResultId: string | null
  workOrderOperationId: string
  movements: Array<{ movementType: string; sourceType: string | null; qty: unknown }>
}

export type OperationForQuantity = {
  id: string
  seq: number
  productionResults: Array<{ goodQty: unknown }>
}

const n = (v: unknown) => Number(v ?? 0)
const round6 = (v: number) => Math.round(v * 1e6) / 1e6

export function computeWorkOrderFinalGoodQty(operations: OperationForQuantity[], wipUnits: WipUnitForQuantity[]): number {
  const sorted = [...operations].sort((a, b) => a.seq - b.seq)
  const finalOp = sorted[sorted.length - 1]
  if (!finalOp) return 0
  const roots = wipUnits.filter((u) => u.parentWipUnitId == null && u.sourceProductionResultId == null)
  if (roots.length > 0) {
    const completed = roots
      .filter((u) => u.status === "COMPLETED" && u.workOrderOperationId === finalOp.id)
      .reduce((sum, u) => sum + n(u.qty), 0)
    if (completed > 0) return round6(completed)
  }
  // 재공 추적 없음 또는 최종공정 미완료: 가장 높은 실적 공정의 양품 합계(기존 진행 표시와 동일)
  const withResults = sorted.filter((op) => op.productionResults.length > 0)
  if (withResults.length === 0) return 0
  const latest = withResults[withResults.length - 1]
  return round6(latest.productionResults.reduce((sum, r) => sum + n(r.goodQty), 0))
}

export function computeWorkOrderScrappedQty(wipUnits: WipUnitForQuantity[]): number {
  let total = 0
  for (const unit of wipUnits) {
    if (unit.status === "SCRAPPED") {
      total += n(unit.qty)
      continue
    }
    // 재작업 종결에서 일부만 복귀(COMPLETED)한 child 의 폐기분은 SCRAP 이동으로만 남는다.
    if (unit.parentWipUnitId != null && unit.status === "COMPLETED") {
      total += unit.movements
        .filter((m) => m.movementType === "SCRAP" && m.sourceType === "ReworkCompletion")
        .reduce((sum, m) => sum + n(m.qty), 0)
    }
  }
  return round6(total)
}
