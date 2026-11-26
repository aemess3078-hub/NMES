#!/usr/bin/env node
/**
 * 로컬 시험 DB 로만 Next 서버(dev/start)를 띄우는 안전 실행기 (Phase 8-A 외부 저장소 접근 사고 재발 방지).
 *
 *   node scripts/db/run-local-dev-server.js [--mode dev|start] [--port 3200] [--root <프로젝트 폴더>] [--check-only]
 *
 * 1) DATABASE_URL 이 로컬 `*_test` DB 인지 확인한다(local-test-db-guard).
 * 2) 외부 서비스 환경변수(Supabase·OpenAI)를 닿을 수 없는 로컬 자리표시 값으로 고정한다.
 * 3) "Next 가 실제로 쓰게 될 환경"(.env 파일들 + 프로세스 환경변수)에 외부 서비스 값이 하나라도 남아 있으면 **실행을 거부**한다
 *    (remote-env-guard). `.env.local` 을 지웠는지, 값을 덮어썼는지에 의존하지 않는다.
 * --check-only 는 점검만 하고 서버를 띄우지 않는다(테스트용).
 * 값은 어떤 출력에도 넣지 않는다(키 이름만).
 */
const path = require("node:path")
const { spawn } = require("node:child_process")
const { assertLocalTestDbOrExit } = require("../helpers/local-test-db-guard")
const { assertNoRemoteServiceEnv } = require("../helpers/remote-env-guard")

function arg(name, fallback) {
  const i = process.argv.indexOf(`--${name}`)
  return i >= 0 && process.argv[i + 1] && !process.argv[i + 1].startsWith("--") ? process.argv[i + 1] : fallback
}

const root = path.resolve(arg("root", process.cwd()))
const mode = arg("mode", "dev") === "start" ? "start" : "dev"
const port = arg("port", mode === "start" ? "3201" : "3200")
const checkOnly = process.argv.includes("--check-only")

assertLocalTestDbOrExit()

const env = { ...process.env, NEXT_TELEMETRY_DISABLED: "1", AI_ENABLED: "false" }
env.NEXT_PUBLIC_SUPABASE_URL = "http://127.0.0.1:9"
env.NEXT_PUBLIC_SUPABASE_ANON_KEY = "local-disabled"
env.SUPABASE_SERVICE_ROLE_KEY = "local-disabled"
env.SUPABASE_MANAGEMENT_ACCESS_TOKEN = "local-disabled"
env.OPENAI_API_KEY = "local-disabled"

try {
  const result = assertNoRemoteServiceEnv(root, mode === "start" ? "production" : "development", env)
  console.error(`[local-dev-server] 외부 서비스 값 없음 확인(점검한 .env 파일: ${result.checkedFiles.join(", ") || "없음"})`)
} catch (e) {
  console.error(e.message)
  process.exit(2)
}

if (checkOnly) process.exit(0)

const nextBin = path.join(root, "node_modules", "next", "dist", "bin", "next")
const child = spawn(process.execPath, [nextBin, mode === "start" ? "start" : "dev", "-p", port, "-H", "127.0.0.1"], { cwd: root, env, stdio: "inherit" })
child.on("exit", (code) => process.exit(code ?? 0))
