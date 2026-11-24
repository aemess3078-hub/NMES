import { NextResponse } from 'next/server';
import type { NextRequest } from 'next/server';
import { verifySessionJwtEdge } from '@/lib/jwt-edge';

const SESSION_COOKIE = 'nmes-session';

// H-23: JWT_SECRET 이 Edge 런타임에서 읽히지 않을 때의 동작.
//  - 기본: fail-open(기존과 동일하게 쿠키 존재만 확인하고 서버 측 검증에 맡김) + 서버 로그.
//    (배포 환경 변수 누락으로 전원이 로그인 불가가 되는 사고를 막기 위함)
//  - NMES_SESSION_STRICT=true: fail-closed(검증 불가 = 무효 세션). 배포 후 검증이 끝난 환경에서 켠다.
let warnedMissingSecret = false;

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

  if (!hasSession && isAppPage) {
    return NextResponse.redirect(new URL('/login', req.url));
  }

  // 쿠키가 있으면 서명·만료를 검증한다 (H-21).
  let sessionValid = hasSession;
  if (hasSession) {
    const secret = process.env.JWT_SECRET;
    const result = await verifySessionJwtEdge(token, secret);
    if (result.ok) {
      sessionValid = true;
    } else if (result.reason === 'no-secret') {
      if (!warnedMissingSecret) {
        warnedMissingSecret = true;
        console.error('[middleware] JWT_SECRET is not available in the Edge runtime; session signature verification is skipped.');
      }
      sessionValid = process.env.NMES_SESSION_STRICT !== 'true';
    } else {
      sessionValid = false;
    }
  }

  if (hasSession && !sessionValid && isAppPage) {
    return buildClearSessionRedirect(req);
  }

  // 무효 쿠키가 있는 /login 은 /app 으로 보내지 않고 로그인 화면을 보여준다(리다이렉트 루프 방지).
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
