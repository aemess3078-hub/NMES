#!/usr/bin/env node
/**
 * 로컬 전용 회귀 러너.  사용: npm run test:regression:local -- --out <결과 폴더>
 *
 * 안전 규칙
 *  1) 시작 전에 DATABASE_URL/DIRECT_URL 이 확인된 로컬 `*_test` DB 인지 가드로 검증한다(아니면 아무것도 실행하지 않음).
 *  2) 환경변수 어디에도 supabase/pooler 문자열이 있으면 중단한다.
 *  3) 고객사 Supabase project ref 가 소스에 하드코딩된 테스트는 **실행하지 않고 분리**한다.
 *     "가드가 막아 줄 것"이라는 가정으로 호출하지 않는다. (원격 접속 가능성이 있는 파일은 목록에 이유와 함께 남긴다.)
 *  4) 브라우저 스모크(f22/f23)는 원격 환경 의존이라 제외한다.
 */
const fs = require("fs")
const path = require("path")
const { spawnSync } = require("child_process")
const { evaluateLocalTestDb, mask } = require("../helpers/local-test-db-guard")

const root = process.cwd()
const outFlag = process.argv.indexOf("--out")
const outDir = outFlag >= 0 ? process.argv[outFlag + 1] : path.join(root, "test-results", "regression-local")
fs.mkdirSync(outDir, { recursive: true })

const REF_PATTERN = /exampleprojectref0001|exampleprojectref0002|[a-z0-9]{20}\.supabase\.(co|com)|[a-z0-9]{20}\.pooler\.supabase|aws-\d+-[a-z0-9-]+\.pooler\.supabase\.com/
// 거부 동작 자체를 검증하는 순수 단위 테스트(연결 없음) — 문자열을 "거부해야 할 입력"으로만 사용한다.
// test-remote-env-guard: 합성 외부 URL·키 문자열을 "거부해야 할 입력"으로만 쓰고 네트워크 호출은 가짜 fetch 로 막는 단위 테스트(Phase 8-A).
const REF_ALLOWLIST = new Set(["scripts/test-local-test-db-guard.js", "scripts/test-remote-env-guard.ts"])

function fail(message) {
  console.error(`REFUSED: ${message}`)
  process.exit(2)
}

// ── 1) DB 연결 격리 확인 ────────────────────────────────────────────────────
const guard = evaluateLocalTestDb(process.env)
if (!guard.ok) fail(`local test DB guard failed:\n  - ${guard.errors.map(mask).join("\n  - ")}`)
for (const [key, value] of Object.entries(process.env)) {
  if (/supabase|pooler\.supabase/i.test(`${key}=${value ?? ""}`) && !/^NMES_REGRESSION_/.test(key)) fail(`environment variable ${key} references Supabase; unset it first`)
}
console.log(`DB isolation OK: ${guard.info.host}:${guard.info.port}/${guard.info.db}`)

// ── 2) 대상 선정 ────────────────────────────────────────────────────────────
const pkg = JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8"))
const entries = []
for (const [name, command] of Object.entries(pkg.scripts)) {
  if (!/^(test:|check:)/.test(name)) continue
  const file = (command.match(/scripts\/[\w./-]+\.(?:ts|js)/) || [])[0] || null
  entries.push({ name, command, file })
}
const included = []
const separated = []
for (const e of entries) {
  if (e.name === "test:regression:local") continue // 러너 자신
  // 브라우저 스모크는 실행 중인 로컬 서버가 필요하므로 이 러너 대신 test:browser-smoke:local 이 담당한다.
  if (/browser-smoke/.test(e.name)) { separated.push({ ...e, reason: "browser smoke — run by scripts/db/run-browser-smoke-local.js (needs a local server)" }); continue }
  if (e.name === "check:auth-env") { e.special = "auth-env"; included.push(e); continue }
  if (e.file && fs.existsSync(path.join(root, e.file))) {
    const source = fs.readFileSync(path.join(root, e.file), "utf8")
    // Phase 6: 고객 ref 문자열이 "거부 대상 상수/단위 입력"으로만 남고 로컬 *_test 가드로 실행되는 파일은 분리하지 않는다.
    const localGuarded = /evaluateLocalTestDb\(|assertLocalTestDb(OrExit)?\(/.test(source) || /^(test-backup-management|test-progress-semantics-integrity)\.ts$/.test(path.basename(e.file))
    if (REF_PATTERN.test(source) && !REF_ALLOWLIST.has(e.file) && !localGuarded) {
      separated.push({ ...e, reason: "customer Supabase project ref hard-coded in source" })
      continue
    }
  }
  included.push(e)
}

// ── 3) 실행 ─────────────────────────────────────────────────────────────────
const testEnv = {
  ...process.env,
  JWT_SECRET: process.env.JWT_SECRET || "test-only-jwt-secret-for-regression-0123456789",
  POP_PIN_SECRET: process.env.POP_PIN_SECRET || "test-only-pin-secret-0123456789",
  POP_WORKER_SESSION_SECRET: process.env.POP_WORKER_SESSION_SECRET || "test-only-pop-session-secret-0123456789",
  DEFAULT_TENANT_ID: process.env.DEFAULT_TENANT_ID || "tenant-test",
  AI_ENABLED: "false",
  // 소스 텍스트 검사 테스트가 "<이름>.actions.ts + <이름>.internal.ts" 를 한 모듈로 읽게 한다(Phase 8-A, scripts/helpers/source-with-internal.js).
  NODE_OPTIONS: [process.env.NODE_OPTIONS, `--require "${path.join(root, "scripts", "helpers", "source-with-internal.js").split(path.sep).join("/")}"`].filter(Boolean).join(" "),
}
delete testEnv.OPENAI_API_KEY

const results = []
for (const e of included) {
  const started = Date.now()
  let env = testEnv
  let run
  if (e.special === "auth-env") {
    // 환경변수 검사 도구: 약한 값/누락을 실제로 거부하는지가 아니라 "유효한 테스트 환경이면 통과"하는지 확인한다.
    const strong = "a1b2c3d4e5f60718293a4b5c6d7e8f90a1b2c3d4e5f60718"
    env = { ...testEnv, JWT_SECRET: strong + "00", POP_PIN_SECRET: strong, POP_WORKER_SESSION_SECRET: strong }
  }
  run = spawnSync(`npm run -s ${e.name}`, { cwd: root, env, encoding: "utf8", shell: true, timeout: 300000, maxBuffer: 64 * 1024 * 1024 })
  const output = `${run.stdout ?? ""}${run.stderr ?? ""}`
  const pass = (output.match(/^PASS\b/gm) || []).length
  const status = run.status === 0 ? "PASS" : run.error && run.error.code === "ETIMEDOUT" ? "TIMEOUT" : "FAIL"
  fs.writeFileSync(path.join(outDir, `${e.name.replace(/[:]/g, "_")}.log`), output)
  results.push({ name: e.name, status, passLines: pass, seconds: Math.round((Date.now() - started) / 1000) })
  console.log(`${status.padEnd(7)} ${e.name} (${pass} PASS lines, ${results[results.length - 1].seconds}s)`)
}

fs.writeFileSync(path.join(outDir, "summary.json"), JSON.stringify({ takenAt: new Date().toISOString(), database: guard.info.db, results, separated: separated.map(({ name, file, reason }) => ({ name, file, reason })) }, null, 2))
const failed = results.filter((r) => r.status !== "PASS")
console.log(`\nincluded=${included.length} passed=${results.length - failed.length} failed=${failed.length} separated=${separated.length}`)
for (const s of separated) console.log(`SEPARATED ${s.name}: ${s.reason}`)
for (const f of failed) console.log(`FAILED ${f.name}`)
process.exit(failed.length === 0 ? 0 : 1)
