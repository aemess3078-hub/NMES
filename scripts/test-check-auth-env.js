const assert = require("assert")
const { evaluate, parseDotenv } = require("./check-auth-env")
let passed = 0
function ok(cond, label) { assert.ok(cond, label); passed++; console.log(`PASS ${label}`) }

const strong = "x".repeat(64).replace(/x/g, (_, i) => "abcdef0123456789"[i % 16])
const base = { JWT_SECRET: strong, POP_PIN_SECRET: strong, POP_WORKER_SESSION_SECRET: strong, DATABASE_URL: "postgresql://u:p@localhost/db_test" }
const status = (env, name) => evaluate(env).find((r) => r.name === name)?.status

ok(evaluate(base).every((r) => r.status === "OK"), "정상 환경은 모두 OK")
ok(status({ ...base, JWT_SECRET: undefined }, "JWT_SECRET") === "MISSING", "JWT_SECRET 없음 → MISSING")
ok(status({ ...base, JWT_SECRET: "" }, "JWT_SECRET") === "MISSING", "JWT_SECRET 빈 값 → MISSING")
ok(status({ ...base, JWT_SECRET: "short" }, "JWT_SECRET") === "WEAK", "JWT_SECRET 짧음 → WEAK")
ok(status({ ...base, JWT_SECRET: "changeme" }, "JWT_SECRET") === "WEAK", "예시 값 → WEAK")
ok(status({ ...base, POP_PIN_SECRET: undefined }, "POP_PIN_SECRET") === "MISSING", "POP_PIN_SECRET 없음 → MISSING")
ok(evaluate({ ...base, NEXT_PUBLIC_JWT_SECRET: strong }).some((r) => r.status === "EXPOSED"), "NEXT_PUBLIC_ 비밀값 → EXPOSED")
ok(!JSON.stringify(evaluate({ ...base, JWT_SECRET: "short-secret-value" })).includes("short-secret-value"), "결과에 비밀값이 포함되지 않는다")
const parsed = parseDotenv('# c\nJWT_SECRET="abc"\r\nPOP_PIN_SECRET=def\n\nBAD LINE\n')
ok(parsed.JWT_SECRET === "abc" && parsed.POP_PIN_SECRET === "def", "dotenv 파싱(따옴표/CRLF/주석)")

// CLI: 출력에 값이 없고 종료 코드가 맞는다
const { spawnSync } = require("child_process")
const run = (env) => spawnSync(process.execPath, [require.resolve("./check-auth-env")], { env, encoding: "utf8" })
const good = run(base)
ok(good.status === 0 && !good.stdout.includes(strong), "CLI 통과 시 종료 코드 0, 출력에 비밀값 없음")
const bad = run({ ...base, JWT_SECRET: "" })
ok(bad.status === 1, "CLI 누락 시 종료 코드 1")
console.log(`check-auth-env: ${passed}/${passed} PASS`)
