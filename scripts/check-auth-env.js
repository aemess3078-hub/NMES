#!/usr/bin/env node
/**
 * 배포 전 필수 인증 환경변수 검증 (H-23).
 *
 *   node scripts/check-auth-env.js                 # 현재 프로세스 환경변수 검사
 *   node scripts/check-auth-env.js --file .env.production.local   # dotenv 파일 검사(값은 출력하지 않음)
 *
 * - 값(비밀)은 어떤 경우에도 출력하지 않는다. 이름, 상태(OK/MISSING/WEAK), 길이 범위만 출력한다.
 * - JWT_SECRET 이 없으면 middleware 가 /app 전체를 503 으로 차단하므로(fail-closed) 배포 전에 반드시 통과해야 한다.
 * - 종료 코드: 0 = 통과, 1 = 필수 항목 누락/취약.
 */
const fs = require("fs")

const REQUIRED = [
  { name: "JWT_SECRET", min: 32, why: "세션 JWT 서명/검증 (없으면 /app 전체 차단)" },
  { name: "POP_PIN_SECRET", min: 16, why: "POP PIN 해시" },
  { name: "POP_WORKER_SESSION_SECRET", min: 16, why: "POP 작업자 세션 서명" },
  { name: "DATABASE_URL", min: 1, why: "DB 연결" },
]
const PLACEHOLDER = /^(changeme|change-me|secret|password|test|example|your[-_ ]?secret|xxx+|<.*>|todo)$/i

function parseDotenv(text) {
  const out = {}
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim()
    if (!line || line.startsWith("#")) continue
    const eq = line.indexOf("=")
    if (eq < 1) continue
    let value = line.slice(eq + 1).trim()
    if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) value = value.slice(1, -1)
    out[line.slice(0, eq).trim()] = value
  }
  return out
}

function evaluate(env) {
  const results = []
  for (const item of REQUIRED) {
    const value = env[item.name]
    if (value === undefined || value === "") {
      results.push({ name: item.name, status: "MISSING", why: item.why })
    } else if (value.length < item.min || PLACEHOLDER.test(value)) {
      results.push({ name: item.name, status: "WEAK", why: `${item.why} — 최소 ${item.min}자, 예시/기본값 금지` })
    } else {
      results.push({ name: item.name, status: "OK", why: item.why })
    }
  }
  // 비밀값이 브라우저로 노출되는 NEXT_PUBLIC_* 이름으로 설정된 경우
  for (const name of Object.keys(env)) {
    if (/^NEXT_PUBLIC_.*(SECRET|SERVICE_ROLE|PIN|PASSWORD|PRIVATE)/i.test(name)) {
      results.push({ name, status: "EXPOSED", why: "NEXT_PUBLIC_* 은 브라우저에 노출된다. 비밀값에 사용 금지" })
    }
  }
  return results
}

function run(argv, processEnv) {
  const fileIdx = argv.indexOf("--file")
  let env = processEnv
  if (fileIdx >= 0) {
    const file = argv[fileIdx + 1]
    if (!file || !fs.existsSync(file)) {
      console.error(`환경 파일을 찾을 수 없습니다: ${file ?? "(경로 없음)"}`)
      return { code: 1, results: [] }
    }
    env = parseDotenv(fs.readFileSync(file, "utf8"))
  }
  const results = evaluate(env)
  for (const r of results) console.log(`${r.status.padEnd(8)} ${r.name.padEnd(28)} ${r.why}`)
  const failed = results.filter((r) => r.status !== "OK")
  console.log(failed.length === 0 ? "\n필수 인증 환경변수 검증 통과" : `\n검증 실패: ${failed.length}개 항목. 배포하지 마십시오.`)
  return { code: failed.length === 0 ? 0 : 1, results }
}

module.exports = { evaluate, parseDotenv, run, REQUIRED }

if (require.main === module) process.exit(run(process.argv.slice(2), process.env).code)
