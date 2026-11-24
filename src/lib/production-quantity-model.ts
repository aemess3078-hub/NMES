/**
 * 생산유형·충당수량 모델 (D-01, B-20, H-24). 'use server' 없음, DB 접근 없음. 모든 수량은 10^-6 정수 연산이다.
 *
 * 용어
 *  - 계획수량(plannedQty): 생산계획에 올린 전체 수량.
 *  - 충당수량(allocatedQty): 그중 수주에 충당하기로 정한 수량(상한). 여유수량 = 계획수량 - 충당수량.
 *  - 생산 진행률 = 실제 양품 완료수량 ÷ 계획수량 (재고생산 포함, 불량·폐기 제외, 100% 상한)
 *  - 수주 충당률 = Σ min(양품 완료수량, 충당 상한) ÷ 수주수량 (재고생산·여유분·불량·취소계획 제외, 100% 상한)
 *  - 생산완료(충당 완료)와 출하완료(출하수량)는 별개다.
 *
 * 보충생산(R-1): 폐기 확정으로 회복할 수 없게 된 충당 부족수량(shortfall)은 "계획수량 - 충당수량 = 여유수량"이 먼저 흡수하고,
 *  남는 만큼만 부족수량이다(shortfall = clamp(폐기 확정 - 여유, 0, 충당수량)). 수주 충당 가능량 계산에는 최초 충당수량에서
 *  부족수량을 뺀 "유효 충당"을 쓴다. 최초 생산계획·충당수량 이력은 수정하지 않고, 부족분은 보충생산 계획(원본 연결)이 따로 채운다.
 *  재작업·보류·외주 진행 중인 수량은 폐기가 아니므로 부족수량에 들어가지 않는다.
 *
 * 미분류(kind = null) 기존 데이터: 수주 연결 행이면 계획수량 전체를 충당 상한으로 본다(보수적 — 새 의뢰가 초과 계획을 더 키우지 못하게).
 */
import { QuantityFormatError, ZERO_QTY, formatScaledQty, toScaledQty } from "./quantity-scale"
import { UserError } from "./errors/user-error"

export type ProductionKindValue = "ORDER" | "ORDER_EXTRA" | "STOCK"

export const PRODUCTION_KIND_LABEL: Record<ProductionKindValue, string> = {
  ORDER: "수주생산",
  ORDER_EXTRA: "수주+여유생산",
  STOCK: "재고생산",
}

export const MAX_EXTRA_REASON_LENGTH = 200

export type PlanItemQuantityInput = {
  id: string
  kind: ProductionKindValue | null
  salesOrderItemId: string | null
  plannedQty: unknown
  allocatedQty: unknown | null
  /** 취소된 계획의 품목이면 true — 모든 집계에서 제외한다 */
  cancelled: boolean
  /** 이 계획 품목에 연결된(취소되지 않은) 작업지시들의 양품 완료수량 합계 */
  producedGoodQty: unknown
  /** 폐기 확정 수량(재작업·보류·외주 진행 중인 수량 제외). 생략하면 0 */
  scrappedQty?: unknown
}

const ZERO = ZERO_QTY

function scaled(value: unknown, label: string): bigint {
  try {
    return toScaledQty(value ?? 0, label)
  } catch (error) {
    if (error instanceof QuantityFormatError) throw new UserError(error.message, "QUANTITY_FORMAT")
    throw error
  }
}

function minOf(a: bigint, b: bigint): bigint { return a < b ? a : b }
function maxOf(a: bigint, b: bigint): bigint { return a > b ? a : b }
function toNumber(value: bigint): number { return Number(formatScaledQty(value)) }

/** 계획 품목이 수주에 충당하는 상한(10^-6 정수). 재고생산·취소는 0. */
export function allocationCap(item: Pick<PlanItemQuantityInput, "kind" | "salesOrderItemId" | "plannedQty" | "allocatedQty" | "cancelled">): bigint {
  if (item.cancelled) return ZERO
  if (item.kind === "STOCK" || !item.salesOrderItemId) return ZERO
  if (item.kind === null) return scaled(item.plannedQty, "계획수량")
  return scaled(item.allocatedQty, "충당수량")
}

/** 폐기 확정으로 회복할 수 없게 된 충당 부족수량. 여유수량이 먼저 흡수한다. */
export function unrecoveredShortfall(item: Pick<PlanItemQuantityInput, "kind" | "salesOrderItemId" | "plannedQty" | "allocatedQty" | "cancelled" | "scrappedQty">): bigint {
  const cap = allocationCap(item)
  if (cap <= ZERO) return ZERO
  const planned = scaled(item.plannedQty, "계획수량")
  const extra = maxOf(ZERO, planned - cap)
  const scrapped = maxOf(ZERO, scaled(item.scrappedQty ?? 0, "폐기수량"))
  return minOf(cap, maxOf(ZERO, scrapped - extra))
}

/** 수주 충당 가능량 계산용 유효 충당 = 충당수량 - 부족수량(보충생산이 채울 몫은 새 계획이 가진다). */
export function effectiveAllocationCap(item: Pick<PlanItemQuantityInput, "kind" | "salesOrderItemId" | "plannedQty" | "allocatedQty" | "cancelled" | "scrappedQty">): bigint {
  return allocationCap(item) - unrecoveredShortfall(item)
}

export type PlanItemQuantities = {
  id: string
  plannedQty: number
  allocatedQty: number
  extraQty: number
  producedQty: number
  /** 이 수주에 실제로 충당된 완료수량(양품 ∧ 충당 상한 이내) */
  allocatedCompletedQty: number
  /** 충당 상한을 넘어 생산된 양품(여유·재고로 남는 수량) */
  surplusProducedQty: number
  productionProgressRate: number
}

export function summarizePlanItem(item: PlanItemQuantityInput): PlanItemQuantities {
  const planned = scaled(item.plannedQty, "계획수량")
  const cap = allocationCap(item)
  const produced = item.cancelled ? ZERO : maxOf(ZERO, scaled(item.producedGoodQty, "완료수량"))
  const allocatedCompleted = minOf(produced, cap)
  const surplus = produced - allocatedCompleted
  const progress = planned > ZERO ? Math.min(1, Number(produced) / Number(planned)) : 0
  return {
    id: item.id,
    plannedQty: toNumber(planned),
    allocatedQty: toNumber(cap),
    extraQty: toNumber(maxOf(ZERO, planned - cap)),
    producedQty: toNumber(produced),
    allocatedCompletedQty: toNumber(allocatedCompleted),
    surplusProducedQty: toNumber(surplus),
    productionProgressRate: progress,
  }
}

export type OrderItemQuantities = {
  orderedQty: number
  /** 취소되지 않은 계획 품목이 수주에 충당하기로 한 수량 합계(폐기 확정으로 회복 불가한 부족분은 뺀 유효 충당) */
  allocatedPlanQty: number
  /** 폐기 확정으로 회복 불가능해진 충당 부족수량 합계(보충생산 계획이 채울 몫 포함) */
  unrecoveredShortfallQty: number
  /** 아직 생산의뢰·충당 계획에 올리지 않은 수주 잔량(0 이상) */
  remainingRequestableQty: number
  plannedQty: number
  extraQty: number
  producedQty: number
  allocatedCompletedQty: number
  /** 생산 진행률(0~1): 양품 완료 ÷ 계획 */
  productionProgressRate: number
  /** 수주 충당률(0~1): 충당 완료 ÷ 수주수량 */
  fulfillmentRate: number
  shippedQty: number
  shipmentRate: number
  productionCompleted: boolean
  shipmentCompleted: boolean
}

export function summarizeOrderItem(input: { orderedQty: unknown; shippedQty: unknown; planItems: PlanItemQuantityInput[] }): OrderItemQuantities {
  const ordered = scaled(input.orderedQty, "수주수량")
  const shipped = scaled(input.shippedQty, "출하수량")
  const seen = new Set<string>()
  let allocatedPlan = ZERO
  let shortfallTotal = ZERO
  let planned = ZERO
  let extra = ZERO
  let produced = ZERO
  let allocatedCompleted = ZERO
  for (const item of input.planItems) {
    if (seen.has(item.id)) continue // 같은 계획 품목을 두 번 세지 않는다
    seen.add(item.id)
    if (item.cancelled) continue
    const row = summarizePlanItem(item)
    allocatedPlan += effectiveAllocationCap(item)
    shortfallTotal += unrecoveredShortfall(item)
    planned += scaled(row.plannedQty, "계획수량")
    extra += scaled(row.extraQty, "여유수량")
    produced += scaled(row.producedQty, "완료수량")
    allocatedCompleted += scaled(row.allocatedCompletedQty, "충당완료수량")
  }
  // 여러 계획의 충당 합계가 수주수량을 넘는 기존(미분류) 데이터라도 충당 완료는 수주수량을 넘지 않는다.
  const completedCapped = minOf(allocatedCompleted, ordered)
  const rate = (part: bigint, whole: bigint) => (whole > ZERO ? Math.min(1, Number(part) / Number(whole)) : 0)
  return {
    orderedQty: toNumber(ordered),
    allocatedPlanQty: toNumber(allocatedPlan),
    unrecoveredShortfallQty: toNumber(shortfallTotal),
    remainingRequestableQty: toNumber(maxOf(ZERO, ordered - allocatedPlan)),
    plannedQty: toNumber(planned),
    extraQty: toNumber(extra),
    producedQty: toNumber(produced),
    allocatedCompletedQty: toNumber(completedCapped),
    productionProgressRate: rate(produced, planned),
    fulfillmentRate: rate(completedCapped, ordered),
    shippedQty: toNumber(shipped),
    shipmentRate: rate(shipped, ordered),
    productionCompleted: ordered > ZERO && completedCapped >= ordered,
    shipmentCompleted: ordered > ZERO && shipped >= ordered,
  }
}

// ─── 입력 검증·분류 ──────────────────────────────────────────────────────────

export type ClassifiedPlanItemQuantities = {
  kind: ProductionKindValue
  plannedQty: bigint
  allocatedQty: bigint
  extraReason: string | null
}

export function normalizeExtraReason(reason: unknown): string | null {
  if (reason === undefined || reason === null) return null
  if (typeof reason !== "string") throw new UserError("여유 생산 사유가 올바르지 않습니다.", "EXTRA_REASON_INVALID")
  const trimmed = reason.trim()
  if (trimmed.length > MAX_EXTRA_REASON_LENGTH) {
    throw new UserError(`여유 생산 사유는 ${MAX_EXTRA_REASON_LENGTH}자 이하로 입력해 주세요.`, "EXTRA_REASON_TOO_LONG")
  }
  return trimmed.length > 0 ? trimmed : null
}

/**
 * 수주 연결 여부·충당수량·여유수량으로 생산유형을 정한다.
 *  - 수주 연결 없음: 재고생산(충당 0, 여유 불가)
 *  - 수주 연결: 충당수량 > 0 필수, 여유수량 > 0 이면 사유 필수 → 수주+여유생산, 아니면 수주생산
 */
export function classifyProduction(input: {
  hasOrderLink: boolean
  allocatedQty: unknown
  extraQty?: unknown
  extraReason?: unknown
  plannedQty?: unknown
}): ClassifiedPlanItemQuantities {
  if (!input.hasOrderLink) {
    const planned = scaled(input.plannedQty ?? input.allocatedQty, "계획수량")
    if (planned <= ZERO) throw new UserError("계획수량은 0보다 커야 합니다.", "QUANTITY_RANGE")
    if (input.extraQty !== undefined && scaled(input.extraQty, "여유수량") !== ZERO) {
      throw new UserError("수주와 연결되지 않은 재고생산에는 여유수량을 따로 지정할 수 없습니다.", "EXTRA_WITHOUT_ORDER")
    }
    return { kind: "STOCK", plannedQty: planned, allocatedQty: ZERO, extraReason: null }
  }
  const allocated = scaled(input.allocatedQty, "충당수량")
  if (allocated <= ZERO) throw new UserError("수주 충당수량은 0보다 커야 합니다.", "QUANTITY_RANGE")
  const extra = scaled(input.extraQty ?? 0, "여유수량")
  if (extra < ZERO) throw new UserError("여유수량은 0 이상이어야 합니다.", "QUANTITY_RANGE")
  const reason = normalizeExtraReason(input.extraReason)
  if (extra > ZERO && !reason) throw new UserError("여유 생산에는 사유를 입력해야 합니다.", "EXTRA_REASON_REQUIRED")
  if (extra === ZERO) return { kind: "ORDER", plannedQty: allocated, allocatedQty: allocated, extraReason: null }
  return { kind: "ORDER_EXTRA", plannedQty: allocated + extra, allocatedQty: allocated, extraReason: reason }
}

/** 새 충당수량이 수주 잔여 가능량(수주수량 - 다른 활성 계획의 충당 상한 합계)을 넘으면 거부한다. */
export function assertWithinOrderCapacity(input: {
  orderedQty: unknown
  otherAllocatedQty: bigint
  requestedAllocatedQty: bigint
  itemLabel?: string
}): bigint {
  const ordered = scaled(input.orderedQty, "수주수량")
  const remaining = ordered - input.otherAllocatedQty
  if (input.requestedAllocatedQty > remaining) {
    const label = input.itemLabel ? `[${input.itemLabel}] ` : ""
    throw new UserError(
      `${label}충당수량이 수주 잔여 생산 가능 수량을 초과합니다. 잔여: ${formatScaledQty(maxOf(ZERO, remaining))}`,
      "ALLOCATION_OVER_REMAINING",
    )
  }
  return remaining
}

/** 계획수량은 연결된 작업지시(취소 제외) 수량 합계 아래로 줄일 수 없다. */
export function assertPlannedQtyCoversWorkOrders(plannedQty: bigint, workOrders: Array<{ plannedQty: unknown; status: string }>): void {
  const assigned = workOrders
    .filter((wo) => wo.status !== "CANCELLED")
    .reduce((sum, wo) => sum + scaled(wo.plannedQty, "작업지시 수량"), ZERO)
  if (plannedQty < assigned) {
    throw new UserError(
      `계획수량은 이미 연결된 작업지시 수량(${formatScaledQty(assigned)})보다 작게 줄일 수 없습니다.`,
      "PLAN_BELOW_WORK_ORDERS",
    )
  }
}
