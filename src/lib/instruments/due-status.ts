/**
 * 계측기 교정기한 판정 (순수 모듈). 날짜는 모두 KST 달력일(YYYY-MM-DD) 문자열이다 — 시각·타임존 변환 없이 문자열 비교만 한다.
 *  - 차기 교정예정일 < 오늘 → 기한 초과(OVERDUE)
 *  - 오늘 ≤ 예정일 ≤ 오늘 + 임박 기준일 → 임박(DUE_SOON)
 *  - 예정일 없음 → NONE (교정주기·최근 교정일이 없어 판정할 수 없음)
 */
export type InstrumentDueStatus = "NONE" | "OK" | "DUE_SOON" | "OVERDUE"
export const INSTRUMENT_DUE_SOON_DAYS = 30

export function kstDateString(date: Date = new Date()): string {
  return new Date(date.getTime() + 9 * 60 * 60 * 1000).toISOString().slice(0, 10)
}

export function addCalendarDays(date: string, days: number): string {
  const d = new Date(`${date}T00:00:00.000Z`)
  d.setUTCDate(d.getUTCDate() + days)
  return d.toISOString().slice(0, 10)
}

/** YYYY-MM-DD 에 개월 수를 더한다. 말일 보정(1/31 + 1개월 = 2/28·29). */
export function addCalendarMonths(date: string, months: number): string {
  const [y, m, d] = date.split("-").map(Number)
  const total = (y * 12 + (m - 1)) + months
  const ny = Math.floor(total / 12)
  const nm = total % 12
  const lastDay = new Date(Date.UTC(ny, nm + 1, 0)).getUTCDate()
  return `${String(ny).padStart(4, "0")}-${String(nm + 1).padStart(2, "0")}-${String(Math.min(d, lastDay)).padStart(2, "0")}`
}

export function instrumentDueStatus(nextDueOn: string | null, today: string, soonDays: number = INSTRUMENT_DUE_SOON_DAYS): InstrumentDueStatus {
  if (!nextDueOn) return "NONE"
  if (nextDueOn < today) return "OVERDUE"
  if (nextDueOn <= addCalendarDays(today, soonDays)) return "DUE_SOON"
  return "OK"
}

export const isDateOnly = (v: unknown): v is string => typeof v === "string" && /^\d{4}-\d{2}-\d{2}$/.test(v) && !Number.isNaN(new Date(`${v}T00:00:00.000Z`).getTime()) && new Date(`${v}T00:00:00.000Z`).toISOString().slice(0, 10) === v
