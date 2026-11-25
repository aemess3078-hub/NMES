/** H-14: 품목명+규격 공통 표시 함수와 주요 선택창 적용 확인(순수 단위 + 소스 확인). */
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"

const d = require("../src/lib/item-display") as typeof import("../src/lib/item-display")
let pass = 0
const t = (name: string, fn: () => void) => { try { fn(); pass++; console.log(`PASS ${name}`) } catch (e) { console.error(`FAIL ${name}:`, e instanceof Error ? e.message : e); process.exitCode = 1 } }

t("D1 규격이 있으면 '품목명 (규격)', 없거나 공백이면 품목명만", () => {
  assert.equal(d.formatItemName("부직포", "100g/m2"), "부직포 (100g/m2)")
  assert.equal(d.formatItemName("부직포", null), "부직포")
  assert.equal(d.formatItemName("부직포", "   "), "부직포")
  assert.equal(d.formatItemName("부직포"), "부직포")
  assert.equal(d.formatItemLabel({ code: "RM-1", name: "부직포", spec: "100g" }), "[RM-1] 부직포 (100g)")
  assert.equal(d.formatItemLabel({ code: "RM-1", name: "부직포" }), "[RM-1] 부직포")
})
t("D2 공용 품목 콤보박스는 표시·검색 모두 규격을 사용한다", () => {
  const src = readFileSync("src/components/common/searchable-item-combobox.tsx", "utf8")
  assert.match(src, /formatItemName\(item\.name, item\.spec\)/)
  assert.match(src, /formatItemName\(selectedItem\.name, selectedItem\.spec\)/)
  assert.match(src, /\$\{item\.spec \?\? ""\}/)
})
t("D3 콤보박스 데이터를 만드는 조회가 규격을 선택한다(BOM·작업지시·생산계획·MRP·LOT·ECN·반품)", () => {
  const need: Array<[string, RegExp]> = [
    ["src/lib/actions/bom.actions.ts", /getItemsForBom[\s\S]{0,300}spec: true/],
    ["src/lib/actions/work-order.actions.ts", /getItemsForWorkOrder[\s\S]{0,300}spec: true/],
    ["src/lib/actions/production-plan.actions.ts", /getItemsForPlan[\s\S]{0,400}spec: true/],
    ["src/app/app/mes/mrp/orders/page.tsx", /spec: true/],
    ["src/lib/actions/lot.actions.ts", /getItemsForLot[\s\S]{0,300}spec: true/],
    ["src/lib/actions/ecn.actions.ts", /getItemsForECN[\s\S]{0,400}spec: true/],
    ["src/lib/actions/material-return.actions.ts", /getMaterialReturnItemOptions[\s\S]{0,400}spec: true/],
  ]
  for (const [file, re] of need) assert.match(readFileSync(file, "utf8"), re, file)
})
console.log(`\n${pass} passed`)
