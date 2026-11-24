/**
 * 지원요청(요청사항/오류 신고) 권한.
 *
 * 'use server' 없는 순수 모듈 — 페이지(Server Component), 서버 액션 어디서든 같은 기준을 쓴다.
 *
 * - 등록·본인 요청 조회: 로그인한 모든 역할(VIEWER 포함) — 기존 정책 유지
 * - 전체 요청 조회(목록 범위): 개발자 계정, OWNER, ADMIN, MANAGER — 기존 화면 정책 유지
 * - 공식 답변·처리상태 변경: **개발자 전용** (H-25 확정). OWNER/ADMIN/MANAGER 에게 추가하지 않는다.
 */
import { isDeveloperUser } from "@/lib/developer"

type RoleUser = { loginId: string; role: string } | null | undefined

/** 공식 답변·처리상태 변경 가능 여부 (Developer 전용). */
export function canHandleSupportRequests(user: RoleUser): boolean {
  return !!user && isDeveloperUser(user)
}

/** 다른 사용자가 작성한 요청까지 목록·상세로 볼 수 있는지 (기존 정책 유지, 읽기 전용). */
export function canViewAllSupportRequests(user: RoleUser): boolean {
  if (!user) return false
  return (
    isDeveloperUser(user) ||
    user.role === "OWNER" ||
    user.role === "ADMIN" ||
    user.role === "MANAGER"
  )
}
