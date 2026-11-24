/**
 * 수량 정밀도(Decimal(18,6)) 정수 연산 (A-07). 'use server' 없음, DB 접근 없음.
 *
 * 부동소수점(0.1+0.2) 오차 없이 비교·합산하도록 값을 10^-6 단위 정수(bigint)로 바꿔 계산한다.
 * NaN/Infinity/지수 표기/음수/소수점 6자리 초과/정수부 12자리 초과 입력은 거부한다.
 */
export const QTY_SCALE_DIGITS = 6
const SCALE_MULTIPLIER = BigInt(1_000_000)
const MAX_INTEGER_DIGITS = 12
const ZERO = BigInt(0)

export class QuantityFormatError extends Error {
  constructor(message: string) {
    super(message)
    this.name = "QuantityFormatError"
    Object.setPrototypeOf(this, QuantityFormatError.prototype)
  }
}

type DecimalLike = { toFixed: (digits?: number) => string }

function isDecimalLike(value: unknown): value is DecimalLike {
  return typeof value === "object" && value !== null && typeof (value as DecimalLike).toFixed === "function"
}

/** 입력(문자열·숫자·Prisma.Decimal)을 10^-6 단위 정수로 변환한다. */
export function toScaledQty(value: unknown, label = "수량"): bigint {
  let text: string
  if (typeof value === "number") {
    if (!Number.isFinite(value)) throw new QuantityFormatError(`${label}은 유한한 숫자여야 합니다.`)
    // 화면에서 계산된 부동소수점 값(0.19999999999999998 등)은 6자리로 맞춘다. 6자리로 표현할 수 없는 큰 오차는 거부한다.
    const fixed = value.toFixed(QTY_SCALE_DIGITS)
    if (Math.abs(Number(fixed) - value) > 1e-9) {
      throw new QuantityFormatError(`${label}은 소수점 ${QTY_SCALE_DIGITS}자리까지만 입력할 수 있습니다.`)
    }
    text = fixed
  } else if (typeof value === "string") {
    text = value.trim()
  } else if (isDecimalLike(value)) {
    text = value.toFixed(QTY_SCALE_DIGITS)
  } else {
    throw new QuantityFormatError(`${label}이 올바르지 않습니다.`)
  }

  if (!/^-?\d+(\.\d+)?$/.test(text)) {
    throw new QuantityFormatError(`${label}은 숫자여야 합니다.`)
  }
  const negative = text.startsWith("-")
  const [integerPart, decimalPart = ""] = (negative ? text.slice(1) : text).split(".")
  if (decimalPart.length > QTY_SCALE_DIGITS) {
    throw new QuantityFormatError(`${label}은 소수점 ${QTY_SCALE_DIGITS}자리까지만 입력할 수 있습니다.`)
  }
  if (integerPart.replace(/^0+(?=\d)/, "").length > MAX_INTEGER_DIGITS) {
    throw new QuantityFormatError(`${label}이 너무 큽니다.`)
  }
  const scaled = BigInt(integerPart) * SCALE_MULTIPLIER + BigInt(decimalPart.padEnd(QTY_SCALE_DIGITS, "0"))
  return negative ? -scaled : scaled
}

export function formatScaledQty(value: bigint): string {
  const negative = value < ZERO
  const absolute = negative ? -value : value
  const integerPart = absolute / SCALE_MULTIPLIER
  const decimalPart = (absolute % SCALE_MULTIPLIER).toString().padStart(QTY_SCALE_DIGITS, "0").replace(/0+$/, "")
  return `${negative ? "-" : ""}${integerPart.toString()}${decimalPart ? `.${decimalPart}` : ""}`
}

export const ZERO_QTY = ZERO

// ─── 숫자(number) 반환 편의 함수 (Phase 3: POP 잔량·재공 계산 공용, 대원 quantity-scale 와 동일 의미) ───

function toScaledOrNull(value: unknown): bigint | null {
  try {
    return toScaledQty(value)
  } catch {
    return null
  }
}

function scaledToNumber(value: bigint): number {
  return Number(formatScaledQty(value))
}

/** a - b (정확). 한쪽이라도 올바른 수량이 아니면 null */
export function subtractQuantities(a: unknown, b: unknown): number | null {
  const x = toScaledOrNull(a)
  const y = toScaledOrNull(b)
  return x === null || y === null ? null : scaledToNumber(x - y)
}

/** a + b (정확). 한쪽이라도 올바른 수량이 아니면 null */
export function addQuantities(a: unknown, b: unknown): number | null {
  const x = toScaledOrNull(a)
  const y = toScaledOrNull(b)
  return x === null || y === null ? null : scaledToNumber(x + y)
}

/** a ? b (정확한 비교). 올바른 수량이 아니면 null */
export function compareQuantities(a: unknown, b: unknown): -1 | 0 | 1 | null {
  const x = toScaledOrNull(a)
  const y = toScaledOrNull(b)
  if (x === null || y === null) return null
  return x === y ? 0 : x > y ? 1 : -1
}
