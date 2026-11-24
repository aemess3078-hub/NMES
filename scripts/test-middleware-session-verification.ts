/**
 * S-17 / H-21: middleware 세션 JWT 검증 테스트.
 * - 테스트 전용 비밀값만 사용한다(운영 JWT_SECRET 사용 금지).
 * - 실제 로그인 토큰 생성 경로(src/lib/jwt.ts signAuthToken, jsonwebtoken)로 만든 토큰이
 *   Edge 검증을 통과하는지(호환성), 위조/만료/alg none 이 거부되는지, middleware 응답이 기대대로인지 확인한다.
 */
import { readFileSync } from "node:fs"
import { join } from "node:path"
import { register } from "tsconfig-paths"

register({ baseUrl: process.cwd(), paths: { "@/*": ["src/*"] } })

const TEST_SECRET = "test-only-middleware-secret-0123456789"
process.env.JWT_SECRET = TEST_SECRET
delete process.env.NMES_SESSION_STRICT

// eslint-disable-next-line @typescript-eslint/no-var-requires
const jwt = require("jsonwebtoken") as typeof import("jsonwebtoken")
const { signAuthToken } = require("../src/lib/jwt") as typeof import("../src/lib/jwt")
const { verifySessionJwtEdge } = require("../src/lib/jwt-edge") as typeof import("../src/lib/jwt-edge")
const { NextRequest } = require("next/server") as typeof import("next/server")
const { middleware, config } = require("../src/middleware") as typeof import("../src/middleware")

let passed = 0
let failed = 0
function check(condition: boolean, label: string) {
  if (condition) { passed++; console.log(`PASS ${label}`) } else { failed++; console.error(`FAIL ${label}`) }
}

const payload = {
  profileId: "profile-test-1",
  tenantId: "tenant-test",
  loginId: "tester",
  name: "Tester",
  role: "OWNER",
  mustChangePw: false,
}
const now = Math.floor(Date.now() / 1000)

function b64url(input: string | Buffer) {
  return Buffer.from(input).toString("base64url")
}
function forge(header: object, body: object, signature = "") {
  return `${b64url(JSON.stringify(header))}.${b64url(JSON.stringify(body))}.${signature}`
}

async function main() {
  // ── 호환성: 실제 로그인 경로의 토큰 ────────────────────────────────────────
  const real = signAuthToken(payload)
  const okResult = await verifySessionJwtEdge(real, TEST_SECRET)
  check(okResult.ok === true, "signAuthToken 으로 만든 실제 토큰이 Edge 검증을 통과한다")
  check(okResult.ok && okResult.payload.profileId === payload.profileId && okResult.payload.role === "OWNER", "payload 필드가 보존된다")

  // ── 거부 케이스 ───────────────────────────────────────────────────────────
  const reject = async (token: string | undefined | null, reason: string, label: string, secret: string | null = TEST_SECRET, at = now) => {
    const r = await verifySessionJwtEdge(token, secret, at)
    check(r.ok === false && r.reason === reason, `${label} → ${reason} (실제: ${r.ok ? "ok" : r.reason})`)
  }

  await reject(undefined, "malformed", "토큰 없음")
  await reject("", "malformed", "빈 문자열")
  await reject("abc", "malformed", "점 구분 없는 문자열")
  await reject("a.b", "malformed", "세그먼트 2개")
  await reject("a.b.c.d", "malformed", "세그먼트 4개")
  await reject("..", "malformed", "빈 세그먼트")
  await reject("!!!.@@@.###", "malformed", "base64url 아닌 문자")
  await reject(`${b64url("not json")}.${b64url("{}")}.${b64url("x")}`, "malformed", "헤더가 JSON 아님")

  const tampered = real.split(".")
  const tamperedPayload = b64url(JSON.stringify({ ...payload, role: "OWNER", profileId: "someone-else", exp: now + 3600 }))
  await reject(`${tampered[0]}.${tamperedPayload}.${tampered[2]}`, "bad-signature", "payload 변조(서명 유지)")
  await reject(`${tampered[0]}.${tampered[1]}.${b64url("0".repeat(32))}`, "bad-signature", "서명 교체")
  const flipped = real.slice(0, -2) + (real.endsWith("A") ? "B" : "A") + real.slice(-1)
  await reject(flipped, "bad-signature", "서명 마지막 문자 변경")

  const otherSecret = jwt.sign(payload, "another-secret-value", { expiresIn: 3600 })
  await reject(otherSecret, "bad-signature", "다른 비밀값으로 서명한 토큰")

  {
    // 서명 세그먼트가 비어 있는 alg=none 토큰은 형식 검사에서 먼저 거부된다(어느 쪽이든 거부).
    const r = await verifySessionJwtEdge(forge({ alg: "none", typ: "JWT" }, { ...payload, exp: now + 3600 }), TEST_SECRET)
    check(r.ok === false && (r.reason === "malformed" || r.reason === "unsupported-alg"), `alg=none (서명 없음) 거부 (실제: ${r.ok ? "ok" : r.reason})`)
  }
  await reject(forge({ alg: "none", typ: "JWT" }, { ...payload, exp: now + 3600 }, b64url("x")), "unsupported-alg", "alg=none (서명 있음)")
  await reject(forge({ alg: "HS512", typ: "JWT" }, { ...payload, exp: now + 3600 }, b64url("x")), "unsupported-alg", "alg=HS512 (허용 목록 밖)")
  await reject(forge({ alg: "RS256", typ: "JWT" }, { ...payload, exp: now + 3600 }, b64url("x")), "unsupported-alg", "alg=RS256 (알고리즘 혼동 공격)")
  await reject(forge({ typ: "JWT" }, { ...payload, exp: now + 3600 }, b64url("x")), "unsupported-alg", "alg 없음")

  const expired = jwt.sign({ ...payload }, TEST_SECRET, { expiresIn: -10 })
  await reject(expired, "expired", "만료 토큰")
  const edge = jwt.sign({ ...payload }, TEST_SECRET, { expiresIn: 60 })
  const edgeExp = (jwt.decode(edge) as { exp: number }).exp
  await reject(edge, "expired", "만료 시각 정확히 도달", TEST_SECRET, edgeExp)
  check((await verifySessionJwtEdge(edge, TEST_SECRET, edgeExp - 1)).ok === true, "만료 1초 전은 유효")

  const noExp = jwt.sign(payload, TEST_SECRET) // exp 없음 (이 시스템은 항상 exp 를 넣는다)
  await reject(noExp, "expired", "exp 없는 서명 토큰")
  const future = jwt.sign(payload, TEST_SECRET, { expiresIn: 3600, notBefore: 600 })
  await reject(future, "not-yet-valid", "nbf 미도래 토큰")
  await reject(jwt.sign({ tenantId: "t" }, TEST_SECRET, { expiresIn: 3600 }), "invalid-payload", "profileId 없는 서명 토큰")
  await reject(jwt.sign({ profileId: "p" }, TEST_SECRET, { expiresIn: 3600 }), "invalid-payload", "tenantId 없는 서명 토큰")
  await reject(real, "no-secret", "JWT_SECRET 없음", null)
  await reject(real, "no-secret", "JWT_SECRET 빈 문자열", "")

  // ── Node 측 verifyAuthToken 과 판정 일치 ───────────────────────────────────
  const { verifyAuthToken } = require("../src/lib/jwt") as typeof import("../src/lib/jwt")
  for (const [label, token] of [["valid", real], ["expired", expired], ["tampered", `${tampered[0]}.${tamperedPayload}.${tampered[2]}`], ["other-secret", otherSecret], ["none", forge({ alg: "none" }, { ...payload, exp: now + 3600 })]] as const) {
    const edgeOk = (await verifySessionJwtEdge(token, TEST_SECRET)).ok
    const nodeOk = verifyAuthToken(token) !== null
    check(edgeOk === nodeOk, `Edge 판정 = Node verifyAuthToken 판정 (${label}: ${edgeOk})`)
  }

  // ── middleware 동작 ───────────────────────────────────────────────────────
  const call = async (path: string, cookie?: string, method = "GET") => {
    const headers = new Headers()
    if (cookie !== undefined) headers.set("cookie", `nmes-session=${cookie}`)
    const res = await middleware(new NextRequest(`http://localhost:3000${path}`, { method, headers }))
    return { status: res.status, location: res.headers.get("location"), next: res.headers.get("x-middleware-next") === "1", res }
  }

  const noCookieApp = await call("/app/mes/production")
  check(noCookieApp.status === 307 && noCookieApp.location === "http://localhost:3000/login", "쿠키 없음 + /app → /login (기존 동작 유지)")

  const validApp = await call("/app/mes/production", real)
  check(validApp.next && validApp.status === 200, "유효 세션 + /app → 통과")
  check(validApp.res.headers.get("x-middleware-request-x-nmes-pathname") === "/app/mes/production", "x-nmes-pathname 헤더 전달 유지")

  for (const [label, token] of [["만료", expired], ["변조", `${tampered[0]}.${tamperedPayload}.${tampered[2]}`], ["alg none", forge({ alg: "none" }, { ...payload, exp: now + 3600 })], ["쓰레기 값", "garbage"], ["다른 비밀값", otherSecret]] as const) {
    const r = await call("/app/mes/production", token)
    check(r.status === 307 && !!r.location && r.location.includes("/api/auth/clear-session") && r.location.includes("next=%2Flogin") && r.location.includes("reason=session-expired"), `${label} 쿠키 + /app → clear-session 으로 이동`)
  }
  const postBad = await call("/app/mes/production", "garbage", "POST")
  check(postBad.status === 303 && !!postBad.location?.includes("/api/auth/clear-session"), "무효 쿠키 + POST(서버 액션) → 303 clear-session (GET 전환)")

  const validLogin = await call("/login", real)
  check(validLogin.status === 307 && validLogin.location === "http://localhost:3000/app", "유효 세션 + /login → /app (기존 동작 유지)")
  const badLogin = await call("/login", "garbage")
  check(badLogin.next && badLogin.status === 200, "무효 쿠키 + /login → 리다이렉트 없이 로그인 화면 (루프 방지)")
  const expiredLogin = await call("/login", expired)
  check(expiredLogin.next, "만료 쿠키 + /login → 로그인 화면")
  const noCookieLogin = await call("/login")
  check(noCookieLogin.next, "쿠키 없음 + /login → 로그인 화면")

  // ── H-23(확정): JWT_SECRET 부재 → 보호 경로 fail-closed ───────────────────
  delete process.env.JWT_SECRET
  const origError = console.error
  const logs: string[] = []
  console.error = (...args: unknown[]) => { logs.push(args.map(String).join(" ")) }
  const noSecretWithCookie = await call("/app/x", real)
  const noSecretNoCookie = await call("/app/x")
  const noSecretLogin = await call("/login", real)
  console.error = origError
  check(noSecretWithCookie.status === 503 && !noSecretWithCookie.location, "H-23: JWT_SECRET 부재 + 유효해 보이는 쿠키 + /app → 503 차단(리다이렉트 없음)")
  check(noSecretNoCookie.status === 503, "H-23: JWT_SECRET 부재 + 쿠키 없음 + /app → 503")
  const bodyText = await (await middleware(new NextRequest("http://localhost:3000/app/x"))).text()
  check(/서버 인증 설정 오류/.test(bodyText) && !bodyText.includes(TEST_SECRET) && !bodyText.includes(real), "H-23: 503 응답 본문은 설정 오류 안내만 포함하고 비밀값·토큰을 담지 않는다")
  check(noSecretLogin.next && noSecretLogin.status === 200, "H-23: JWT_SECRET 부재여도 /login 은 리다이렉트 없이 표시(루프 방지)")
  check(logs.length === 1 && !logs.join(" ").includes(TEST_SECRET) && !logs.join(" ").includes(real), "H-23: 서버 로그는 1회, 비밀값·토큰 미포함")
  process.env.JWT_SECRET = TEST_SECRET
  process.env.NMES_SESSION_STRICT = "false"
  const stillClosed = await (async () => { delete process.env.JWT_SECRET; const r = await call("/app/x", real); process.env.JWT_SECRET = TEST_SECRET; return r })()
  check(stillClosed.status === 503, "H-23: 완화 플래그(NMES_SESSION_STRICT) 같은 우회 설정이 없다 — 항상 fail-closed")
  delete process.env.NMES_SESSION_STRICT

  // ── 범위 불변: matcher / 보호 경로 ────────────────────────────────────────
  check(JSON.stringify(config.matcher) === JSON.stringify(["/app/:path*", "/login"]), "matcher 불변(/app, /login 만) — /api, /pop, /kiosk, light API, NCWatch 는 middleware 대상 아님")
  const src = readFileSync(join(process.cwd(), "src/middleware.ts"), "utf8")
  check(!/equipment-monitor|kiosk|\/pop|ncwatch/i.test(src), "middleware 소스에 키오스크/모니터링/POP/NCWatch 경로 분기 없음")
  const edgeSrc = readFileSync(join(process.cwd(), "src/lib/jwt-edge.ts"), "utf8")
  check(!/from ["']jsonwebtoken["']|require\(["']jsonwebtoken["']\)/.test(edgeSrc), "jwt-edge 는 jsonwebtoken(Node crypto)에 의존하지 않는다")
  const jwtSrc = readFileSync(join(process.cwd(), "src/lib/jwt.ts"), "utf8")
  check(/jwt\.sign\(payload, getJwtSecret\(\), \{ expiresIn: TOKEN_EXPIRY_SECONDS \}\)/.test(jwtSrc), "토큰 발급(signAuthToken) 방식 불변")

  console.log(`\nmiddleware session verification: ${passed} passed, ${failed} failed`)
  if (failed > 0) process.exit(1)
}

main().catch((error) => { console.error(error); process.exit(1) })
