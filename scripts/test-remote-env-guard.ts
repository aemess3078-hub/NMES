/**
 * Phase 8-A 외부 저장소 접근 사고 재발 방지 테스트 (DB·네트워크 불필요, 합성 값만 사용).
 *   G1~G8  로컬 서버 실행 전 환경 점검(remote-env-guard): 사고 상황(.env.local 에 외부 값 + 변수 삭제)을 거부, 고정하면 통과, 값은 출력하지 않음
 *   L1~L3  안전 실행기(run-local-dev-server.js --check-only) 종료 코드
 *   A1~A4  앱 내부 fail-closed(external-service-guard): 로컬 시험 환경에서 외부 호스트 요청을 보내기 전에 거부, 실제 fetch 호출 0회
 *   S1     모든 외부 호출 지점이 가드를 쓴다(소스 검사)
 */
import assert from "node:assert/strict"
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { spawnSync } from "node:child_process"

process.env.NMES_RAW_SOURCE_READ = "1"
// 앱 코드(별칭 import)를 직접 불러오는 테스트(A3·A4)를 위해 별칭을 등록한다.
require("tsconfig-paths").register({ baseUrl: process.cwd(), paths: { "@/*": ["src/*"] } })
const guard = require("./helpers/remote-env-guard") as typeof import("./helpers/remote-env-guard")
const { assertExternalServiceAllowed, isLocalTestRuntime, ExternalServiceBlockedError } = require("../src/lib/safety/external-service-guard") as typeof import("../src/lib/safety/external-service-guard")

let pass = 0
async function t(name: string, fn: () => void | Promise<void>) {
  try { await fn(); pass++; console.log(`PASS ${name}`) } catch (e) { console.error(`FAIL ${name}:`, e instanceof Error ? e.message : e); process.exitCode = 1 }
}

// 합성 값(실제 키·URL 아님). 실제 청운 프로젝트 ref 는 가드의 알려진 목록 검사에만 쓴다.
const FAKE_REF = "abcdefghijklmnopqrst"
const KNOWN_REF = guard.KNOWN_REMOTE_REFS[0]
const FAKE_URL = `https://${FAKE_REF}.supabase.co`
const FAKE_SERVICE_KEY = "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJyb2xlIjoic2VydmljZV9yb2xlIn0.c2lnbmF0dXJlLXN5bnRoZXRpYw"
const FAKE_OPENAI = "sk-synthetic0000000000000000000000000000"
const FAKE_POOLER = "postgresql://user:pw@aws-0-ap-northeast-2.pooler.supabase.com:6543/postgres"

function projectWith(files: Record<string, string>): string {
  const dir = mkdtempSync(join(tmpdir(), "nmes-guard-"))
  for (const [name, text] of Object.entries(files)) writeFileSync(join(dir, name), text)
  return dir
}
const refused = (fn: () => unknown) => { try { fn(); return null } catch (e) { return e as Error & { code?: string; hits?: Array<{ key: string; kind: string }> } } }

async function main() {
  const incidentFiles = { ".env.local": `NEXT_PUBLIC_SUPABASE_URL=${FAKE_URL}\nSUPABASE_SERVICE_ROLE_KEY=${FAKE_SERVICE_KEY}\nDATABASE_URL=${FAKE_POOLER}\n` }
  const dir = projectWith(incidentFiles)
  const base: Record<string, string | undefined> = { DATABASE_URL: "postgresql://u:p@127.0.0.1:54329/x_test", NMES_TEST_DB_CONFIRM: "YES_LOCAL_TEST_DB" }

  await t("G1 사고 재현: .env.local 에 외부 값이 있고 변수를 '삭제'만 하면 실행을 거부한다", () => {
    const childEnv = { ...base } // NEXT_PUBLIC_SUPABASE_URL / SUPABASE_SERVICE_ROLE_KEY 는 없음(삭제한 것과 같다)
    const e = refused(() => guard.assertNoRemoteServiceEnv(dir, "development", childEnv))
    assert.ok(e && e.code === "REMOTE_ENV_REFUSED", "거부되어야 한다")
    const keys = (e!.hits ?? []).map((h) => h.key)
    assert.ok(keys.includes("NEXT_PUBLIC_SUPABASE_URL") && keys.includes("SUPABASE_SERVICE_ROLE_KEY"))
  })
  await t("G2 자리표시 값으로 고정하면(프로세스 환경변수가 파일을 덮는다) 통과한다", () => {
    const childEnv = { ...base, NEXT_PUBLIC_SUPABASE_URL: "http://127.0.0.1:9", SUPABASE_SERVICE_ROLE_KEY: "local-disabled" }
    guard.assertNoRemoteServiceEnv(dir, "development", childEnv)
  })
  await t("G3 거부 메시지·히트 목록에 URL·키·호스트 값이 들어 있지 않다(키 이름만)", () => {
    const e = refused(() => guard.assertNoRemoteServiceEnv(dir, "development", { ...base }))
    const text = `${e!.message} ${JSON.stringify(e!.hits)}`
    for (const secret of [FAKE_REF, FAKE_SERVICE_KEY, "pooler.supabase.com", "user:pw"]) assert.ok(!text.includes(secret), `값 노출: ${secret.slice(0, 8)}…`)
  })
  await t("G4 알려진 청운 프로젝트 ref 는 어떤 변수에 들어 있어도 거부한다", () => {
    const d = projectWith({ ".env": `SOME_NOTE=prefix-${KNOWN_REF}-suffix\n` })
    const e = refused(() => guard.assertNoRemoteServiceEnv(d, "development", { ...base }))
    assert.ok(e && (e.hits ?? []).some((h) => h.kind === "known-project-ref"))
    rmSync(d, { recursive: true, force: true })
  })
  await t("G5 OpenAI 키·Supabase 관리 토큰·원격 DB 호스트도 거부, 고정하면 통과", () => {
    const d = projectWith({ ".env.development.local": `OPENAI_API_KEY=${FAKE_OPENAI}\nSUPABASE_MANAGEMENT_ACCESS_TOKEN=sbp_${"a".repeat(30)}\nDIRECT_URL=${FAKE_POOLER}\n` })
    const e = refused(() => guard.assertNoRemoteServiceEnv(d, "development", { ...base }))
    const kinds = (e!.hits ?? []).map((h) => h.kind).sort()
    assert.deepEqual(kinds, ["management-token", "openai-key", "supabase-host"])
    guard.assertNoRemoteServiceEnv(d, "development", { ...base, OPENAI_API_KEY: "local-disabled", SUPABASE_MANAGEMENT_ACCESS_TOKEN: "local-disabled", DIRECT_URL: "postgresql://u:p@127.0.0.1:54329/x_test" })
    rmSync(d, { recursive: true, force: true })
  })
  await t("G6 운영(start) 모드는 .env.production.local 도 점검한다", () => {
    const d = projectWith({ ".env.production.local": `NEXT_PUBLIC_SUPABASE_URL=${FAKE_URL}\n` })
    assert.ok(refused(() => guard.assertNoRemoteServiceEnv(d, "production", { ...base })))
    assert.equal(refused(() => guard.assertNoRemoteServiceEnv(d, "development", { ...base })), null, "개발 모드는 이 파일을 읽지 않는다")
    rmSync(d, { recursive: true, force: true })
  })
  await t("G7 루프백 URL·로컬 DB·서명 시크릿은 오탐하지 않는다", () => {
    const d = projectWith({ ".env.local": `NEXT_PUBLIC_SUPABASE_URL=http://127.0.0.1:9\nDATABASE_URL=postgresql://u:p@localhost:54329/a_test\nJWT_SECRET=${FAKE_SERVICE_KEY}\n` })
    guard.assertNoRemoteServiceEnv(d, "development", { ...base })
    rmSync(d, { recursive: true, force: true })
  })
  await t("G8 점검할 .env 파일이 없으면 프로세스 환경변수만 본다(외부 값이 있으면 거부)", () => {
    const d = projectWith({})
    guard.assertNoRemoteServiceEnv(d, "development", { ...base })
    assert.ok(refused(() => guard.assertNoRemoteServiceEnv(d, "development", { ...base, NEXT_PUBLIC_SUPABASE_URL: FAKE_URL })))
    rmSync(d, { recursive: true, force: true })
  })

  // L: 안전 실행기(--check-only) — 자식 프로세스
  const launcher = join(process.cwd(), "scripts", "db", "run-local-dev-server.js")
  const run = (root: string, extra: Record<string, string> = {}) => spawnSync(process.execPath, [launcher, "--root", root, "--check-only"], { env: { ...process.env, ...extra }, encoding: "utf8" })
  await t("L1 안전 실행기: 점검할 수 없는 외부 값(고정 대상이 아닌 변수)이 .env 에 있으면 종료 코드 2, 출력에 값 없음", () => {
    const d = projectWith({ ".env.local": `EXTRA_STORAGE_ENDPOINT=${FAKE_URL}\n` })
    const r = run(d)
    assert.equal(r.status, 2, r.stderr)
    assert.ok(!`${r.stdout}${r.stderr}`.includes(FAKE_REF))
    rmSync(d, { recursive: true, force: true })
  })
  await t("L2 안전 실행기: 사고 파일(.env.local 의 Supabase URL·서비스 키)이 있어도 자리표시로 고정하므로 통과한다(.env.local 삭제에 의존하지 않음)", () => {
    const r = run(dir)
    // 사고 파일에는 DATABASE_URL 외부 값도 있지만 프로세스의 로컬 DATABASE_URL 이 덮는다
    assert.equal(r.status, 0, r.stderr)
  })
  await t("L3 안전 실행기: DATABASE_URL 이 로컬 *_test 가 아니면 종료 코드 2", () => {
    const r = run(dir, { DATABASE_URL: FAKE_POOLER, DIRECT_URL: FAKE_POOLER })
    assert.notEqual(r.status, 0)
    assert.ok(!`${r.stdout}${r.stderr}`.includes("pw@"))
  })

  // A: 앱 내부 fail-closed
  await t("A1 로컬 시험 환경에서 외부 호스트는 거부, 루프백은 허용", () => {
    const env = { DATABASE_URL: "postgresql://u:p@127.0.0.1:54329/x_test" }
    assert.ok(isLocalTestRuntime(env))
    assert.throws(() => assertExternalServiceAllowed(FAKE_URL, "파일 저장소", env), (e: Error) => e instanceof ExternalServiceBlockedError && /로컬 시험 환경/.test(e.message) && !e.message.includes(FAKE_REF))
    assert.throws(() => assertExternalServiceAllowed("https://api.openai.com", "OpenAI", env), ExternalServiceBlockedError)
    assertExternalServiceAllowed("http://127.0.0.1:9", "파일 저장소", env)
  })
  await t("A2 NMES_TEST_DB_CONFIRM 만 켜져 있어도 로컬 시험 환경으로 본다 / 원격 DB(운영)에서는 영향이 없다", () => {
    assert.ok(isLocalTestRuntime({ NMES_TEST_DB_CONFIRM: "YES_LOCAL_TEST_DB", DATABASE_URL: FAKE_POOLER }))
    assert.equal(isLocalTestRuntime({ DATABASE_URL: FAKE_POOLER }), false)
    assertExternalServiceAllowed(FAKE_URL, "파일 저장소", { DATABASE_URL: FAKE_POOLER }) // 운영: 통과(영향 없음)
  })
  await t("A3 사고 재현(앱 코드): 환경변수가 외부 저장소를 가리켜도 업로드·삭제·서명 URL 은 요청을 보내기 전에 거부된다(fetch 0회)", async () => {
    const saved = { url: process.env.NEXT_PUBLIC_SUPABASE_URL, key: process.env.SUPABASE_SERVICE_ROLE_KEY, f: globalThis.fetch }
    let calls = 0
    globalThis.fetch = (async () => { calls++; throw new Error("network must not be reached") }) as typeof fetch
    process.env.NEXT_PUBLIC_SUPABASE_URL = FAKE_URL
    process.env.SUPABASE_SERVICE_ROLE_KEY = FAKE_SERVICE_KEY
    try {
      assert.ok(isLocalTestRuntime(), "이 테스트는 로컬 시험 DB 에서만 실행된다")
      const storage = require("../src/lib/storage/attachment-storage") as typeof import("../src/lib/storage/attachment-storage")
      await assert.rejects(() => storage.uploadAttachmentFile("t/e/i/x.pdf", "application/pdf", new TextEncoder().encode("synthetic").buffer as ArrayBuffer), (e: Error) => /로컬 시험 환경/.test(e.message))
      const del = await storage.deleteAttachmentFile("t/e/i/x.pdf").catch((e: Error) => ({ ok: false, error: e.message }))
      assert.equal(del.ok, false)
      await assert.rejects(() => storage.createAttachmentSignedUrl("t/e/i/x.pdf"), (e: Error) => /로컬 시험 환경/.test(e.message))
      assert.equal(calls, 0, `fetch 호출 ${calls}회`)
    } finally {
      globalThis.fetch = saved.f
      if (saved.url === undefined) delete process.env.NEXT_PUBLIC_SUPABASE_URL; else process.env.NEXT_PUBLIC_SUPABASE_URL = saved.url
      if (saved.key === undefined) delete process.env.SUPABASE_SERVICE_ROLE_KEY; else process.env.SUPABASE_SERVICE_ROLE_KEY = saved.key
    }
  })
  await t("A4 Supabase 관리 API(백업 조회)도 로컬 시험 환경에서는 호출하지 않는다", async () => {
    const saved = { url: process.env.NEXT_PUBLIC_SUPABASE_URL, tok: process.env.SUPABASE_MANAGEMENT_ACCESS_TOKEN, f: globalThis.fetch }
    let calls = 0
    globalThis.fetch = (async () => { calls++; throw new Error("network must not be reached") }) as typeof fetch
    process.env.NEXT_PUBLIC_SUPABASE_URL = FAKE_URL
    process.env.SUPABASE_MANAGEMENT_ACCESS_TOKEN = `sbp_${"a".repeat(30)}`
    const origError = console.error
    console.error = () => undefined
    try {
      const backups = require("../src/lib/supabase-management/backups") as typeof import("../src/lib/supabase-management/backups")
      assert.equal(await backups.fetchSupabaseBackupsRaw(), null)
      assert.equal(calls, 0)
    } finally {
      console.error = origError
      globalThis.fetch = saved.f
      if (saved.url === undefined) delete process.env.NEXT_PUBLIC_SUPABASE_URL; else process.env.NEXT_PUBLIC_SUPABASE_URL = saved.url
      if (saved.tok === undefined) delete process.env.SUPABASE_MANAGEMENT_ACCESS_TOKEN; else process.env.SUPABASE_MANAGEMENT_ACCESS_TOKEN = saved.tok
    }
  })

  // S: 소스 검사 — 외부 호출 지점은 모두 가드를 쓴다
  await t("S1 외부 서비스(Supabase·OpenAI)를 쓰는 소스는 모두 가드를 호출한다", () => {
    const root = join(process.cwd(), "src")
    const walk = (d: string, acc: string[] = []): string[] => { for (const e of readdirSync(d, { withFileTypes: true })) { const p = join(d, e.name); if (e.isDirectory()) walk(p, acc); else if (/\.(ts|tsx)$/.test(e.name)) acc.push(p) } return acc }
    const missing: string[] = []
    for (const f of walk(root)) {
      if (f.endsWith("external-service-guard.ts")) continue
      const text = readFileSync(f, "utf8")
      const usesSupabaseUrl = /process\.env\.NEXT_PUBLIC_SUPABASE_URL/.test(text) && /fetch\(|MANAGEMENT_API_BASE/.test(text)
      const usesOpenAI = /new OpenAI\(/.test(text)
      if ((usesSupabaseUrl || usesOpenAI) && !/assertExternalServiceAllowed\(/.test(text)) missing.push(f.slice(root.length))
    }
    assert.deepEqual(missing, [], `가드 없는 외부 호출: ${missing.join(", ")}`)
  })

  rmSync(dir, { recursive: true, force: true })
  console.log(`\n${pass} passed`)
}
main().catch((e) => { console.error(e); process.exit(1) })
