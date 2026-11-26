/**
 * 앱 코드 안의 fail-closed 가드 (Phase 8-A 외부 저장소 접근 사고 재발 방지).
 *
 * 로컬 시험 환경(DATABASE_URL 이 루프백 호스트이거나 NMES_TEST_DB_CONFIRM 이 켜진 경우)에서는 루프백이 아닌 외부 서비스
 * (Supabase Storage·Management API·OpenAI)로 나가는 호출을 서버 코드가 스스로 거부한다.
 * `.env.local` 삭제나 환경변수 덮어쓰기가 실패해도(Next 가 파일에서 실제 값을 읽어 와도) 요청이 나가지 않는다.
 * 운영(DATABASE_URL 이 원격)에서는 아무 영향이 없다.
 */
const LOOPBACK_HOST = /^(127\.0\.0\.1|localhost|\[::1\]|::1)$/i

export function isLocalTestRuntime(env: Record<string, string | undefined> = process.env): boolean {
  if (env.NMES_TEST_DB_CONFIRM === "YES_LOCAL_TEST_DB") return true
  const db = env.DATABASE_URL ?? ""
  return /@(127\.0\.0\.1|localhost|\[::1\])(:|\/|\?|$)/i.test(db)
}

export class ExternalServiceBlockedError extends Error {
  readonly code = "LOCAL_TEST_EXTERNAL_BLOCKED"
  constructor(label: string) {
    super(`로컬 시험 환경에서는 외부 서비스(${label})에 접속할 수 없어 차단했습니다.`)
    this.name = "ExternalServiceBlockedError"
    // 대상이 ES5 로 컴파일될 때도 instanceof 가 동작하도록 프로토타입을 고정한다.
    Object.setPrototypeOf(this, ExternalServiceBlockedError.prototype)
  }
}

/** 외부 서비스로 요청을 보내기 직전에 호출한다. 로컬 시험 환경에서 호스트가 루프백이 아니면 예외를 던진다. */
export function assertExternalServiceAllowed(target: string, label: string, env: Record<string, string | undefined> = process.env): void {
  if (!isLocalTestRuntime(env)) return
  let host = ""
  try {
    host = new URL(target).hostname
  } catch {
    host = ""
  }
  if (LOOPBACK_HOST.test(host)) return
  throw new ExternalServiceBlockedError(label)
}
