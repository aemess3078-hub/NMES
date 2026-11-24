/**
 * 로그인 실패 제한 정책 (S-06 / S-07). 'use server' 없음.
 *
 * 저장소는 DB(UserCredential, LoginHistory)이므로 서버 인스턴스가 여러 개여도(서버리스 포함) 같은 제한이 적용된다.
 * 프로세스 메모리 카운터를 쓰지 않는다.
 *
 * 한계(운영 판단 필요):
 *  - IP 는 프록시가 전달하는 x-forwarded-for / x-real-ip 를 믿는다. 앞단(Vercel 등)이 이 헤더를 덮어쓰지 않는 환경에서는
 *    공격자가 헤더를 바꿔 IP 제한을 우회할 수 있다. 계정 단위 잠금은 IP 와 무관하게 동작한다.
 *  - 공장 안 POP 태블릿은 같은 공인 IP 를 공유할 수 있어 IP 제한 값을 보수적으로 둔다.
 *  - POP PIN 은 4자리(1만 가지)라 분산 공격은 IP 제한만으로 막을 수 없다. PIN 자릿수 확대는 정책 결정 사항이다.
 */
import type { PrismaClient } from "@prisma/client"

export const FAIL_LOCK_THRESHOLD = 5
/** 자동 잠금 자동 해제 시간. lockedAt 이 없는 잠금(관리자·DBA 가 직접 건 잠금)은 자동 해제하지 않는다. */
export const ACCOUNT_LOCK_COOLDOWN_MS = 15 * 60 * 1000
export const IP_FAIL_WINDOW_MS = 10 * 60 * 1000
export const IP_FAIL_LIMIT_PASSWORD = 20
export const IP_FAIL_LIMIT_POP = 10
/** POP 로그인 실패 기록에 쓰는 고정 식별자 (PIN·이름 등 개인정보를 기록하지 않는다). */
export const POP_FAIL_LOGIN_ID = "POP_PIN"
/** 가입 화면의 "PIN 사용 중" 확인 요청 기록용 고정 식별자. 이 확인이 무제한이면 사용 중인 PIN 을 모두 알아낸 뒤 PIN 로그인 실패 제한을 우회할 수 있다. */
export const POP_PIN_CHECK_LOGIN_ID = "POP_PIN_CHECK"
export const IP_PROBE_LIMIT_POP_PIN_CHECK = 20

export type AccountLockState = "OPEN" | "LOCKED" | "COOLDOWN_EXPIRED"

export function evaluateAccountLock(
  credential: { isLocked: boolean; lockedAt: Date | null },
  now: Date = new Date(),
): AccountLockState {
  if (!credential.isLocked) return "OPEN"
  if (!credential.lockedAt) return "LOCKED" // 수동 잠금: 관리자만 해제
  return now.getTime() - credential.lockedAt.getTime() >= ACCOUNT_LOCK_COOLDOWN_MS ? "COOLDOWN_EXPIRED" : "LOCKED"
}

export function lockRemainingMinutes(lockedAt: Date | null, now: Date = new Date()): number | null {
  if (!lockedAt) return null
  const remainingMs = ACCOUNT_LOCK_COOLDOWN_MS - (now.getTime() - lockedAt.getTime())
  return remainingMs > 0 ? Math.ceil(remainingMs / 60000) : 0
}

type Db = Pick<PrismaClient, "loginHistory">

/** 최근 실패 횟수(같은 IP). kind 로 비밀번호 로그인과 POP PIN 로그인을 분리해 센다. */
export async function countRecentIpFailures(
  db: Db,
  params: { tenantId: string; ipAddress: string | null; kind: "PASSWORD" | "POP"; now?: Date },
): Promise<number> {
  if (!params.ipAddress) return 0 // IP 를 알 수 없으면 IP 제한을 적용하지 않는다(계정 잠금은 별도로 동작)
  const since = new Date((params.now ?? new Date()).getTime() - IP_FAIL_WINDOW_MS)
  return db.loginHistory.count({
    where: {
      tenantId: params.tenantId,
      ipAddress: params.ipAddress,
      eventType: "LOGIN_FAIL",
      createdAt: { gte: since },
      loginId: params.kind === "POP" ? POP_FAIL_LOGIN_ID : { notIn: [POP_FAIL_LOGIN_ID, POP_PIN_CHECK_LOGIN_ID] },
    },
  })
}

export function ipFailLimit(kind: "PASSWORD" | "POP"): number {
  return kind === "POP" ? IP_FAIL_LIMIT_POP : IP_FAIL_LIMIT_PASSWORD
}

/**
 * 공개(비로그인) PIN 사용 여부 확인에 IP 단위 한도를 적용한다. 한도 안이면 이번 확인을 기록하고 true.
 * IP 를 알 수 없으면 제한할 수 없으므로 true (P-2: 프록시 헤더 확인 필요).
 */
export async function takePopPinProbeSlot(
  db: Pick<PrismaClient, "loginHistory">,
  params: { tenantId: string; ipAddress: string | null; now?: Date },
): Promise<boolean> {
  if (!params.ipAddress) return true
  const since = new Date((params.now ?? new Date()).getTime() - IP_FAIL_WINDOW_MS)
  const used = await db.loginHistory.count({
    where: { tenantId: params.tenantId, ipAddress: params.ipAddress, loginId: POP_PIN_CHECK_LOGIN_ID, createdAt: { gte: since } },
  })
  if (used >= IP_PROBE_LIMIT_POP_PIN_CHECK) return false
  await db.loginHistory.create({
    data: { tenantId: params.tenantId, loginId: POP_PIN_CHECK_LOGIN_ID, eventType: "LOGIN_FAIL", ipAddress: params.ipAddress },
  })
  return true
}
