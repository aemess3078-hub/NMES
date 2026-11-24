import { NextRequest, NextResponse } from 'next/server'
import { prisma } from '@/lib/db/prisma'
import { verifyPassword } from '@/lib/password'
import { signAuthToken, NMES_SESSION_COOKIE, SESSION_COOKIE_OPTIONS } from '@/lib/jwt'
import { createLoginHistoryLog, extractClientIp } from '@/lib/login-history'
import {
  FAIL_LOCK_THRESHOLD,
  IP_FAIL_WINDOW_MS,
  countRecentIpFailures,
  evaluateAccountLock,
  ipFailLimit,
  lockRemainingMinutes,
} from '@/lib/login-lock'

const DEFAULT_TENANT_ID = process.env.DEFAULT_TENANT_ID ?? 'tenant-demo-001'

const GENERIC_FAIL_MESSAGE = '아이디 또는 비밀번호가 올바르지 않습니다.'

export async function POST(req: NextRequest) {
  const ip = extractClientIp(req)
  const ua = req.headers.get('user-agent') ?? null

  let body: { loginId?: string; password?: string }
  try {
    body = await req.json()
  } catch {
    return NextResponse.json({ success: false, message: '잘못된 요청 형식입니다.' }, { status: 400 })
  }

  const { loginId, password } = body
  const normalizedLoginId = loginId?.trim().toLowerCase()
  if (!normalizedLoginId || !password) {
    return NextResponse.json(
      { success: false, message: 'loginId와 password는 필수 입력값입니다.' },
      { status: 400 },
    )
  }

  const tenantId = DEFAULT_TENANT_ID

  try {
    // S-06: 같은 IP 의 최근 실패가 한도를 넘으면 자격 증명 조회 전에 차단한다(계정 잠금과 별도, DB 기반이라 다중 인스턴스에서도 유효).
    const ipFailures = await countRecentIpFailures(prisma, { tenantId, ipAddress: ip, kind: 'PASSWORD' })
    if (ipFailures >= ipFailLimit('PASSWORD')) {
      return NextResponse.json(
        { success: false, message: '로그인 시도가 너무 많습니다. 잠시 후 다시 시도해 주세요.' },
        { status: 429, headers: { 'Retry-After': String(Math.ceil(IP_FAIL_WINDOW_MS / 1000)) } },
      )
    }

    // UserCredential 조회 (Profile, TenantUser 포함)
    const credential = await prisma.userCredential.findUnique({
      where: { tenantId_loginId: { tenantId, loginId: normalizedLoginId } },
      include: {
        profile: true,
      },
    })

    if (!credential) {
      await createLoginHistoryLog({ tenantId, loginId: normalizedLoginId, eventType: 'LOGIN_FAIL', failReason: 'USER_NOT_FOUND', ipAddress: ip, userAgent: ua })
      return NextResponse.json({ success: false, message: GENERIC_FAIL_MESSAGE }, { status: 401 })
    }

    // 잠금 여부 확인 — 자동 잠금은 일정 시간 후 자동 해제된다(관리자 직접 해제도 가능). lockedAt 없는 수동 잠금은 계속 유지.
    let lockState = evaluateAccountLock(credential)
    if (lockState === 'COOLDOWN_EXPIRED') {
      await prisma.userCredential.update({
        where: { id: credential.id },
        data: { failCount: 0, isLocked: false, lockedAt: null },
      })
      credential.failCount = 0
      credential.isLocked = false
      lockState = 'OPEN'
    }
    if (lockState === 'LOCKED') {
      await createLoginHistoryLog({ tenantId, loginId: normalizedLoginId, profileId: credential.profileId, eventType: 'LOGIN_FAIL', failReason: 'LOCKED', ipAddress: ip, userAgent: ua })
      const minutes = lockRemainingMinutes(credential.lockedAt)
      const when = minutes && minutes > 0 ? ` 약 ${minutes}분 후 다시 시도하거나` : ''
      return NextResponse.json({ success: false, message: `계정이 잠겨 있습니다.${when} 관리자에게 문의해 주세요.` }, { status: 403 })
    }

    // TenantUser 조회 및 활성 확인
    const tenantUser = await prisma.tenantUser.findFirst({
      where: { profileId: credential.profileId, tenantId, isActive: true },
    })

    if (!tenantUser) {
      await createLoginHistoryLog({ tenantId, loginId: normalizedLoginId, profileId: credential.profileId, eventType: 'LOGIN_FAIL', failReason: 'INACTIVE', ipAddress: ip, userAgent: ua })
      return NextResponse.json({ success: false, message: '비활성화된 계정입니다. 관리자에게 문의해 주세요.' }, { status: 403 })
    }

    // 비밀번호 검증
    const isPasswordValid = await verifyPassword(password, credential.passwordHash)

    if (!isPasswordValid) {
      // 동시 실패 요청이 서로의 증가분을 덮어쓰지 않도록 원자적으로 증가시킨다.
      const updated = await prisma.userCredential.update({
        where: { id: credential.id },
        data: { failCount: { increment: 1 } },
        select: { failCount: true, isLocked: true },
      })
      const shouldLock = updated.failCount >= FAIL_LOCK_THRESHOLD
      if (shouldLock && !updated.isLocked) {
        await prisma.userCredential.update({
          where: { id: credential.id },
          data: { isLocked: true, lockedAt: new Date() },
        })
      }

      await createLoginHistoryLog({ tenantId, loginId: normalizedLoginId, profileId: credential.profileId, eventType: 'LOGIN_FAIL', failReason: 'INVALID_PASSWORD', ipAddress: ip, userAgent: ua })

      if (shouldLock) {
        return NextResponse.json({ success: false, message: `비밀번호를 ${FAIL_LOCK_THRESHOLD}회 잘못 입력하여 계정이 잠겼습니다. 관리자에게 문의해 주세요.` }, { status: 403 })
      }

      return NextResponse.json({ success: false, message: GENERIC_FAIL_MESSAGE }, { status: 401 })
    }

    // 로그인 성공 — failCount 초기화
    await prisma.userCredential.update({
      where: { id: credential.id },
      data: { failCount: 0, isLocked: false, lockedAt: null },
    })

    const payload = {
      profileId: credential.profileId,
      tenantId,
      loginId: normalizedLoginId,
      email: credential.profile.email ?? null,
      name: credential.profile.name,
      role: tenantUser.role,
      mustChangePw: credential.mustChangePw,
    }

    let token: string
    try {
      token = signAuthToken(payload)
    } catch (jwtErr) {
      console.error('[/api/auth/login] JWT 서명 실패 — JWT_SECRET이 설정되지 않았을 수 있습니다:', jwtErr)
      return NextResponse.json(
        { success: false, message: '서버 설정 오류가 발생했습니다. 관리자에게 문의해 주세요.' },
        { status: 500 },
      )
    }

    await createLoginHistoryLog({ tenantId, loginId: normalizedLoginId, profileId: credential.profileId, eventType: 'LOGIN_SUCCESS', ipAddress: ip, userAgent: ua })

    const res = NextResponse.json({
      success: true,
      user: {
        profileId: payload.profileId,
        tenantId: payload.tenantId,
        loginId: payload.loginId,
        email: payload.email,
        name: payload.name,
        role: payload.role,
        mustChangePw: payload.mustChangePw,
      },
    })

    res.cookies.set(NMES_SESSION_COOKIE, token, SESSION_COOKIE_OPTIONS)

    return res
  } catch (err) {
    console.error('[/api/auth/login] 처리 중 예상치 못한 오류:', err)
    return NextResponse.json(
      { success: false, message: '로그인 처리 중 오류가 발생했습니다. 잠시 후 다시 시도해 주세요.' },
      { status: 500 },
    )
  }
}
