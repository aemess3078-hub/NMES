// MRP 순수 엔진 단위 검증(DB 없음).  npm run test:mrp-engine
import assert from "node:assert/strict"
import { calculateMrp, type MrpBomEntry, type MrpInput, type MrpItemInfo } from "../src/lib/mrp/mrp-engine"

let pass = 0
function check(name: string, fn: () => void) {
  try { fn(); pass++; console.log(`PASS ${name}`) } catch (e) { console.error(`FAIL ${name}:`, e instanceof Error ? e.message : e); process.exitCode = 1 }
}

const item = (code: string, procurement: "MAKE" | "PURCHASE", safetyStock = 0): MrpItemInfo => ({ code, name: code, uom: "EA", procurement, safetyStock })
function base(over: Partial<MrpInput> = {}): MrpInput {
  return {
    items: new Map([
      ["FG", item("FG", "MAKE")], ["FG2", item("FG2", "MAKE")], ["SEMI", item("SEMI", "MAKE")],
      ["RM1", item("RM1", "PURCHASE")], ["RM2", item("RM2", "PURCHASE")],
    ]),
    boms: new Map<string, MrpBomEntry>([
      ["FG", { status: "OK", lines: [{ componentItemId: "RM1", qtyPer: 2, scrapRate: 0 }, { componentItemId: "SEMI", qtyPer: 1, scrapRate: 0 }] }],
      ["FG2", { status: "OK", lines: [{ componentItemId: "RM1", qtyPer: 1, scrapRate: 0.1 }] }],
      ["SEMI", { status: "OK", lines: [{ componentItemId: "RM2", qtyPer: 3, scrapRate: 0 }] }],
    ]),
    demands: [], openMaterialNeeds: [], stock: new Map(), scheduledReceipts: [],
    ...over,
  }
}
const demand = (id: string, orderNo: string, itemId: string, due: string | null, remainingQty: number, coveredQty = 0) => ({ demandId: id, orderNo, itemId, dueDate: due, remainingQty, coveredQty })
const mat = (r: ReturnType<typeof calculateMrp>, code: string) => r.materials.find((m) => m.itemCode === code)!

check("단일 수주 다단계 전개: FG 10 → RM1 20, SEMI 10 → RM2 30", () => {
  const r = calculateMrp(base({ demands: [demand("d1", "SO-1", "FG", "2026-12-10", 10)] }))
  assert.equal(mat(r, "RM1").grossRequirement, 20)
  assert.equal(mat(r, "RM2").grossRequirement, 30)
  assert.equal(mat(r, "RM1").shortage, 20)
  assert.equal(r.warnings.length, 0)
})

check("복수 수주: 납기 빠른 수주가 재고를 먼저 쓴다(입력 순서와 무관), 같은 재고를 두 번 쓰지 않는다", () => {
  const r = calculateMrp(base({
    demands: [demand("late", "SO-B", "FG2", "2026-12-20", 10), demand("early", "SO-A", "FG2", "2026-12-05", 10)],
    stock: new Map([["RM1", 11]]),
  }))
  const m = mat(r, "RM1")
  assert.equal(m.lines[0].sourceId, "early")
  assert.equal(m.lines[0].fromStock, 11) // 10×1.1 = 11
  assert.equal(m.lines[0].shortage, 0)
  assert.equal(m.lines[1].fromStock, 0)
  assert.equal(m.lines[1].shortage, 11)
  assert.equal(m.fromStock, 11)
  assert.equal(m.shortage, 11)
  assert.equal(m.firstShortageDate, "2026-12-20")
})

check("부분 출하 수주: 수요는 미출하(remainingQty)만, 출하 끝난 수주(0)는 소요 없음", () => {
  const r = calculateMrp(base({ demands: [demand("d1", "SO-1", "FG2", "2026-12-10", 4), demand("d2", "SO-2", "FG2", "2026-12-11", 0)] }))
  assert.equal(mat(r, "RM1").grossRequirement, 4.4)
  assert.equal(r.summary.includedDemands, 2)
})

check("진행 중 생산(coveredQty)은 수요에서 빼고 중복 계산하지 않는다 / 완제품 가용재고도 차감", () => {
  const r = calculateMrp(base({ demands: [demand("d1", "SO-1", "FG2", "2026-12-10", 10, 6)], stock: new Map([["FG2", 1]]) }))
  assert.equal(mat(r, "RM1").grossRequirement, 3.3) // (10-6-1)=3 × 1.1
})

check("기출고 자재는 다시 부족으로 세지 않는다(진행 중 작업지시는 미투입분만 수요)", () => {
  // 작업지시 계획 100 → RM1 200 필요, 이미 190 출고 → 미투입 10 만 수요
  const r = calculateMrp(base({ openMaterialNeeds: [{ needId: "n1", workOrderNo: "WO-1", itemId: "RM1", dueDate: "2026-12-01", qty: 10 }] }))
  assert.equal(mat(r, "RM1").grossRequirement, 10)
  // 같은 WO 가 수주 수요(coveredQty)로도 잡혀 있으면 완제품 수요는 0 → 이중 계산 없음
  const r2 = calculateMrp(base({ demands: [demand("d1", "SO-1", "FG2", "2026-12-10", 100, 100)], openMaterialNeeds: [{ needId: "n1", workOrderNo: "WO-1", itemId: "RM1", dueDate: "2026-12-01", qty: 10 }] }))
  assert.equal(mat(r2, "RM1").grossRequirement, 10)
})

check("BOM 문제는 0 으로 숨기지 않고 경고 + 해당 수요 제외", () => {
  const boms = new Map<string, MrpBomEntry>([["FG", { status: "MISSING", lines: [] }], ["FG2", { status: "MULTIPLE_DEFAULT", lines: [] }], ["SEMI", { status: "INACTIVE", lines: [] }]])
  const r = calculateMrp(base({ boms, demands: [demand("a", "SO-1", "FG", "2026-12-10", 5), demand("b", "SO-2", "FG2", "2026-12-10", 5)] }))
  assert.deepEqual(r.warnings.map((w) => w.code).sort(), ["BOM_MISSING", "BOM_MULTIPLE_DEFAULT"])
  assert.deepEqual(r.excludedDemandIds.sort(), ["a", "b"])
  assert.equal(r.materials.length, 0)
})

check("순환 BOM 차단, 하위 전개 실패 시 부분 반영 없음", () => {
  const boms = new Map<string, MrpBomEntry>([
    ["FG", { status: "OK", lines: [{ componentItemId: "RM1", qtyPer: 1, scrapRate: 0 }, { componentItemId: "SEMI", qtyPer: 1, scrapRate: 0 }] }],
    ["SEMI", { status: "OK", lines: [{ componentItemId: "FG", qtyPer: 1, scrapRate: 0 }] }],
  ])
  const r = calculateMrp(base({ boms, demands: [demand("a", "SO-1", "FG", "2026-12-10", 5)] }))
  assert.ok(r.warnings.some((w) => w.code === "BOM_CYCLE"))
  assert.deepEqual(r.excludedDemandIds, ["a"])
  assert.equal(r.materials.length, 0, "RM1 소요가 일부만 반영되면 안 된다")
})

check("반제품 Netting: 반제품 재고를 먼저 쓰고 부족분만 하위 전개, 여러 상위 품목이 같은 재고를 중복 사용하지 않는다", () => {
  const boms = base().boms
  boms.set("FG2", { status: "OK", lines: [{ componentItemId: "SEMI", qtyPer: 1, scrapRate: 0 }] })
  const r = calculateMrp(base({ boms, stock: new Map([["SEMI", 12]]), demands: [demand("a", "SO-1", "FG", "2026-12-01", 10), demand("b", "SO-2", "FG2", "2026-12-02", 5)] }))
  // a: SEMI 10 필요 → 재고 10 사용(하위 전개 없음), b: SEMI 5 → 재고 2 + 부족 3 → RM2 9
  assert.equal(r.semiNetting[0].usedFromStock, 12)
  assert.equal(mat(r, "RM2").grossRequirement, 9)
})

check("안전재고는 자재별로 한 번만(수주 개수와 무관)", () => {
  const items = base().items
  items.set("RM1", item("RM1", "PURCHASE", 50))
  const r = calculateMrp(base({ items, stock: new Map([["RM1", 100]]), demands: [demand("a", "SO-1", "FG2", "2026-12-10", 10), demand("b", "SO-2", "FG2", "2026-12-11", 10), demand("c", "SO-3", "FG2", "2026-12-12", 10)] }))
  const m = mat(r, "RM1") // 총 소요 33, 재고 100 → 남는 67 ≥ 안전 50
  assert.equal(m.shortage, 0)
  assert.equal(m.safetyTopUp, 0)
  const r2 = calculateMrp(base({ items, stock: new Map([["RM1", 60]]), demands: [demand("a", "SO-1", "FG2", "2026-12-10", 10), demand("b", "SO-2", "FG2", "2026-12-11", 10), demand("c", "SO-3", "FG2", "2026-12-12", 10)] }))
  const m2 = mat(r2, "RM1") // 소요 33, 남는 27 → 안전 50 대비 23 부족(한 번만)
  assert.equal(m2.shortage, 0)
  assert.equal(m2.safetyTopUp, 23)
  assert.equal(m2.netRequirement, 23)
})

check("예정입고: 납기 이전 입고예정일만 충당, 늦은·입고일 미정은 결품을 가리지 않음, DRAFT 는 기본 제외", () => {
  const receipts = [
    { receiptId: "r1", orderNo: "PO-1", itemId: "RM1", expectedDate: "2026-12-05", qty: 5, confirmed: true },
    { receiptId: "r2", orderNo: "PO-2", itemId: "RM1", expectedDate: "2026-12-30", qty: 100, confirmed: true },
    { receiptId: "r3", orderNo: "PO-3", itemId: "RM1", expectedDate: null, qty: 100, confirmed: true },
    { receiptId: "r4", orderNo: "PO-4", itemId: "RM1", expectedDate: "2026-12-01", qty: 100, confirmed: false },
  ]
  const r = calculateMrp(base({ scheduledReceipts: receipts, demands: [demand("a", "SO-1", "FG2", "2026-12-10", 10)] }))
  const m = mat(r, "RM1") // 필요 11
  assert.equal(m.fromScheduled, 5)
  assert.equal(m.shortage, 6)
  assert.equal(m.lateOrUndatedReceipts, 200)
  const withDraft = calculateMrp(base({ scheduledReceipts: receipts, includeDraftReceipts: true, demands: [demand("a", "SO-1", "FG2", "2026-12-10", 10)] }))
  assert.equal(mat(withDraft, "RM1").shortage, 0)
})

check("재고·예정입고 중복 반영 없음: 한 수요가 쓴 입고분은 다음 수요가 쓰지 못한다", () => {
  const receipts = [{ receiptId: "r1", orderNo: "PO-1", itemId: "RM1", expectedDate: "2026-12-01", qty: 15, confirmed: true }]
  const r = calculateMrp(base({ scheduledReceipts: receipts, stock: new Map([["RM1", 5]]), demands: [demand("a", "SO-1", "FG2", "2026-12-10", 10), demand("b", "SO-2", "FG2", "2026-12-12", 10)] }))
  const m = mat(r, "RM1") // 필요 11+11=22, 재고 5 + 입고 15 = 20 → 부족 2
  assert.equal(m.fromStock + m.fromScheduled, 20)
  assert.equal(m.shortage, 2)
})

check("조회 기간(to): 기간 이후 납기 수요는 제외", () => {
  const r = calculateMrp(base({ to: "2026-12-10", demands: [demand("a", "SO-1", "FG2", "2026-12-10", 10), demand("b", "SO-2", "FG2", "2026-12-11", 10)] }))
  assert.equal(mat(r, "RM1").grossRequirement, 11)
})

check("What-if: 같은 입력을 두 번 계산해도 결과 동일(결정적), 입력 객체를 바꾸지 않는다", () => {
  const input = base({ stock: new Map([["RM1", 7]]), scheduledReceipts: [{ receiptId: "r1", orderNo: "PO-1", itemId: "RM1", expectedDate: "2026-12-01", qty: 3, confirmed: true }], demands: [demand("a", "SO-1", "FG", "2026-12-10", 10)] })
  const before = JSON.stringify({ s: Array.from(input.stock), r: input.scheduledReceipts, d: input.demands })
  const r1 = calculateMrp(input)
  const r2 = calculateMrp(input)
  assert.deepEqual(r1, r2)
  assert.equal(JSON.stringify({ s: Array.from(input.stock), r: input.scheduledReceipts, d: input.demands }), before)
  // 가상 수주 추가는 입력만 바꾼 별도 호출
  const whatIf = calculateMrp({ ...input, demands: [...input.demands, demand("virtual", "WHATIF", "FG", "2026-12-20", 5)] })
  assert.ok(mat(whatIf, "RM1").grossRequirement > mat(r1, "RM1").grossRequirement)
})

check("잘못된 수량은 조용히 0 이 아니라 경고 + 제외", () => {
  const r = calculateMrp(base({ demands: [demand("a", "SO-1", "FG", "2026-12-10", -3), demand("b", "SO-2", "NOPE", "2026-12-10", 3)] }))
  assert.deepEqual(r.warnings.map((w) => w.code).sort(), ["ITEM_UNKNOWN", "QTY_INVALID"])
  assert.equal(r.excludedDemandIds.length, 2)
})

console.log(`\n${pass} passed`)

// ── 발주제안 정책(MOQ·배수·날짜) ────────────────────────────────────────────
import { applySupplierTerms, addDays, suggestOrderDate } from "../src/lib/mrp/purchase-policy"
check("발주제안 정책: MOQ → 배수 올림, 부동소수 오차 없음, 0 이하는 발주 안 함, 잘못된 조건은 오류", () => {
  assert.deepEqual(applySupplierTerms(7, { moq: null, orderMultiple: null }), { ok: true, rawQty: 7, qty: 7, moqApplied: false, multipleApplied: false })
  const a = applySupplierTerms(7, { moq: 10, orderMultiple: 4 })
  assert.ok(a.ok && a.qty === 12 && a.moqApplied && a.multipleApplied)
  const b = applySupplierTerms(0.1 + 0.2, { moq: null, orderMultiple: 0.1 })
  assert.ok(b.ok && b.qty === 0.3 && !b.multipleApplied)
  assert.ok((applySupplierTerms(0, { moq: 5, orderMultiple: null }) as { qty: number }).qty === 0)
  assert.deepEqual(applySupplierTerms(5, { moq: 0, orderMultiple: null }), { ok: false, code: "INVALID_MOQ" })
  assert.deepEqual(applySupplierTerms(5, { moq: null, orderMultiple: -1 }), { ok: false, code: "INVALID_ORDER_MULTIPLE" })
  assert.deepEqual(applySupplierTerms(Number.NaN, { moq: null, orderMultiple: null }), { ok: false, code: "INVALID_QUANTITY" })
})
check("권장 발주일 = 필요일 - 조달기간(조달기간 미설정이면 알 수 없음, 오늘보다 이르면 기한 경과)", () => {
  assert.equal(addDays("2026-12-01", -3), "2026-11-28")
  assert.deepEqual(suggestOrderDate("2026-12-10", 5, "2026-12-01"), { orderDate: "2026-12-05", late: false })
  assert.deepEqual(suggestOrderDate("2026-12-10", 20, "2026-12-01"), { orderDate: "2026-11-20", late: true })
  assert.deepEqual(suggestOrderDate("2026-12-10", null, "2026-12-01"), { orderDate: null, late: false })
  assert.deepEqual(suggestOrderDate(null, 5, "2026-12-01"), { orderDate: null, late: false })
})
console.log(`policy total ${pass}`)
