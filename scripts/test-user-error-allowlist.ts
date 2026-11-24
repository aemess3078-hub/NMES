/**
 * S-11 / A-31: 사용자에게 보이는 오류 메시지 allowlist 테스트 (DB 없음).
 * 한국어 업무 메시지는 그대로, 내부 오류(Prisma/SQL/접속 정보/스택)는 일반 안내문으로 바뀐다.
 */
import assert from "node:assert/strict"
import { register } from "tsconfig-paths"

register({ baseUrl: process.cwd(), paths: { "@/*": ["src/*"] } })

const { getErrorMessage } = require("../src/lib/utils") as typeof import("../src/lib/utils")
const { UserError, isSafeUserMessage, sanitizeForLog, toUserMessage, GENERIC_ERROR_MESSAGE, REFERENCED_DATA_MESSAGE } = require("../src/lib/errors/user-error") as typeof import("../src/lib/errors/user-error")
const { actionError } = require("../src/lib/errors/action-result") as typeof import("../src/lib/errors/action-result")

let passed = 0
function ok(value: unknown, label: string) { assert.ok(value, label); passed += 1; console.log(`PASS ${label}`) }

const quiet = <T>(fn: () => T): T => { const o = console.error; console.error = () => undefined; try { return fn() } finally { console.error = o } }

// 통과해야 하는 기존 업무 메시지(실제 코드베이스 문구)
for (const m of [
  "입고수량은 잔여수량을 초과할 수 없습니다. 잔여수량: 10 EA",
  "LOT 번호 'ABC-1'는 다른 품목에 이미 사용 중입니다. 다른 번호를 입력해주세요.",
  "DRAFT 상태인 발주만 삭제할 수 있습니다.",
  "발주 처리 이력이 있어 품목 재구성/삭제를 할 수 없습니다. 입고검사 1건, 자재반품 0건, 외주이동 0건",
  "OWNER 계정은 영구삭제할 수 없습니다.",
  "BOM 구성품이 없습니다.",
]) ok(getErrorMessage(new Error(m)) === m, `업무 메시지 통과: ${m.slice(0, 24)}…`)

// 차단해야 하는 내부 오류
const internal = [
  "Invalid `prisma.item.delete()` invocation: Foreign key constraint failed on the field: `Item_id_fkey`",
  "Unique constraint failed on the fields: (`tenantId`,`txNo`)",
  "connect ECONNREFUSED 127.0.0.1:5432",
  "Can't reach database server at `db.short.supabase.co:5432`",
  "relation \"WorkOrder\" does not exist",
  "P2003",
  "duplicate key value violates unique constraint \"Lot_pkey\"",
  "JWT_SECRET environment variable is not set",
  "Error: boom\n    at foo (C:\\app\\src\\lib\\x.ts:10:5)",
  "postgresql://user:SECRETPW@host:5432/db",
  "한국어가 섞여도 내부 단서가 있으면 막는다: Invalid `prisma.x.findMany()` invocation",
  "x".repeat(400),
]
for (const m of internal) {
  const shown = quiet(() => getErrorMessage(new Error(m)))
  ok(!/prisma|constraint|ECONN|supabase|relation|P2003|violates|JWT_SECRET|SECRETPW|postgres|\bat \w/i.test(shown) && /요청을 처리하지 못했습니다/.test(shown), `내부 오류 차단: ${m.slice(0, 40).replace(/\n/g, " ")}…`)
}
ok(getErrorMessage(new Error("FORBIDDEN")) === "권한이 없습니다." && getErrorMessage(new Error("UNAUTHORIZED")) === "로그인이 필요합니다.", "기존 FORBIDDEN/UNAUTHORIZED 문구 유지")
ok(getErrorMessage("직접 문자열 오류") === "직접 문자열 오류" && getErrorMessage(null) === "알 수 없는 오류가 발생했습니다.", "문자열·null 처리 유지")
ok(getErrorMessage(new UserError("업무 규칙 위반입니다.")) === "업무 규칙 위반입니다.", "UserError 는 항상 통과")
ok(!isSafeUserMessage("English only message") && isSafeUserMessage("한글 메시지"), "allowlist: 한글 포함·내부 단서 없음만 허용")
ok(toUserMessage(new Error("Invalid `prisma`"), "대체") === "대체" && toUserMessage(new Error("UNAUTHORIZED")) !== GENERIC_ERROR_MESSAGE, "toUserMessage 대체 문구·인증 문구")
// A-26: RESTRICT FK(P2003) 는 업무 메시지로 바뀐다(원시 DB 문구·제약 이름 비노출)
const fkErr = Object.assign(new Error("Foreign key constraint violated: `Item_x_fkey (index)`"), { code: "P2003" })
ok(getErrorMessage(fkErr) === REFERENCED_DATA_MESSAGE && toUserMessage(fkErr, "대체") === REFERENCED_DATA_MESSAGE && actionError(fkErr, "대체").error === REFERENCED_DATA_MESSAGE, "A-26 P2003 은 참조 중 업무 메시지로 안내")
ok(!/Foreign key|fkey|P2003|constraint/i.test(REFERENCED_DATA_MESSAGE) && isSafeUserMessage(REFERENCED_DATA_MESSAGE), "A-26 업무 메시지에 내부 단서 없음")
const logged: string[] = []
const original = console.error
console.error = (...a: unknown[]) => { logged.push(a.map(String).join(" ")) }
const result = actionError(new Error("Invalid `prisma.x()` postgresql://u:SECRETPW@h/db password=abc123"), "대체 안내")
console.error = original
ok(result.success === false && result.error === "대체 안내" && !logged.join(" ").includes("SECRETPW") && !logged.join(" ").includes("abc123"), "actionError: 사용자에게 대체 문구, 로그에서 접속 정보·비밀번호 마스킹")
ok(sanitizeForLog("a token=XYZ secret: 123 https://x.y/z?k=v").indexOf("XYZ") < 0 && !sanitizeForLog("https://x.y/z?k=v").includes("x.y"), "sanitizeForLog: URL·토큰 마스킹")

console.log(`\nuser error allowlist: ${passed} PASS`)
