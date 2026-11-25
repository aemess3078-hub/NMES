/**
 * A-31/S-11 보완(Phase 8-A): 서버 액션·API 응답으로 내부 오류 문구(e.message)를 그대로 내보내지 않는다. (DB 불필요)
 *  - 액션 모듈과 API route 에서 `e instanceof Error ? e.message : …` 를 응답에 쓰는 코드가 없다
 *  - NCWatch 수신 API 의 장비별 오류 응답은 고정 문구다(게이트웨이로 SQL/Prisma 문구가 나가지 않는다)
 *  - 업로드 API 오류도 allowlist(getErrorMessage)를 거친다
 */
// actions 모듈과 internal 모듈을 구분해서 읽어야 하므로 소스 합치기 preload 를 끈다.
process.env.NMES_RAW_SOURCE_READ = "1"
import assert from "node:assert/strict"
import { readdirSync, readFileSync } from "node:fs"
import { join } from "node:path"
import { getErrorMessage } from "../src/lib/utils"

let pass = 0
function ok(v: unknown, label: string) { assert.ok(v, label); pass++; console.log(`PASS ${label}`) }

function walk(dir: string, acc: string[] = []): string[] {
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, e.name)
    if (e.isDirectory()) walk(p, acc)
    else if (/\.(ts|tsx)$/.test(e.name)) acc.push(p)
  }
  return acc
}
const root = process.cwd()
// 로그 출력(console.*)과 이미 UserError 로 감싸는 수량 검증 문구는 응답으로 나가지 않거나 안전한 업무 문구라 제외한다.
const RAWLINE = /(\w+) instanceof Error \? \1\.message\b/
const RAW = { test: (text: string) => text.split("\n").some((l) => RAWLINE.test(l) && !/console\.|new UserError\(|rawMessage/.test(l)) }

const actionFiles = readdirSync(join(root, "src/lib/actions")).filter((f) => f.endsWith(".actions.ts"))
const rawInActions = actionFiles.filter((f) => RAW.test(readFileSync(join(root, "src/lib/actions", f), "utf8")))
ok(rawInActions.length === 0, `액션 모듈에 e.message 직접 반환 없음 (발견: ${rawInActions.join(", ") || "없음"})`)

const routeFiles = walk(join(root, "src/app/api")).filter((f) => f.endsWith("route.ts"))
const rawInRoutes = routeFiles.filter((f) => RAW.test(readFileSync(f, "utf8")))
ok(rawInRoutes.length === 0, `API route 에 e.message 직접 응답 없음 (발견: ${rawInRoutes.map((f) => f.slice(root.length)).join(", ") || "없음"})`)

for (const rel of ["src/app/api/lms/ncwatch/status/route.ts", "src/app/api/lms/ncwatch/report-daily/route.ts"]) {
  const t = readFileSync(join(root, rel), "utf8")
  ok(/const message = "처리 중 오류가 발생했습니다\."/.test(t) && /sanitizeForLog\(err\)/.test(t), `${rel}: 장비별 오류는 고정 문구, 원인은 정리된 서버 로그로만`)
}
for (const rel of ["src/app/api/upload/attachment/route.ts", "src/app/api/upload/work-standard/route.ts"]) {
  ok(/getErrorMessage\(err\)/.test(readFileSync(join(root, rel), "utf8")), `${rel}: 오류 문구 allowlist 적용`)
}

const prismaLike = Object.assign(new Error("Invalid `prisma.item.findMany()` invocation: connect ECONNREFUSED 10.0.0.5:5432 postgresql://u:secret@db/x"), { code: "P1001" })
const shown = getErrorMessage(prismaLike)
ok(!/prisma|ECONNREFUSED|secret|postgresql/i.test(shown), "내부 연결 오류 문구는 사용자에게 노출되지 않는다")
ok(getErrorMessage(new Error("수량은 0보다 커야 합니다.")) === "수량은 0보다 커야 합니다.", "한국어 업무 문구는 그대로 보인다")

console.log(`\n${pass} passed`)
