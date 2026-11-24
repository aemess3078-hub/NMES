/**
 * 지원요청(요청사항/오류 신고) 처리 권한.
 *
 * 'use server' 없는 순수 모듈 — 페이지(Server Component), 서버 액션 어디서든 같은 기준을 쓴다.
 *
 * 처리(답변·상태 변경·전체 조회) 허용: 개발자 계정, OWNER, ADMIN, MANAGER.
 * 이 기준은 기존 화면(support-requests/page.tsx 의 isAdmin)과 동일하다(현행 업무 보호).
 * H-25(처리 허용 역할을 "개발자 전용"으로 좁힐지)는 미결정 — 좁힐 경우 이 함수만 바꾸면
 * 화면과 서버 액션이 함께 바뀐다.
 * 등록·본인 요청 조회는 로그인한 모든 역할(VIEWER 포함)에 허용한다.
 */
import { isDeveloperUser } from "@/lib/developer"

export function canHandleSupportRequests(
  user: { loginId: string; role: string } | null | undefined,
): boolean {
  if (!user) return false
  return (
    isDeveloperUser(user) ||
    user.role === "OWNER" ||
    user.role === "ADMIN" ||
    user.role === "MANAGER"
  )
}
