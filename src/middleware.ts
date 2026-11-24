import { NextResponse } from 'next/server';
import type { NextRequest } from 'next/server';
import { verifySessionJwtEdge } from '@/lib/jwt-edge';

const SESSION_COOKIE = 'nmes-session';

// H-23(확정): 보호된 업무 경로(/app)는 fail-closed.
//  - JWT_SECRET 미설정/읽기 실패: /app 요청을 503(서버 설정 오류)으로 차단한다. 리다이렉트하지 않으므로
//    /login ↔ /app 무한 리다이렉트가 생기지 않는다. 비밀값·토큰은 로그에 남기지 않는다.
//  - /login 은 계속 열어 둔다(설정 오류 상태에서도 화면 자체는 표시, 로그인 처리에서 오류).
let warnedMissingSecret = false;

function buildServerConfigError() {
  if (!warnedMissingSecret) {
    warnedMissingSecret = true;
    console.error('[middleware] JWT_SECRET is not available in the Edge runtime. Protected routes are blocked until the server environment is fixed.');
  }
  return new NextResponse(
    '서버 인증 설정 오류입니다. 관리자에게 문의해 주세요. (Server authentication is not configured.)',
    { status: 503, headers: { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' } },
  );
}

function buildClearSessionRedirect(req: NextRequest) {
  const url = new URL('/api/auth/clear-session', req.url);
  url.searchParams.set('next', '/login');
  url.searchParams.set('reason', 'session-expired');
  // POST(서버 액션 등)는 303으로 GET 전환, 그 외에는 기본 307.
  const safeMethod = req.method === 'GET' || req.method === 'HEAD';
  return NextResponse.redirect(url, safeMethod ? 307 : 303);
}

export async function middleware(req: NextRequest) {
  const token = req.cookies.get(SESSION_COOKIE)?.value;
  const hasSession = !!token;

  const isAuthPage = req.nextUrl.pathname.startsWith('/login');
  const isAppPage = req.nextUrl.pathname.startsWith('/app');

  const secret = process.env.JWT_SECRET;
  if (isAppPage && !secret) {
    return buildServerConfigError();
  }

  if (!hasSession && isAppPage) {
    return NextResponse.redirect(new URL('/login', req.url));
  }

  // 쿠키가 있으면 서명·알고리즘·만료를 검증한다 (H-21).
  let sessionValid = false;
  if (hasSession) {
    const result = await verifySessionJwtEdge(token, secret);
    sessionValid = result.ok;
  }

  // 만료·위조·형식 오류: 쿠키를 지우고 로그인 화면으로 보낸다(접근 차단).
  if (hasSession && !sessionValid && isAppPage) {
    return buildClearSessionRedirect(req);
  }

  // 무효 쿠키(또는 검증 불가)가 있는 /login 은 /app 으로 보내지 않고 로그인 화면을 보여준다(리다이렉트 루프 방지).
  if (hasSession && sessionValid && isAuthPage) {
    return NextResponse.redirect(new URL('/app', req.url));
  }

  const requestHeaders = new Headers(req.headers);
  requestHeaders.set('x-nmes-pathname', req.nextUrl.pathname);

  return NextResponse.next({
    request: { headers: requestHeaders },
  });
}

export const config = {
  matcher: ['/app/:path*', '/login'],
};
