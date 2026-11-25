import { createHash, randomBytes } from "node:crypto"
import { NextRequest, NextResponse } from "next/server"
import { prisma } from "@/lib/db/prisma"

export type AgentAuthContext = {
  tenantId:  string
  siteId:    string
  gatewayId: string
}

export type AgentAuthResult =
  | { ok: true; context: AgentAuthContext }
  | { ok: false; status: 401 }
  | { ok: false; status: 503; retryAfterSeconds: number }

/** 일시적 DB 장애일 때 Agent 가 다시 시도하기까지 기다릴 시간(초). */
export const AGENT_RETRY_AFTER_SECONDS = 30

/** 인증키는 고엔트로피 난수라 빠른 해시(SHA-256)로 충분하다. 원문은 저장·로그 출력하지 않는다. */
export function hashAgentKey(key: string): string {
  return createHash("sha256").update(key, "utf8").digest("hex")
}

/**
 * 롤백 보호 모드(Phase 6). 환경변수 NCWATCH_KEEP_LEGACY_KEY=true 이면
 *  - 레거시 키가 해시로 전환돼도 평문(apiKey)을 지우지 않는다 → 구버전 앱으로 롤백해도 기존 Agent 가 계속 인증된다.
 *  - 신규 게이트웨이는 구버전의 NOT NULL 가정이 깨지지 않도록 비밀이 아닌 자리표시 값을 apiKey 에 둔다(실제 키가 아니므로 인증에는 쓸 수 없다).
 * 기본(미설정)은 전환 즉시 평문 제거(현행). 롤백 가능 기간이 끝나면 모드를 끄고 `UPDATE "EdgeGateway" SET "apiKey" = NULL WHERE "apiKeyHash" IS NOT NULL` 로 마무리한다.
 */
export function keepLegacyKeyEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return /^(1|true|yes|on)$/i.test((env.NCWATCH_KEEP_LEGACY_KEY ?? "").trim())
}

/** 롤백 보호 모드에서 신규 게이트웨이의 apiKey 칸에 넣는 자리표시 값(null 이면 구버전이 읽다가 오류). 비밀·유추 가능 값이 아니다. */
export function legacyKeyPlaceholder(): string {
  return `hashed:${randomBytes(18).toString("base64url")}`
}

/** 신규 게이트웨이 인증키(원문). 발급 응답에서 한 번만 보여 준다. */
export function generateAgentKey(): string {
  return `ncw_${randomBytes(32).toString("base64url")}`
}

const SELECT = { id: true, tenantId: true, siteId: true } as const
const toContext = (g: { id: string; tenantId: string; siteId: string }): AgentAuthContext => ({ tenantId: g.tenantId, siteId: g.siteId, gatewayId: g.id })

/**
 * X-Agent-Key 헤더 → 게이트웨이 확정(tenantId/siteId). 클라이언트 payload 의 tenant 정보는 신뢰하지 않는다.
 *
 *  1) 해시로 조회한다. 있으면 인증 성공.
 *  2) 해시가 없을 때만 레거시 평문 키(apiKey)로 조회한다 — **해시가 이미 있는 게이트웨이는 평문 경로로 통과할 수 없다**(해시 보유 시 apiKey 는 NULL).
 *  3) 레거시 키로 성공하면 같은 키를 해시로 전환하고 평문을 지운다(NCWATCH_KEEP_LEGACY_KEY=true 인 롤백 보호 기간에는 평문을 남긴다). 조건부 UPDATE(apiKeyHash IS NULL AND apiKey = 키)라서
 *     동시에 여러 요청이 와도 한 번만 전환되고, 나머지는 해시 재조회로 같은 게이트웨이를 찾아 정상 인증된다(연결이 끊기지 않는다).
 *  4) 잘못된·누락된 키는 401. DB 연결·일시 조회 장애는 인증 실패로 바꾸지 않고 503 + Retry-After 로 구분한다.
 */
export async function authenticateAgent(request: NextRequest): Promise<AgentAuthResult> {
  const key = request.headers.get("X-Agent-Key")
  if (!key) return { ok: false, status: 401 }
  const hash = hashAgentKey(key)

  try {
    const byHash = await prisma.edgeGateway.findUnique({ where: { apiKeyHash: hash }, select: SELECT })
    if (byHash) return { ok: true, context: toContext(byHash) }

    const legacy = await prisma.edgeGateway.findFirst({ where: { apiKey: key, apiKeyHash: null }, select: SELECT })
    if (!legacy) {
      // 해시 조회와 레거시 조회 사이에 다른 요청이 같은 키를 해시로 전환했을 수 있다 → 해시로 한 번 더 찾는다(동시 요청에서 연결이 끊기지 않게).
      const converted = await prisma.edgeGateway.findUnique({ where: { apiKeyHash: hash }, select: SELECT })
      return converted ? { ok: true, context: toContext(converted) } : { ok: false, status: 401 }
    }

    // 해시 전환(한 번만 성공). 실패해도(동시 전환·유니크 충돌) 같은 키는 유효하므로 해시로 다시 찾아 인증한다.
    try {
      await prisma.edgeGateway.updateMany({
        where: { id: legacy.id, apiKey: key, apiKeyHash: null },
        data: keepLegacyKeyEnabled() ? { apiKeyHash: hash } : { apiKeyHash: hash, apiKey: null },
      })
    } catch {
      // 전환 실패는 인증 성공을 막지 않는다(다음 요청에서 다시 시도)
    }
    return { ok: true, context: toContext(legacy) }
  } catch {
    // 내부 오류 내용은 응답·로그에 남기지 않는다(인증정보가 섞일 수 있다).
    return { ok: false, status: 503, retryAfterSeconds: AGENT_RETRY_AFTER_SECONDS }
  }
}

/** 인증 실패 응답(401 / 503 + Retry-After). 성공이면 null. */
export function agentAuthFailureResponse(result: AgentAuthResult): NextResponse | null {
  if (result.ok) return null
  if (result.status === 503) {
    return NextResponse.json({ error: "Service temporarily unavailable" }, { status: 503, headers: { "Retry-After": String(result.retryAfterSeconds) } })
  }
  return NextResponse.json({ error: "Unauthorized" }, { status: 401 })
}

/** 이전 호출부 호환용: 성공하면 컨텍스트, 아니면 null(401/503 을 구분해야 하는 곳은 authenticateAgent 를 쓴다). */
export async function verifyAgentKey(request: NextRequest): Promise<AgentAuthContext | null> {
  const result = await authenticateAgent(request)
  return result.ok ? result.context : null
}
