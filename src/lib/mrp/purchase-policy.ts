/**
 * MRP 발주제안 수량·날짜 정책 (순수 모듈 — DB·현재 시각 비의존).
 *  - 수량은 소수 6자리 고정소수(BigInt)로 올림/배수 판정을 한다(NMES 수량 정밀도 DECIMAL(18,6)과 같다).
 *  - 적용 순서: 필요량 → 최소발주수량(MOQ) 적용 → 발주배수 올림. 필요량이 0 이하이면 발주하지 않는다.
 *  - 날짜는 YYYY-MM-DD(달력일 기준, 영업일 달력 없음).
 */
const SCALE = 6
const ZERO = BigInt(0)
const ONE = BigInt(1)
const MAX_ABS = 1_000_000_000_000

export function toScaled(value: number): bigint | null {
  if (typeof value !== "number" || !Number.isFinite(value) || Math.abs(value) >= MAX_ABS) return null
  const s = value.toFixed(SCALE)
  const negative = s.startsWith("-")
  const n = BigInt(s.replace("-", "").replace(".", ""))
  return negative ? -n : n
}
export function fromScaled(scaled: bigint): number {
  const negative = scaled < ZERO
  const abs = negative ? -scaled : scaled
  const s = abs.toString().padStart(SCALE + 1, "0")
  const n = Number(`${s.slice(0, -SCALE)}.${s.slice(-SCALE)}`)
  return negative ? -n : n
}

export type SupplierTerms = { moq: number | null; orderMultiple: number | null }
export type TermsApplication =
  | { ok: true; rawQty: number; qty: number; moqApplied: boolean; multipleApplied: boolean }
  | { ok: false; code: "INVALID_MOQ" | "INVALID_ORDER_MULTIPLE" | "INVALID_QUANTITY" }

export function applySupplierTerms(requiredQty: number, terms: SupplierTerms): TermsApplication {
  const need = toScaled(requiredQty)
  if (need === null) return { ok: false, code: "INVALID_QUANTITY" }
  if (need <= ZERO) return { ok: true, rawQty: 0, qty: 0, moqApplied: false, multipleApplied: false }
  let moq: bigint | null = null
  if (terms.moq !== null) {
    moq = toScaled(terms.moq)
    if (moq === null || moq <= ZERO) return { ok: false, code: "INVALID_MOQ" }
  }
  let multiple: bigint | null = null
  if (terms.orderMultiple !== null) {
    multiple = toScaled(terms.orderMultiple)
    if (multiple === null || multiple <= ZERO) return { ok: false, code: "INVALID_ORDER_MULTIPLE" }
  }
  let qty = need
  let moqApplied = false
  let multipleApplied = false
  if (moq !== null && qty < moq) { qty = moq; moqApplied = true }
  if (multiple !== null && qty % multiple !== ZERO) {
    qty = ((qty + multiple - ONE) / multiple) * multiple
    multipleApplied = true
  }
  return { ok: true, rawQty: fromScaled(need), qty: fromScaled(qty), moqApplied, multipleApplied }
}

/** YYYY-MM-DD 에 일수를 더한다(달력일). 잘못된 날짜는 null. */
export function addDays(date: string, days: number): string | null {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || !Number.isInteger(days)) return null
  const d = new Date(`${date}T00:00:00.000Z`)
  if (Number.isNaN(d.getTime())) return null
  d.setUTCDate(d.getUTCDate() + days)
  return d.toISOString().slice(0, 10)
}

/** 필요일(첫 결품일)에서 조달기간을 뺀 권장 발주일. 조달기간 미설정이면 null(알 수 없음). 오늘보다 이르면 기한 경과(late). */
export function suggestOrderDate(firstShortageDate: string | null, leadTimeDays: number | null, today: string): { orderDate: string | null; late: boolean } {
  if (!firstShortageDate || leadTimeDays === null) return { orderDate: null, late: false }
  const orderDate = addDays(firstShortageDate, -leadTimeDays)
  if (!orderDate) return { orderDate: null, late: false }
  return { orderDate, late: orderDate < today }
}
