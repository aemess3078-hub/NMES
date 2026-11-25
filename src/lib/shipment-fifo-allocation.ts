/**
 * LOT 미관리 완제품 출하 자동 배정 (D-2). 'use server' 없음, DB 접근 없음.
 *
 * LOT 미관리 품목은 사용자가 출하수량만 입력하고, 서버가 같은 창고의 적격 재고(일반 재고 + 적격 LOT 재고)에서
 * 입고일이 오래된 순(FIFO)으로 배정한다. 일반 재고(LOT 없음)와 LOT 재고는 서로 다른 잔고 행이므로 각각 한 번만 계산해
 * 중복 합산·누락이 없다. 같은 입고일이면 일반 재고 → LOT 번호 순.
 */
export type FifoCandidate = {
  /** 잔고 행 ID */
  balanceId: string
  /** null = LOT 없는 일반 재고 */
  lotId: string | null
  lotNo: string | null
  /** 기존 입고일(없으면 가장 오래된 것으로 취급) */
  inboundAt: Date | null
  /** 예약(PLANNED 출하)을 뺀 새로 예약 가능한 수량 */
  reservableQty: number
}

export type FifoAllocation = { balanceId: string; lotId: string | null; lotNo: string | null; qty: number }

const EPS = 1e-6

export function sortFifo(candidates: FifoCandidate[]): FifoCandidate[] {
  return [...candidates].sort((a, b) => {
    const at = a.inboundAt ? a.inboundAt.getTime() : 0
    const bt = b.inboundAt ? b.inboundAt.getTime() : 0
    if (at !== bt) return at - bt
    if ((a.lotId === null) !== (b.lotId === null)) return a.lotId === null ? -1 : 1
    return (a.lotNo ?? "").localeCompare(b.lotNo ?? "")
  })
}

/** 필요 수량을 FIFO 로 배정한다. 재고가 모자라면 부족 수량(shortage)을 돌려 주고 배정은 가능한 만큼만 담는다. */
export function allocateFifo(candidates: FifoCandidate[], requiredQty: number): { allocations: FifoAllocation[]; shortage: number; availableQty: number } {
  let remaining = requiredQty
  const allocations: FifoAllocation[] = []
  let availableQty = 0
  for (const candidate of sortFifo(candidates)) {
    if (candidate.reservableQty <= EPS) continue
    availableQty += candidate.reservableQty
    if (remaining <= EPS) continue
    const take = Math.min(candidate.reservableQty, remaining)
    allocations.push({ balanceId: candidate.balanceId, lotId: candidate.lotId, lotNo: candidate.lotNo, qty: take })
    remaining -= take
  }
  return { allocations, shortage: remaining > EPS ? remaining : 0, availableQty }
}
