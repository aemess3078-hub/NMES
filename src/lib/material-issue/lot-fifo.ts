/**
 * 자재출고 LOT FIFO 제안 (순수 계산, DB·'use server' 없음).
 *
 * 필요수량을 적격 LOT 의 입고일이 오래된 순으로 나눠 제안한다. 제안일 뿐이며 화면에 채워 줄 뿐 출고하지 않는다 —
 * 사용자가 LOT·수량을 바꿀 수 있고, 최종 확정 시 서버가 BOM 소속·LOT 적격성·LOT별 재고·전체 필요수량·누적 출고수량을 다시 검증한다.
 * 적격하지 않은 LOT(보류·격리·만료·소진)는 호출 전에 getLotStockByItems 가 이미 제외한다.
 */
import { allocateFifo } from "../shipment-fifo-allocation"

export type FifoLotOption = {
  lotId: string
  lotNo: string
  warehouseId: string
  qtyAvailable: number
  /** 기존 입고일(ISO). 없으면 가장 오래된 것으로 취급 */
  inboundAt: string | null
}

export type FifoLotSuggestion = {
  lots: Array<{ lotId: string; warehouseId: string; qty: number }>
  /** 가용재고가 모자라 채우지 못한 수량 */
  shortage: number
}

const round6 = (v: number) => Math.round(v * 1e6) / 1e6

export function suggestFifoLots(options: FifoLotOption[], requiredQty: number): FifoLotSuggestion {
  if (!Number.isFinite(requiredQty) || requiredQty <= 0) return { lots: [], shortage: 0 }
  const result = allocateFifo(
    options
      .filter((o) => o.qtyAvailable > 0)
      .map((o) => ({
        balanceId: `${o.lotId}:${o.warehouseId}`,
        lotId: o.lotId,
        lotNo: o.lotNo,
        inboundAt: o.inboundAt ? new Date(o.inboundAt) : null,
        reservableQty: o.qtyAvailable,
      })),
    requiredQty,
  )
  return {
    lots: result.allocations.map((a) => ({ lotId: a.lotId as string, warehouseId: a.balanceId.split(":")[1], qty: round6(a.qty) })),
    shortage: round6(result.shortage),
  }
}
