/**
 * 엑셀 다운로드 안전 규칙 (순수 단위 테스트, DB 불필요): 수식 삽입 방지·숫자 셀 유지.
 */
import assert from "node:assert/strict"
import { sanitizeTextCell, toSafeCell } from "../src/lib/excel/safe-export"

let passed = 0
const ok = (cond: unknown, name: string) => { assert.ok(cond, name); passed += 1; console.log(`PASS ${name}`) }

for (const bad of ["=1+1", "+cmd", "-2+3", "@SUM(A1)", "\t=x", "\r=x"]) ok(sanitizeTextCell(bad) === `'${bad}`, `X1 수식으로 시작하는 문자열은 작은따옴표로 무력화: ${JSON.stringify(bad)}`)
ok(sanitizeTextCell("RM-001") === "RM-001" && sanitizeTextCell("가나다 =x") === "가나다 =x" && sanitizeTextCell("") === "", "X2 일반 문자열은 그대로")
ok(toSafeCell(12.345678) === 12.345678 && toSafeCell(0) === 0 && typeof toSafeCell(5) === "number", "X3 수량은 숫자 셀로 유지(소수 6자리 정밀도 손실 없음)")
ok(toSafeCell(null) === "" && toSafeCell(Number.NaN) === "" && toSafeCell(Number.POSITIVE_INFINITY) === "", "X4 null·NaN·무한대는 빈 셀")
ok(toSafeCell("=HYPERLINK(\"http://x\")") === "'=HYPERLINK(\"http://x\")", "X5 외부 링크 수식도 무력화")
console.log(`\nexcel safe export: ${passed} PASS`)
