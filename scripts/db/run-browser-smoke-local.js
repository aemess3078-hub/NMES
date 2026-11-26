#!/usr/bin/env node
/**
 * 로컬 브라우저 스모크 러너 (F22/F23). 사용: npm run test:browser-smoke:local
 *
 * 안전 규칙
 *  - DATABASE_URL/DIRECT_URL 이 확인된 로컬 `*_test` DB 가 아니면 아무것도 시작하지 않는다.
 *  - 개발 서버는 127.0.0.1 에만 바인딩하고, 이 러너가 시작한 프로세스만 종료한다.
 *  - Supabase/OpenAI 관련 환경변수는 서버·테스트 프로세스에서 제거한다.
 *  - 테스트 전용 사업장/테넌트 행이 없으면 DEFAULT_TENANT_ID 로 하나 만든다(로컬 *_test DB 한정).
 */
const { spawn, spawnSync } = require("child_process")
const http = require("http")
const path = require("path")
const { evaluateLocalTestDb, mask } = require("../helpers/local-test-db-guard")

const root = process.cwd()
const guard = evaluateLocalTestDb(process.env)
if (!guard.ok) {
  console.error(`REFUSED: local test DB guard failed:\n  - ${guard.errors.map(mask).join("\n  - ")}`)
  process.exit(2)
}
for (const [key, value] of Object.entries(process.env)) {
  if (/supabase|pooler\.supabase/i.test(`${key}=${value ?? ""}`)) {
    console.error(`REFUSED: environment variable ${key} references Supabase; unset it first`)
    process.exit(2)
  }
}

const port = Number(process.env.NMES_SMOKE_PORT || 3118)
const baseUrl = `http://127.0.0.1:${port}`
const tenantId = process.env.DEFAULT_TENANT_ID || "tenant-smoke-test"
const env = {
  ...process.env,
  JWT_SECRET: process.env.JWT_SECRET || "test-only-jwt-secret-for-smoke-0123456789abcdef",
  POP_PIN_SECRET: process.env.POP_PIN_SECRET || "test-only-pin-secret-0123456789",
  POP_WORKER_SESSION_SECRET: process.env.POP_WORKER_SESSION_SECRET || "test-only-pop-session-secret-0123456789",
  DEFAULT_TENANT_ID: tenantId,
  AI_ENABLED: "false",
  NEXT_TELEMETRY_DISABLED: "1",
  NEXT_PUBLIC_BRAND: process.env.NEXT_PUBLIC_BRAND || "newmes", // 생산진행 현황은 NewMES 브랜드 전용 페이지
}
delete env.OPENAI_API_KEY
// 값을 지우기만 하면 Next 가 프로젝트의 .env.local 에서 실제 Supabase 값을 다시 읽는다(Phase 8-A 에서 실제로 발생).
// 이미 정의된 환경변수는 .env 파일이 덮어쓰지 않으므로, 외부 서비스 값은 닿을 수 없는 로컬 자리표시 값으로 고정한다.
env.NEXT_PUBLIC_SUPABASE_URL = "http://127.0.0.1:9"
env.NEXT_PUBLIC_SUPABASE_ANON_KEY = "local-disabled"
env.SUPABASE_SERVICE_ROLE_KEY = "local-disabled"
env.SUPABASE_MANAGEMENT_ACCESS_TOKEN = "local-disabled"
env.OPENAI_API_KEY = "local-disabled"

// fail-closed: Next 가 실제로 쓰게 될 환경(.env 파일 + 위 환경변수)에 외부 서비스 값이 남아 있으면 서버를 띄우지 않는다.
try {
  require("../helpers/remote-env-guard").assertNoRemoteServiceEnv(root, "development", env)
} catch (e) {
  console.error(e.message)
  process.exit(2)
}

function ensureTenant() {
  const script = `
    const { PrismaClient } = require("@prisma/client")
    const prisma = new PrismaClient()
    prisma.tenant.upsert({ where: { id: ${JSON.stringify(tenantId)} }, update: {}, create: { id: ${JSON.stringify(tenantId)}, code: ${JSON.stringify(tenantId)}, name: "smoke test tenant" } })
      .then(() => prisma.$disconnect()).catch((e) => { console.error(e.message); process.exit(1) })`
  const r = spawnSync(process.execPath, ["-e", script], { cwd: root, env, encoding: "utf8" })
  if (r.status !== 0) {
    console.error(`tenant setup failed: ${mask(r.stderr || r.stdout)}`)
    process.exit(1)
  }
}

function waitForServer(timeoutMs) {
  const started = Date.now()
  return new Promise((resolve, reject) => {
    const tick = () => {
      const req = http.get(`${baseUrl}/login`, (res) => { res.resume(); resolve() })
      req.on("error", () => (Date.now() - started > timeoutMs ? reject(new Error("dev server did not start")) : setTimeout(tick, 1500)))
    }
    tick()
  })
}

async function main() {
  ensureTenant()
  const nextBin = path.join(root, "node_modules/next/dist/bin/next")
  const server = spawn(process.execPath, [nextBin, "dev", "-p", String(port), "-H", "127.0.0.1"], { cwd: root, env, stdio: ["ignore", "pipe", "pipe"] })
  server.stdout.on("data", () => {})
  server.stderr.on("data", () => {})
  let code = 0
  try {
    await waitForServer(180000)
    // 첫 컴파일 지연을 흡수하기 위해 두 페이지를 미리 호출
    for (const p of ["/login", "/app/mes/project-progress"]) await new Promise((r) => http.get(`${baseUrl}${p}`, (res) => { res.resume(); res.on("end", r) }).on("error", r))
    for (const name of ["test:f22-browser-smoke", "test:f23-browser-smoke"]) {
      const key = name.includes("f22") ? "F22_SMOKE_BASE_URL" : "F23_SMOKE_BASE_URL"
      const run = spawnSync(`npm run -s ${name}`, { cwd: root, env: { ...env, [key]: baseUrl }, encoding: "utf8", shell: true, timeout: 420000, maxBuffer: 64 * 1024 * 1024 })
      const out = `${run.stdout ?? ""}${run.stderr ?? ""}`
      console.log(`${run.status === 0 ? "PASS   " : "FAIL   "} ${name}`)
      if (run.status !== 0) {
        code = 1
        const lines = out.split(/\r?\n/)
        console.log(lines.filter((l) => /diagnostic/.test(l)).join("\n"))
        console.log(lines.slice(-25).join("\n"))
      }
    }
  } catch (error) {
    console.error(error.message)
    code = 1
  } finally {
    spawnSync("taskkill", ["/pid", String(server.pid), "/T", "/F"], { stdio: "ignore" })
  }
  process.exit(code)
}
main()
