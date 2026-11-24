/**
 * 번호 규칙 순수 로직 (서버 채번·화면 미리보기·검증이 같은 코드를 쓴다). 'use server' 없음, DB 접근 없음.
 *
 * B-22 1단계:
 *  - 규칙 유효성 검증(순번 SEQ 토큰 정확히 1개, 토큰 형식·길이)
 *  - KST 날짜 토큰과 기간 키(periodKey) 정합성 — 서버가 UTC 여도 한국 날짜 기준으로 표기한다
 * 기존 발급 번호·시퀀스는 건드리지 않는다. 규칙 변경 후 기간 키가 바뀔 때의 중복 방지는 2단계(Phase 2, 원장 기준 순번).
 */
import type { ContextKey, DateFormat, Token } from "@/lib/types/numbering-rule"
import { toKstDateKey } from "@/lib/date/kst"

export const NUMBERING_RULE_TYPES = ["LOT", "SERIAL"] as const
export type NumberingRuleTypeValue = (typeof NUMBERING_RULE_TYPES)[number]

export const DATE_FORMATS: readonly DateFormat[] = ["YYYY", "YY", "MM", "DD", "JULIAN", "WEEK"]
export const CONTEXT_KEYS: readonly ContextKey[] = ["LINE_CODE", "PROD_CODE", "CLIENT_CODE", "ITEM_CODE", "ITEM_TYPE", "SHIFT"]

export const MAX_TOKENS = 30
export const MAX_TEXT_TOKEN_LENGTH = 20
export const MIN_SEQ_DIGITS = 1
export const MAX_SEQ_DIGITS = 10
/** 하루/월/연 단위 순번이 자릿수를 넘으면 번호가 길어지는 대신 중복되지는 않는다. 그래도 지나치게 작은 자릿수는 경고 대상. */

export type RuleValidationResult = { ok: true } | { ok: false; errors: string[] }

// 공백·제어문자 금지 (라벨·바코드 출력 시 깨짐 방지)
const UNSAFE_TEXT = /[\u0000-\u001f\u007f\s]/

export function isNumberingRuleType(value: unknown): value is NumberingRuleTypeValue {
  return typeof value === "string" && (NUMBERING_RULE_TYPES as readonly string[]).includes(value)
}

export function validateNumberingRuleTokens(tokens: unknown): RuleValidationResult {
  const errors: string[] = []
  if (!Array.isArray(tokens) || tokens.length === 0) {
    return { ok: false, errors: ["번호 규칙에는 최소 1개 이상의 항목이 필요합니다."] }
  }
  if (tokens.length > MAX_TOKENS) errors.push(`번호 규칙 항목은 최대 ${MAX_TOKENS}개까지 설정할 수 있습니다.`)

  let seqCount = 0
  tokens.forEach((raw, index) => {
    const label = `${index + 1}번째 항목`
    if (!raw || typeof raw !== "object") { errors.push(`${label}이 올바르지 않습니다.`); return }
    const token = raw as Record<string, unknown>
    if (typeof token.id !== "string" || token.id.length === 0) errors.push(`${label}의 식별자가 없습니다.`)
    switch (token.type) {
      case "DATE":
        if (!DATE_FORMATS.includes(token.format as DateFormat)) errors.push(`${label}: 날짜 형식이 올바르지 않습니다.`)
        break
      case "FIXED":
      case "SEPARATOR": {
        const value = token.value
        if (typeof value !== "string") { errors.push(`${label}: 값이 올바르지 않습니다.`); break }
        if (token.type === "FIXED" && value.length === 0) errors.push(`${label}: 고정 문자를 입력해주세요.`)
        if (value.length > MAX_TEXT_TOKEN_LENGTH) errors.push(`${label}: ${MAX_TEXT_TOKEN_LENGTH}자 이하로 입력해주세요.`)
        if (UNSAFE_TEXT.test(value)) errors.push(`${label}: 공백이나 제어 문자는 사용할 수 없습니다.`)
        break
      }
      case "CONTEXT":
        if (!CONTEXT_KEYS.includes(token.key as ContextKey)) errors.push(`${label}: 구분 항목이 올바르지 않습니다.`)
        if (token.fallback !== undefined && (typeof token.fallback !== "string" || token.fallback.length > MAX_TEXT_TOKEN_LENGTH || UNSAFE_TEXT.test(token.fallback))) {
          errors.push(`${label}: 기본값이 올바르지 않습니다.`)
        }
        if (token.codeGroupCode !== undefined && typeof token.codeGroupCode !== "string") errors.push(`${label}: 코드 그룹이 올바르지 않습니다.`)
        break
      case "SEQ": {
        seqCount += 1
        const digits = token.digits
        if (typeof digits !== "number" || !Number.isInteger(digits) || digits < MIN_SEQ_DIGITS || digits > MAX_SEQ_DIGITS) {
          errors.push(`${label}: 순번 자릿수는 ${MIN_SEQ_DIGITS}~${MAX_SEQ_DIGITS} 사이의 정수여야 합니다.`)
        }
        break
      }
      default:
        errors.push(`${label}: 알 수 없는 항목 유형입니다.`)
    }
  })

  if (seqCount === 0) errors.push("순번(일련번호) 항목이 반드시 1개 필요합니다. 순번이 없으면 모든 번호가 같아집니다.")
  if (seqCount > 1) errors.push("순번(일련번호) 항목은 1개만 사용할 수 있습니다.")

  return errors.length === 0 ? { ok: true } : { ok: false, errors }
}

// ─── KST 날짜 토큰 / 기간 키 ──────────────────────────────────────────────────

export type KstCalendar = { year: number; month: number; day: number; julianDay: number; weekNumber: number }

/** 한국 시간(UTC+9, 서머타임 없음) 기준 달력 정보. 서버 시간대와 무관하다. */
export function getKstCalendar(date: Date = new Date()): KstCalendar {
  const [y, m, d] = toKstDateKey(date).split("-").map(Number)
  const dayStart = Date.UTC(y, m - 1, d)
  const yearStart = Date.UTC(y, 0, 1)
  const julianDay = Math.round((dayStart - yearStart) / 86400000) + 1
  const jan1Weekday = new Date(yearStart).getUTCDay()
  const weekNumber = Math.ceil((julianDay + jan1Weekday) / 7)
  return { year: y, month: m, day: d, julianDay, weekNumber }
}

export function resolveDateToken(format: DateFormat, date: Date = new Date()): string {
  const cal = getKstCalendar(date)
  switch (format) {
    case "YYYY": return String(cal.year)
    case "YY": return String(cal.year).slice(2)
    case "MM": return String(cal.month).padStart(2, "0")
    case "DD": return String(cal.day).padStart(2, "0")
    case "JULIAN": return String(cal.julianDay).padStart(3, "0")
    case "WEEK": return `W${String(cal.weekNumber).padStart(2, "0")}`
    default: return ""
  }
}

/** 순번 초기화 주기(기간 키). 일 단위 토큰이 있으면 일, 월이면 월, 연이면 연, 없으면 ALL. KST 기준. */
export function computePeriodKey(tokens: Token[], date: Date = new Date()): string {
  const cal = getKstCalendar(date)
  const hasDay = tokens.some((t) => t.type === "DATE" && (t.format === "DD" || t.format === "JULIAN"))
  const hasMonth = tokens.some((t) => t.type === "DATE" && t.format === "MM")
  const hasYear = tokens.some((t) => t.type === "DATE" && (t.format === "YYYY" || t.format === "YY"))
  if (hasDay) return `${cal.year}${String(cal.month).padStart(2, "0")}${String(cal.day).padStart(2, "0")}`
  if (hasMonth) return `${cal.year}${String(cal.month).padStart(2, "0")}`
  if (hasYear) return String(cal.year)
  return "ALL"
}

/** 서버 채번과 화면 미리보기가 공유하는 번호 조립. seq 는 이번에 발급되는 순번. */
export function renderNumber(
  tokens: Token[],
  seq: number,
  context: Partial<Record<ContextKey, string>> = {},
  date: Date = new Date(),
  options: { preview?: boolean } = {},
): string {
  const parts: string[] = []
  for (const token of tokens) {
    switch (token.type) {
      case "DATE": parts.push(resolveDateToken(token.format, date)); break
      case "FIXED": parts.push(options.preview ? token.value || "?" : token.value); break
      case "SEPARATOR": parts.push(token.value); break
      case "CONTEXT": {
        const value = context[token.key]
        if (options.preview) parts.push(token.fallback ? token.fallback : `{${token.key}}`)
        else parts.push(value ?? token.fallback ?? "")
        break
      }
      case "SEQ": parts.push(String(seq).padStart(token.digits, "0")); break
    }
  }
  return parts.join("")
}
