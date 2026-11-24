/**
 * 사용자에게 보여도 되는 오류 메시지만 통과시키는 allowlist (S-11 / A-31).
 *
 * 서버 액션이 던지는 오류에는 SQL·Prisma·스택·연결 정보 같은 내부 정보가 섞일 수 있다.
 * 화면에는 아래 둘만 노출한다.
 *   1) UserError (업무 규칙 위반을 알리려고 의도적으로 만든 오류)
 *   2) 기존 코드가 한국어로 직접 작성한 업무 메시지(한글 포함, 짧음, 내부 단서 없음)
 * 그 외(영문 Prisma/DB/네트워크 오류 등)는 일반 안내문으로 대체하고, 원인은 서버 로그에만 남긴다.
 * 'use server' 없는 순수 모듈 — 어디서든 import 가능.
 */

export const GENERIC_ERROR_MESSAGE = "처리 중 오류가 발생했습니다. 잠시 후 다시 시도해 주세요. 문제가 계속되면 관리자에게 문의해 주세요."
export const AUTH_REQUIRED_MESSAGE = "로그인이 필요합니다. 다시 로그인해 주세요."
export const PERMISSION_DENIED_MESSAGE = "이 기능을 사용할 권한이 없습니다."

export class UserError extends Error {
  readonly code?: string
  constructor(message: string, code?: string) {
    super(message)
    this.name = "UserError"
    // ES5 로 컴파일되는 환경(ts-node 등)에서도 instanceof 가 동작하도록 프로토타입을 고정한다.
    Object.setPrototypeOf(this, UserError.prototype)
    this.code = code
  }
}

const HANGUL = /[가-힣]/
// 내부 정보 단서: Prisma/SQL/DB/스택/환경 값
const INTERNAL_MARKERS =
  /prisma|\bsql\b|invalid `|\bat\s+\S+\s+\(|\bECONN|ETIMEDOUT|relation "|column "|violates|constraint|DATABASE_URL|DIRECT_URL|JWT|secret|password|token|stack|node_modules|\.tsx?:\d+|P\d{4}\b|postgres|supabase|pgbouncer/i
const MAX_SAFE_LENGTH = 300

export function isSafeUserMessage(message: unknown): message is string {
  if (typeof message !== "string") return false
  const text = message.trim()
  if (text.length === 0 || text.length > MAX_SAFE_LENGTH) return false
  if (text.includes("\n    at ")) return false
  if (!HANGUL.test(text)) return false
  return !INTERNAL_MARKERS.test(text)
}

/** 서버 로그에 남길 오류 문자열에서 접속 문자열(URL)과 비밀번호·토큰류 값을 가린다. 첫 줄만, 길이 제한. */
export function sanitizeForLog(value: unknown, maxLength = 300): string {
  const text = value instanceof Error ? value.message : String(value)
  return text
    .split(/\r?\n/).map((line) => line.trim()).filter((line) => line.length > 0).slice(0, 1).join(" ")
    .replace(/[a-z][a-z0-9+.-]*:\/\/[^\s'"]+/gi, "<url>")
    .replace(/(password|passwd|pwd|secret|token|api[-_]?key)\s*[=:]\s*\S+/gi, "$1=<redacted>")
    .slice(0, maxLength)
}

export const REFERENCED_DATA_MESSAGE = "다른 업무 데이터가 이 항목을 사용(참조)하고 있어 처리할 수 없습니다. 연결된 문서를 먼저 정리한 뒤 다시 시도해 주세요."

/** Prisma 외래키 위반(P2003: RESTRICT 참조가 남은 삭제·변경). 원시 DB 오류 대신 업무 메시지로 바꾼다. */
function isForeignKeyViolation(error: unknown): boolean {
  return typeof error === "object" && error !== null && (error as { code?: unknown }).code === "P2003"
}

export function toUserMessage(error: unknown, fallback: string = GENERIC_ERROR_MESSAGE): string {
  if (error instanceof UserError) return error.message
  if (isForeignKeyViolation(error)) return REFERENCED_DATA_MESSAGE
  if (error instanceof Error) {
    if (error.message === "UNAUTHORIZED") return AUTH_REQUIRED_MESSAGE
    if (error.message === "FORBIDDEN") return PERMISSION_DENIED_MESSAGE
    if (isSafeUserMessage(error.message)) return error.message
  }
  return fallback
}
