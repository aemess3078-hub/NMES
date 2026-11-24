/**
 * 자재입고 수량 검증 (A-07). 'use server' 없음. 모든 비교는 10^-6 정수 연산이다.
 * 오차 허용(예전 0.001)을 두지 않는다: 합격+불합격은 입고수량과 정확히 같아야 한다.
 */
import { QuantityFormatError, ZERO_QTY, formatScaledQty, toScaledQty } from "@/lib/quantity-scale"
import { UserError } from "@/lib/errors/user-error"

export type ReceivingQuantityInput = {
  receivedQty: unknown
  acceptedQty: unknown
  rejectedQty: unknown
}

export type ScaledReceivingQuantities = { received: bigint; accepted: bigint; rejected: bigint }

/** 형식·부호·합계 검증. 잔량 검증은 잠금 안에서 validateAgainstRemaining 으로 한다. */
export function validateReceivingQuantities(input: ReceivingQuantityInput): ScaledReceivingQuantities {
  let received: bigint
  let accepted: bigint
  let rejected: bigint
  try {
    received = toScaledQty(input.receivedQty, "입고수량")
    accepted = toScaledQty(input.acceptedQty, "합격수량")
    rejected = toScaledQty(input.rejectedQty, "불합격수량")
  } catch (error) {
    if (error instanceof QuantityFormatError) throw new UserError(error.message, "QUANTITY_FORMAT")
    throw error
  }
  if (received <= ZERO_QTY) throw new UserError("입고수량은 0보다 커야 합니다.", "QUANTITY_RANGE")
  if (accepted < ZERO_QTY || rejected < ZERO_QTY) {
    throw new UserError("합격수량과 불합격수량은 0 이상이어야 합니다.", "QUANTITY_RANGE")
  }
  if (accepted + rejected !== received) {
    throw new UserError("합격수량과 불합격수량의 합은 금회 입고수량과 같아야 합니다.", "QUANTITY_SUM")
  }
  return { received, accepted, rejected }
}

/** 잠금 내 잔량 검증. orderedQty·receivedQty 는 DB 값(Prisma.Decimal 등). */
export function assertWithinRemaining(
  received: bigint,
  orderedQty: unknown,
  alreadyReceivedQty: unknown,
  uom: string,
): bigint {
  const remaining = toScaledQty(orderedQty, "발주수량") - toScaledQty(alreadyReceivedQty, "기입고수량")
  if (received > remaining) {
    throw new UserError(
      `입고수량은 잔여수량을 초과할 수 없습니다. 잔여수량: ${formatScaledQty(remaining < ZERO_QTY ? ZERO_QTY : remaining)} ${uom}`,
      "QUANTITY_OVER_REMAINING",
    )
  }
  return remaining
}
