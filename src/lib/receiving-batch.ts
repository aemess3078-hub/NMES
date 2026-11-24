/**
 * 입고 다이얼로그의 품목별 처리 상태 (A-06). 'use server' 없음 — 클라이언트에서 쓴다.
 *
 * 여러 품목을 순서대로 저장하다 중간에 실패해도, 이미 성공한 품목을 다시 저장하지 않도록 품목별 결과를 기억한다.
 *  - done    : 서버가 성공(또는 이미 처리된 요청으로 replay)을 확인한 품목. 입력을 잠그고 다시 보내지 않는다.
 *  - failed  : 서버가 명확히 거부한 품목. 서버에서 전부 롤백되었으므로 사용자가 고쳐서 다시 보낼 수 있다(새 requestId).
 *  - unknown : 응답을 받지 못한 품목(네트워크 오류 등). 처리되었는지 모르므로 "같은 requestId" 로 다시 보내
 *              서버가 중복 입고 없이 결과를 확인(replay)하게 한다.
 * 버튼 비활성화만으로는 중복 입고를 막을 수 없으므로 서버 멱등성(requestId)과 함께 쓴다.
 */
import { ZERO_QTY, formatScaledQty, toScaledQty } from "@/lib/quantity-scale"
export type ItemOutcomeStatus = "idle" | "done" | "failed" | "unknown"

export type ItemBatchState = {
  requestId: string
  status: ItemOutcomeStatus
  message?: string
}

export function createRequestId(): string {
  const webCrypto = (globalThis as { crypto?: Crypto }).crypto
  if (webCrypto?.randomUUID) return webCrypto.randomUUID()
  // 아주 오래된 브라우저 대비. 서버는 8~128자의 영숫자/-/_ 만 받는다.
  const bytes = new Uint8Array(16)
  webCrypto?.getRandomValues?.(bytes)
  const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("")
  return `req-${hex}-${Date.now().toString(36)}`
}

export function initialBatchState(): ItemBatchState {
  return { requestId: createRequestId(), status: "idle" }
}

export type ServerReceivingResult = { success: boolean; message?: string; replayed?: boolean }

/** 서버 응답(또는 예외)을 다음 품목 상태로 변환한다. */
export function nextStateAfterAttempt(
  previous: ItemBatchState,
  outcome: { kind: "response"; result: ServerReceivingResult } | { kind: "exception" },
): ItemBatchState {
  if (outcome.kind === "exception") {
    // 응답 유실: 처리 여부를 알 수 없다. 같은 requestId 를 유지한다.
    return { requestId: previous.requestId, status: "unknown", message: "서버 응답을 받지 못했습니다. 다시 저장하면 중복 없이 처리 결과를 확인합니다." }
  }
  if (outcome.result.success) return { requestId: previous.requestId, status: "done", message: outcome.result.message }
  // 명확한 실패: 서버에서 롤백됨. 입력을 고쳐 다시 보내면 내용이 달라질 수 있으므로 새 requestId.
  return { requestId: createRequestId(), status: "failed", message: outcome.result.message ?? "저장하지 못했습니다." }
}

export function isLocked(state: ItemBatchState): boolean {
  return state.status === "done"
}

/** 이번 저장에서 서버로 보낼 품목인지: 잠긴(완료) 품목은 다시 보내지 않는다. */
export function shouldSubmit(state: ItemBatchState, receivedQty: number): boolean {
  return !isLocked(state) && receivedQty > 0
}

export function summarizeBatch(states: ItemBatchState[]) {
  return {
    done: states.filter((s) => s.status === "done").length,
    failed: states.filter((s) => s.status === "failed").length,
    unknown: states.filter((s) => s.status === "unknown").length,
  }
}

/** 화면 표시용 정확한 소수 뺄셈(received - accepted, 최소 0). 형식이 올바르지 않으면 "0". 부동소수점 오차(0.3-0.1)를 만들지 않는다. */
export function subtractQtyText(receivedText: string, acceptedText: string): string {
  try {
    const diff = toScaledQty(receivedText || "0", "입고수량") - toScaledQty(acceptedText || "0", "합격수량")
    return diff > ZERO_QTY ? formatScaledQty(diff) : "0"
  } catch {
    return "0"
  }
}
