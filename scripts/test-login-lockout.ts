/**
 * S-06 / S-07 / S-08 / S-09 테스트 (실제 로컬 PostgreSQL *_test)
 *  - 로그인 실패 5회 잠금, 자동 해제(cooldown), 수동 잠금 유지, 동시 실패의 원자적 집계, IP 한도
 *  - POP PIN 실패 IP 한도, 개인정보(PIN·이름·로그인ID·지문)가 로그/기록에 남지 않음
 *  - POP 사업장 데모 fallback("site-a") 제거
 *  - 임시 비밀번호는 보안 난수로 생성
 */
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { join } from "node:path"
import { NextRequest } from "next/server"
import { cleanupHarness, prisma, seedHarness, setClientIp, type Harness } from "./helpers/action-test-harness"

let passed = 0
function ok(value: unknown, label: string) { assert.ok(value, label); passed += 1; console.log(`PASS ${label}`) }

const PASSWORD = "Correct#Pass1"
const PIN_A = "4827"
const PIN_B = "6391"

async function main() {
  const h: Harness = await seedHarness("p1login")
  process.env.DEFAULT_TENANT_ID = h.tenantId // 로그인 route 는 모듈 로드 시 이 값을 읽는다
  const { hashPassword, generateTempPassword, validatePassword } = require("../src/lib/password") as typeof import("../src/lib/password")
  const loginRoute = require("../src/app/api/auth/login/route") as typeof import("../src/app/api/auth/login/route")
  const pop = require("../src/lib/actions/pop.actions") as typeof import("../src/lib/actions/pop.actions")
  const { preparePopPinForStorage } = require("../src/lib/auth/pop-pin") as typeof import("../src/lib/auth/pop-pin")
  const lock = require("../src/lib/login-lock") as typeof import("../src/lib/login-lock")

  const passwordHash = await hashPassword(PASSWORD)
  const makeUser = async (loginId: string, extra: { siteId?: string | null; pin?: string; name?: string } = {}) => {
    const profile = await prisma.profile.create({ data: { email: `${loginId}-${h.suffix}@harness.invalid`, name: extra.name ?? `사용자-${loginId}` } })
    const pin = extra.pin ? await preparePopPinForStorage(h.tenantId, extra.pin) : null
    const credential = await prisma.userCredential.create({
      data: {
        tenantId: h.tenantId, loginId, profileId: profile.id, passwordHash, mustChangePw: false,
        ...(pin ? { popPinHash: pin.popPinHash, popPinFingerprint: pin.popPinFingerprint, popPinSetAt: pin.popPinSetAt } : {}),
      },
    })
    await prisma.tenantUser.create({ data: { tenantId: h.tenantId, profileId: profile.id, siteId: extra.siteId ?? null, role: "OPERATOR" } })
    return { profile, credential }
  }
  const login = (loginId: string, password: string, ip = "10.0.0.1") =>
    loginRoute.POST(new NextRequest("http://localhost:3000/api/auth/login", {
      method: "POST", headers: { "content-type": "application/json", "x-forwarded-for": ip }, body: JSON.stringify({ loginId, password }),
    }))
  const cred = (loginId: string) => prisma.userCredential.findUniqueOrThrow({ where: { tenantId_loginId: { tenantId: h.tenantId, loginId } } })

  try {
    // ── S-06: 계정 잠금 ───────────────────────────────────────────────────────
    await makeUser("lock-user")
    let res = await login("lock-user", PASSWORD)
    ok(res.status === 200 && (await res.json()).success === true, "정상 로그인 성공")
    for (let i = 1; i <= 4; i += 1) {
      res = await login("lock-user", "wrong-pass", "10.0.0.2")
      ok(res.status === 401, `오답 ${i}회: 401, 계정은 아직 잠기지 않음`)
    }
    ok((await cred("lock-user")).isLocked === false && (await cred("lock-user")).failCount === 4, "4회 실패 후 failCount=4, 미잠금")
    res = await login("lock-user", "wrong-pass", "10.0.0.2")
    ok(res.status === 403 && (await cred("lock-user")).isLocked === true && !!(await cred("lock-user")).lockedAt, "5회째 실패: 계정 잠금(lockedAt 기록)")
    res = await login("lock-user", PASSWORD, "10.0.0.2")
    const lockedBody = await res.json()
    ok(res.status === 403 && /잠겨/.test(lockedBody.message) && !res.headers.get("set-cookie"), "잠금 중에는 올바른 비밀번호도 거부, 세션 쿠키 미발급")
    ok(/분/.test(lockedBody.message), "잠금 안내에 남은 시간이 포함된다")

    // cooldown 만료
    await prisma.userCredential.update({ where: { id: (await cred("lock-user")).id }, data: { lockedAt: new Date(Date.now() - (lock.ACCOUNT_LOCK_COOLDOWN_MS + 60_000)) } })
    res = await login("lock-user", PASSWORD, "10.0.0.3")
    const after = await cred("lock-user")
    ok(res.status === 200 && after.isLocked === false && after.failCount === 0 && after.lockedAt === null, "cooldown 경과 후 올바른 비밀번호로 로그인되고 잠금·실패 횟수 초기화")

    // 수동 잠금(lockedAt 없음)은 자동 해제되지 않는다
    await makeUser("manual-lock")
    await prisma.userCredential.update({ where: { id: (await cred("manual-lock")).id }, data: { isLocked: true, lockedAt: null } })
    res = await login("manual-lock", PASSWORD, "10.0.0.4")
    ok(res.status === 403 && (await cred("manual-lock")).isLocked === true, "lockedAt 없는 수동 잠금은 올바른 비밀번호로도 해제되지 않음")

    // 동시 실패: 증가분 유실 없음
    await makeUser("race-user")
    const results = await Promise.all(Array.from({ length: 8 }, () => login("race-user", "wrong-pass", "10.0.1.1")))
    const raceCred = await cred("race-user")
    const failRows = await prisma.loginHistory.count({ where: { tenantId: h.tenantId, loginId: "race-user", failReason: "INVALID_PASSWORD" } })
    ok(raceCred.isLocked && raceCred.failCount === failRows && raceCred.failCount >= lock.FAIL_LOCK_THRESHOLD, `동시 8건 실패: failCount(${raceCred.failCount}) = 실패 기록 수(${failRows}), 잠금됨 — 증가분 유실 없음`)
    ok(results.every((r) => [401, 403].includes(r.status)), "동시 실패 응답은 401/403 뿐")

    // IP 한도
    await makeUser("ip-user")
    const oldTime = new Date(Date.now() - lock.IP_FAIL_WINDOW_MS - 60_000)
    await prisma.loginHistory.createMany({ data: Array.from({ length: lock.IP_FAIL_LIMIT_PASSWORD }, () => ({ tenantId: h.tenantId, loginId: "someone", eventType: "LOGIN_FAIL" as const, failReason: "INVALID_PASSWORD" as const, ipAddress: "10.9.9.8", createdAt: oldTime })) })
    res = await login("ip-user", PASSWORD, "10.9.9.8")
    ok(res.status === 200, "창(10분) 밖의 오래된 실패는 IP 한도에 포함되지 않음")
    await prisma.loginHistory.createMany({ data: Array.from({ length: lock.IP_FAIL_LIMIT_PASSWORD }, () => ({ tenantId: h.tenantId, loginId: "someone", eventType: "LOGIN_FAIL" as const, failReason: "INVALID_PASSWORD" as const, ipAddress: "10.9.9.9" })) })
    res = await login("ip-user", PASSWORD, "10.9.9.9")
    ok(res.status === 429 && !!res.headers.get("retry-after") && !res.headers.get("set-cookie"), "IP 실패 한도 초과: 올바른 비밀번호도 429, Retry-After 제공")
    res = await login("ip-user", PASSWORD, "10.9.9.10")
    ok(res.status === 200, "다른 IP 는 영향 없음")
    await prisma.loginHistory.createMany({ data: Array.from({ length: lock.IP_FAIL_LIMIT_POP + 5 }, () => ({ tenantId: h.tenantId, loginId: lock.POP_FAIL_LOGIN_ID, eventType: "LOGIN_FAIL" as const, failReason: "INVALID_PASSWORD" as const, ipAddress: "10.9.9.11" })) })
    res = await login("ip-user", PASSWORD, "10.9.9.11")
    ok(res.status === 200, "POP PIN 실패는 비밀번호 로그인 IP 한도에 섞이지 않음")

    // ── S-07 / S-08: POP ─────────────────────────────────────────────────────
    const siteUser = await makeUser("pop-site", { siteId: h.siteId, pin: PIN_A, name: "홍길동작업자" })
    await makeUser("pop-nosite", { siteId: null, pin: PIN_B, name: "김무사업장" })

    setClientIp("10.1.0.1")
    const logs: string[] = []
    const origInfo = console.info, origError = console.error, origWarn = console.warn
    console.info = (...a: unknown[]) => { logs.push(a.map((x) => JSON.stringify(x)).join(" ")) }
    console.error = (...a: unknown[]) => { logs.push(a.map(String).join(" ")) }
    console.warn = (...a: unknown[]) => { logs.push(a.map(String).join(" ")) }
    const siteSession = await pop.popLogin(PIN_A, h.tenantId)
    const noSiteSession = await pop.popLogin(PIN_B, h.tenantId)
    const wrong = await pop.popLogin("1111", h.tenantId)
    const malformed = await pop.popLogin("12", h.tenantId)
    console.info = origInfo; console.error = origError; console.warn = origWarn

    ok(siteSession && !("throttled" in siteSession) && siteSession.siteId === h.siteId && siteSession.name === "홍길동작업자", "POP 정상 로그인: 지정된 사업장으로 세션 생성")
    ok(noSiteSession && !("throttled" in noSiteSession) && noSiteSession.siteId === null, "S-08: 사업장 미지정 작업자에게 데모 사업장('site-a')을 주지 않고 null 유지")
    ok(wrong === null && malformed === null, "잘못된 PIN·형식 오류는 null")
    const logText = logs.join("\n")
    ok(!logText.includes(PIN_A) && !logText.includes(PIN_B) && !logText.includes("홍길동작업자") && !logText.includes("김무사업장") && !/pop-site|pop-nosite/.test(logText) && !/fingerprint/i.test(logText) && !/pinLength/.test(logText), "S-07: 로그에 PIN·작업자 이름·로그인ID·지문·PIN 길이가 남지 않음")
    const popRows = await prisma.loginHistory.findMany({ where: { tenantId: h.tenantId, loginId: lock.POP_FAIL_LOGIN_ID, ipAddress: "10.1.0.1" } })
    ok(popRows.length === 2 && popRows.every((r) => r.ipAddress === "10.1.0.1" && r.profileId === null), "POP 실패 기록: 고정 식별자와 IP 만 기록(프로필·PIN 없음)")
    ok(!JSON.stringify(popRows).includes(PIN_A), "POP 실패 기록에 PIN 이 없다")

    // IP 한도: PIN 이 맞아도 한도 초과면 처리하지 않는다
    setClientIp("10.1.0.2")
    for (let i = 0; i < lock.IP_FAIL_LIMIT_POP; i += 1) await pop.popLogin("0000", h.tenantId)
    const throttled = await pop.popLogin(PIN_A, h.tenantId)
    ok(!!throttled && "throttled" in throttled && throttled.retryAfterSeconds > 0, "POP: IP 실패 한도 초과 후에는 올바른 PIN 도 throttled")
    setClientIp("10.1.0.3")
    const otherIp = await pop.popLogin(PIN_A, h.tenantId)
    ok(!!otherIp && !("throttled" in otherIp) && otherIp.userId === siteUser.profile.id, "POP: 다른 IP 에서는 정상 로그인(공장 전체가 막히지 않음)")

    // ── 공개 PIN 사용 여부 확인(가입 화면)에도 IP 한도: 사용 중인 PIN 목록 유출 → PIN 로그인 실패 제한 우회 방지 ──
    const signup = require("../src/lib/actions/signup-request.actions") as typeof import("../src/lib/actions/signup-request.actions")
    setClientIp("10.2.0.1")
    const taken = await signup.checkSignupPopPinAvailability(PIN_A)
    const free = await signup.checkSignupPopPinAvailability("0001")
    ok(taken.available === false && /이미 사용 중/.test(taken.message) && free.available === true, "PIN 확인: 정상 동작 유지(사용 중 / 사용 가능)")
    for (let i = 0; i < lock.IP_PROBE_LIMIT_POP_PIN_CHECK - 2; i += 1) await signup.checkSignupPopPinAvailability(String(1000 + i))
    const blocked = await signup.checkSignupPopPinAvailability(PIN_B)
    ok(blocked.available === false && /너무 많습니다/.test(blocked.message) && !/이미 사용 중|사용 가능/.test(blocked.message), "PIN 확인: IP 한도 초과 후에는 사용 중 여부를 알려주지 않는다")
    const blockedAgain = await signup.checkSignupPopPinAvailability(PIN_A)
    ok(!/이미 사용 중/.test(blockedAgain.message), "PIN 확인: 한도 초과 상태에서 실제 사용 중인 PIN 도 구분되지 않는다")
    setClientIp("10.2.0.2")
    ok((await signup.checkSignupPopPinAvailability(PIN_A)).available === false, "PIN 확인: 다른 IP 는 영향 없음")
    setClientIp("10.2.0.1")
    const signupAttempt = await signup.createSignupRequest({ loginId: "probe-user", email: "probe@harness.invalid", name: "n", department: "d", employeeNo: "", phone: "010", jobTitle: "j", password: "Probe#Pass12", popPin: PIN_A } as never)
    ok(signupAttempt.success === false && /너무 많습니다/.test(signupAttempt.message), "가입 신청의 PIN 중복 응답도 같은 IP 한도를 공유한다")
    ok(!(await prisma.loginHistory.count({ where: { tenantId: h.tenantId, loginId: lock.POP_PIN_CHECK_LOGIN_ID, ipAddress: "10.2.0.1" } })) === false, "PIN 확인 요청은 고정 식별자로만 기록(PIN 값 없음)")
    const probeRows = await prisma.loginHistory.findMany({ where: { tenantId: h.tenantId, loginId: lock.POP_PIN_CHECK_LOGIN_ID } })
    ok(!JSON.stringify(probeRows).includes(PIN_A), "PIN 확인 기록에 PIN 이 없다")
    setClientIp("10.2.0.1")
    res = await login("ip-user", PASSWORD, "10.2.0.1")
    ok(res.status === 200, "PIN 확인 기록은 비밀번호 로그인 IP 한도에 섞이지 않는다")
    setClientIp("127.0.0.1")

    // ── S-09: 임시 비밀번호 ──────────────────────────────────────────────────
    const samples = Array.from({ length: 2000 }, () => generateTempPassword())
    ok(samples.every((p) => p.length === 14 && validatePassword(p) === null), "임시 비밀번호: 14자, 비밀번호 정책(영문·숫자·특수문자) 통과")
    ok(new Set(samples).size === samples.length, "임시 비밀번호: 2000개 모두 서로 다름")
    ok(samples.every((p) => !/[lIO01]/.test(p)), "임시 비밀번호: 혼동 문자(l, I, O, 0, 1) 제외")
    const positions = new Map<number, Set<string>>()
    samples.forEach((p) => p.split("").forEach((c, i) => { if (!positions.has(i)) positions.set(i, new Set()); positions.get(i)!.add(c) }))
    ok(Array.from(positions.values()).every((set) => set.size > 15), "임시 비밀번호: 모든 자리에서 문자가 고르게 분포(고정 패턴 아님)")
    const passwordSource = readFileSync(join(process.cwd(), "src/lib/password.ts"), "utf8")
    const generatorSource = passwordSource.slice(passwordSource.indexOf("secureRandomInt"))
    ok(!/Math\.random/.test(generatorSource) && /getRandomValues/.test(generatorSource), "임시 비밀번호 생성은 Math.random 이 아니라 Web Crypto 를 사용")
    ok(!/Math\.random/.test(readFileSync(join(process.cwd(), "scripts/migrate-user-credentials.ts"), "utf8")), "사용자 이관 스크립트도 안전한 생성기를 공유")

    console.log(`\nlogin lockout / pop pin / temp password: ${passed} PASS`)
  } finally {
    await prisma.loginHistory.deleteMany({ where: { tenantId: h.tenantId } }).catch(() => undefined)
    await cleanupHarness(h)
    await prisma.$disconnect()
  }
}
main().catch((e) => { console.error(e); process.exit(1) })
