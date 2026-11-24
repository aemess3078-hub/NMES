/**
 * 서버 액션·서버 컴포넌트에서 요청 IP 를 읽는다 (프록시가 전달한 x-forwarded-for / x-real-ip).
 * 이 값은 앞단(호스팅/프록시)이 덮어쓰는 환경에서만 신뢰할 수 있다 — 운영 배포 전 확인 항목(P-2).
 */
import { headers } from "next/headers"

export async function getRequestIp(): Promise<string | null> {
  try {
    const h = await headers()
    return h.get("x-forwarded-for")?.split(",")[0]?.trim() || h.get("x-real-ip") || null
  } catch {
    return null
  }
}
