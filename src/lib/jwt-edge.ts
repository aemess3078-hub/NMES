/**
 * Edge 런타임(middleware)용 세션 JWT 검증.
 *
 * `src/lib/jwt.ts`는 `jsonwebtoken`(Node crypto 의존)을 쓰므로 middleware에서 import할 수 없다.
 * 서명(로그인)과 Node 측 `verifyAuthToken`은 그대로 두고, middleware는 같은 토큰(HS256)을
 * Web Crypto(HMAC-SHA256)로 검증한다. 의존성 추가 없음.
 *
 * 검증 범위(H-21): 형식, 알고리즘(HS256 고정 — `none`·다른 알고리즘 거부), 서명, 만료(`exp`),
 * 유효 시작(`nbf`), 최소 payload(profileId/tenantId). DB 조회가 필요한 검사(비활성·잠금)는
 * 여기서 하지 않는다(`getCurrentUser`가 계속 담당).
 */

export type EdgeSessionFailure =
  | "malformed"
  | "unsupported-alg"
  | "bad-signature"
  | "expired"
  | "not-yet-valid"
  | "invalid-payload"
  | "no-secret"

export type EdgeSessionResult =
  | { ok: true; payload: Record<string, unknown> }
  | { ok: false; reason: EdgeSessionFailure }

const encoder = new TextEncoder()

function base64UrlToBytes(input: string): Uint8Array | null {
  if (!/^[A-Za-z0-9_-]+$/.test(input)) return null
  const base64 = input.replace(/-/g, "+").replace(/_/g, "/")
  const padded = base64 + "=".repeat((4 - (base64.length % 4)) % 4)
  try {
    const binary = atob(padded)
    const bytes = new Uint8Array(binary.length)
    for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i)
    return bytes
  } catch {
    return null
  }
}

function decodeJsonSegment(segment: string): Record<string, unknown> | null {
  const bytes = base64UrlToBytes(segment)
  if (!bytes) return null
  try {
    const parsed: unknown = JSON.parse(new TextDecoder().decode(bytes))
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null
    return parsed as Record<string, unknown>
  } catch {
    return null
  }
}

export async function verifySessionJwtEdge(
  token: string | undefined | null,
  secret: string | undefined | null,
  nowSeconds: number = Math.floor(Date.now() / 1000),
): Promise<EdgeSessionResult> {
  if (!secret) return { ok: false, reason: "no-secret" }
  if (!token || typeof token !== "string") return { ok: false, reason: "malformed" }

  const parts = token.split(".")
  if (parts.length !== 3 || parts.some((part) => part.length === 0)) {
    return { ok: false, reason: "malformed" }
  }
  const [headerSegment, payloadSegment, signatureSegment] = parts

  const header = decodeJsonSegment(headerSegment)
  if (!header) return { ok: false, reason: "malformed" }
  if (header.alg !== "HS256") return { ok: false, reason: "unsupported-alg" }

  const signature = base64UrlToBytes(signatureSegment)
  if (!signature) return { ok: false, reason: "malformed" }

  let verified = false
  try {
    const key = await crypto.subtle.importKey(
      "raw",
      encoder.encode(secret),
      { name: "HMAC", hash: "SHA-256" },
      false,
      ["verify"],
    )
    // crypto.subtle.verify 는 상수 시간 비교를 수행한다.
    verified = await crypto.subtle.verify(
      "HMAC",
      key,
      signature as BufferSource,
      encoder.encode(`${headerSegment}.${payloadSegment}`),
    )
  } catch {
    return { ok: false, reason: "malformed" }
  }
  if (!verified) return { ok: false, reason: "bad-signature" }

  const payload = decodeJsonSegment(payloadSegment)
  if (!payload) return { ok: false, reason: "malformed" }

  // signAuthToken 은 항상 exp 를 넣는다. exp 가 없는 서명 토큰은 이 시스템이 만든 토큰이 아니다.
  if (typeof payload.exp !== "number" || !Number.isFinite(payload.exp)) {
    return { ok: false, reason: "expired" }
  }
  if (nowSeconds >= payload.exp) return { ok: false, reason: "expired" }
  if (typeof payload.nbf === "number" && nowSeconds < payload.nbf) {
    return { ok: false, reason: "not-yet-valid" }
  }

  if (
    typeof payload.profileId !== "string" || payload.profileId.length === 0 ||
    typeof payload.tenantId !== "string" || payload.tenantId.length === 0
  ) {
    return { ok: false, reason: "invalid-payload" }
  }

  return { ok: true, payload }
}
