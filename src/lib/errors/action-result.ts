/**
 * 서버 액션 결과 타입과 오류 변환. 운영(production)에서 서버 액션이 throw 한 메시지는 클라이언트에
 * 전달되지 않으므로(일반화됨) 화면에 보여줄 오류는 결과 객체로 반환한다.
 */
import { toUserMessage, GENERIC_ERROR_MESSAGE } from "./user-error"

export type ActionResult<T = undefined> =
  | { success: true; data: T }
  | { success: false; error: string }

export function actionOk(): ActionResult<undefined>
export function actionOk<T>(data: T): ActionResult<T>
export function actionOk<T>(data?: T): ActionResult<T | undefined> {
  return { success: true, data }
}

/**
 * 오류를 사용자용 결과로 변환한다. 허용되지 않은(내부) 메시지는 일반 안내문으로 바꾸고,
 * 원인은 서버 로그에만 남긴다(연결 문자열·토큰은 로그에 넣지 않는다).
 */
export function actionError(error: unknown, fallback: string = GENERIC_ERROR_MESSAGE, context?: string): { success: false; error: string } {
  const message = toUserMessage(error, fallback)
  if (message === fallback || message === GENERIC_ERROR_MESSAGE) {
    const detail = error instanceof Error ? error.message.slice(0, 500) : String(error).slice(0, 500)
    console.error(`[action-error]${context ? ` ${context}:` : ""} ${detail.replace(/(postgres(?:ql)?:\/\/)[^\s]+/gi, "$1***")}`)
  }
  return { success: false, error: message }
}
