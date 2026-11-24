/**
 * Phase 1 자재발주·자재입고 정합성 테스트 (실제 로컬 PostgreSQL *_test)
 *  A-02 입고 거래번호 동시 채번 · A-03 발주번호 동시 채번 · A-04 외주 필터 · A-06 다이얼로그 상태 로직
 *  A-07 수량 정밀도 · B-14 서버 멱등성(ReceivingRequest) · A-31 내부 오류 비노출
 */
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { join } from "node:path"
import { cleanupHarness, isDenied, loginAs, outcome, prisma, seedHarness, setRawToken, type Harness } from "./helpers/action-test-harness"

let passed = 0
function ok(value: unknown, label: string) { assert.ok(value, label); passed += 1; console.log(`PASS ${label}`) }
const show = (v: unknown) => JSON.stringify(v, (_k, x) => (typeof x === "bigint" ? `${x}n` : x))
function eq<T>(actual: T, expected: T, label: string) { assert.deepEqual(actual, expected, `${label} (actual=${show(actual)}, expected=${show(expected)})`); passed += 1; console.log(`PASS ${label}`) }

const receiving = require("../src/lib/actions/receiving.actions") as typeof import("../src/lib/actions/receiving.actions")
const poActions = require("../src/lib/actions/purchase-order.actions") as typeof import("../src/lib/actions/purchase-order.actions")
const batch = require("../src/lib/receiving-batch") as typeof import("../src/lib/receiving-batch")
const scale = require("../src/lib/quantity-scale") as typeof import("../src/lib/quantity-scale")

type Ctx = { h: Harness; warehouseId: string; supplierId: string; plainItemId: string; lotItemId: string; otherItemId: string }
let seq = 0
const rid = (label: string) => `req-${label}-${Date.now()}-${++seq}`

async function setup(h: Harness): Promise<Ctx> {
  const warehouse = await prisma.warehouse.create({ data: { tenantId: h.tenantId, siteId: h.siteId, code: "WH1", name: "Main WH" } })
  const supplier = await prisma.businessPartner.create({ data: { tenantId: h.tenantId, code: "SUP1", name: "Supplier", partnerType: "SUPPLIER" } })
  const plain = await prisma.item.create({ data: { tenantId: h.tenantId, code: "RAW-PLAIN", name: "Plain raw", itemType: "RAW_MATERIAL", isLotTracked: false } })
  const lot = await prisma.item.create({ data: { tenantId: h.tenantId, code: "RAW-LOT", name: "Lot raw", itemType: "RAW_MATERIAL", isLotTracked: true } })
  const other = await prisma.item.create({ data: { tenantId: h.tenantId, code: "RAW-OTHER", name: "Other raw", itemType: "RAW_MATERIAL", isLotTracked: true } })
  return { h, warehouseId: warehouse.id, supplierId: supplier.id, plainItemId: plain.id, lotItemId: lot.id, otherItemId: other.id }
}

let poCounter = 0
async function makePo(ctx: Ctx, items: Array<{ itemId: string; qty: number | string }>, status: "ORDERED" | "DRAFT" | "CANCELLED" = "ORDERED", note: string | null = null, orderNo?: string) {
  const po = await prisma.purchaseOrder.create({
    data: {
      tenantId: ctx.h.tenantId, siteId: ctx.h.siteId, supplierId: ctx.supplierId,
      orderNo: orderNo ?? `TST-${Date.now()}-${++poCounter}`, orderDate: new Date(), expectedDate: new Date(), status, note,
      items: { create: items.map((i) => ({ itemId: i.itemId, qty: i.qty, unitPrice: 1 })) },
    },
    include: { items: true },
  })
  return po
}

function input(ctx: Ctx, po: { id: string; items: Array<{ id: string }> }, over: Record<string, unknown> = {}) {
  return {
    requestId: rid("r"), purchaseOrderItemId: po.items[0].id, purchaseOrderId: po.id, warehouseId: ctx.warehouseId, siteId: ctx.h.siteId,
    receivedQty: "10", acceptedQty: "10", rejectedQty: "0", result: "PASS" as const, ...over,
  }
}

let freshCounter = 0
async function freshItem(ctx: Ctx, lot = false) {
  return (await prisma.item.create({ data: { tenantId: ctx.h.tenantId, code: `FRESH-${Date.now()}-${++freshCounter}`, name: "fresh", itemType: "RAW_MATERIAL", isLotTracked: lot } })).id
}

async function snapshot(itemId: string, poItemId: string, tenantId: string) {
  const [inspections, claims, txns, balances, poItem] = await Promise.all([
    prisma.receivingInspection.count({ where: { purchaseOrderItemId: poItemId } }),
    prisma.receivingRequest.count({ where: { purchaseOrderItemId: poItemId } }),
    prisma.inventoryTransaction.findMany({ where: { tenantId, itemId }, select: { qty: true, txNo: true } }),
    prisma.inventoryBalance.findMany({ where: { tenantId, itemId }, select: { qtyOnHand: true, qtyAvailable: true } }),
    prisma.purchaseOrderItem.findUniqueOrThrow({ where: { id: poItemId } }),
  ])
  const sum = (xs: Array<{ toString(): string }>) => xs.reduce<bigint>((a, x) => a + scale.toScaledQty(x.toString()), BigInt(0))
  return {
    inspections, claims, txnCount: txns.length, txnQty: sum(txns.map((t) => t.qty)), balanceOnHand: sum(balances.map((b) => b.qtyOnHand)),
    balanceRows: balances.length, received: poItem.receivedQty.toString(), txNos: txns.map((t) => t.txNo),
  }
}

async function main() {
  // ── 순수 로직 ───────────────────────────────────────────────────────────────
  const logic = {
    sub: batch.subtractQtyText("0.3", "0.1"),
    subNeg: batch.subtractQtyText("1", "2"),
    subBad: batch.subtractQtyText("abc", "1"),
  }
  eq(logic, { sub: "0.2", subNeg: "0", subBad: "0" }, "A-07: 정확한 소수 뺄셈 0.3-0.1=0.2, 음수/오류는 0")
  ok(scale.toScaledQty(0.19999999999999998) === scale.toScaledQty("0.2"), "A-07: 부동소수점 잡음(0.3-0.1)은 6자리로 정규화")
  for (const bad of [Number.NaN, Number.POSITIVE_INFINITY, "1e3", "0.1234567", "-", "", "abc", "1,5"]) {
    ok((() => { try { scale.toScaledQty(bad as never); return false } catch { return true } })(), `A-07: 잘못된 수량 거부 (${String(bad)})`)
  }
  ok(scale.formatScaledQty(scale.toScaledQty("100.000500")) === "100.0005", "A-07: 정규화 문자열")

  const idle = batch.initialBatchState()
  const unknown = batch.nextStateAfterAttempt(idle, { kind: "exception" })
  ok(unknown.status === "unknown" && unknown.requestId === idle.requestId, "A-06: 응답 유실 → unknown, 같은 requestId 유지(서버가 중복 없이 확인)")
  const failed = batch.nextStateAfterAttempt(idle, { kind: "response", result: { success: false, message: "x" } })
  ok(failed.status === "failed" && failed.requestId !== idle.requestId && failed.message === "x", "A-06: 명확한 실패 → failed, 새 requestId")
  const done = batch.nextStateAfterAttempt(idle, { kind: "response", result: { success: true } })
  ok(done.status === "done" && batch.isLocked(done) && !batch.shouldSubmit(done, 5), "A-06: 성공 품목은 잠기고 다시 전송하지 않음")
  ok(batch.shouldSubmit(unknown, 5) && batch.shouldSubmit(failed, 5) && !batch.shouldSubmit(idle, 0), "A-06: 실패/불명 품목은 재전송 대상, 수량 0 은 제외")

  const dialogA = readFileSync(join(process.cwd(), "src/app/app/mes/material-receipt/receiving-form-dialog.tsx"), "utf8")
  const dialogB = readFileSync(join(process.cwd(), "src/app/app/mes/purchase-orders/receiving-dialog.tsx"), "utf8")
  const parent = readFileSync(join(process.cwd(), "src/app/app/mes/material-receipt/material-receipt-data-table.tsx"), "utf8")
  for (const [name, src] of [["자재입고 화면", dialogA], ["발주 입고 화면", dialogB]] as const) {
    ok(/requestId:\s*ins\.batch\.requestId/.test(src) && /nextStateAfterAttempt/.test(src) && /shouldSubmit\(/.test(src), `A-06: ${name} 는 품목별 requestId·결과 상태를 사용`)
    ok(/if \(isLoading\) return/.test(src) && /<fieldset/.test(src) && /disabled=\{isLocked\(ins\.batch\)/.test(src), `A-06: ${name} 더블클릭 방어와 성공 품목 입력 잠금`)
    ok(!/onClose\(\)\s*\n\s*router\.refresh\(\)\s*\n\s*\} catch/.test(src), `A-06: ${name} 가 실패 결과를 무시하고 닫지 않음`)
  }
  ok(/key=\{receivingOrder\.id\}/.test(parent), "A-06: 입고 다이얼로그는 key=발주ID 로 마운트(발주 간 상태 누수 방지)")

  // ── 실제 DB ─────────────────────────────────────────────────────────────────
  const h = await seedHarness("p1recv")
  const ctx = await setup(h)
  try {
    loginAs(h.users.OWNER)

    // 1. 정상 입고
    {
      const po = await makePo(ctx, [{ itemId: ctx.plainItemId, qty: 100 }])
      const res = await receiving.createReceivingInspection(input(ctx, po, { receivedQty: "100", acceptedQty: "100" }))
      ok(res.success === true && !res.replayed, "정상 입고 성공")
      const s = await snapshot(ctx.plainItemId, po.items[0].id, h.tenantId)
      eq({ i: s.inspections, c: s.claims, t: s.txnCount, rows: s.balanceRows, received: s.received }, { i: 1, c: 1, t: 1, rows: 1, received: "100" }, "정상 입고: 검사 1, 처리기록 1, 재고거래 1, 재고행 1, 기입고 100")
      eq(s.balanceOnHand, BigInt(100_000_000), "정상 입고: 재고수량 100")
      eq((await prisma.purchaseOrder.findUniqueOrThrow({ where: { id: po.id } })).status, "RECEIVED", "전량 입고 후 발주 상태 RECEIVED")
      const claim = await prisma.receivingRequest.findFirstOrThrow({ where: { purchaseOrderItemId: po.items[0].id } })
      ok(!!claim.receivingInspectionId && claim.requestHash.length === 64, "처리기록은 검사 1:1 연결, SHA-256 해시 저장")
    }

    // 2. 같은 requestId·같은 내용 → replay, 변화 없음 / 3. 같은 requestId·다른 내용 → 충돌
    {
      const po = await makePo(ctx, [{ itemId: ctx.plainItemId, qty: 50 }])
      const first = input(ctx, po, { receivedQty: "20", acceptedQty: "20" })
      const r1 = await receiving.createReceivingInspection(first)
      const before = await snapshot(ctx.plainItemId, po.items[0].id, h.tenantId)
      const r2 = await receiving.createReceivingInspection({ ...first })
      const r2b = await receiving.createReceivingInspection({ ...first, receivedQty: "20.000000", acceptedQty: 20 })
      const after = await snapshot(ctx.plainItemId, po.items[0].id, h.tenantId)
      ok(r1.success && r2.success && r2.replayed === true && r2b.success && r2b.replayed === true, "같은 requestId·같은 내용(표기만 다른 20 / 20.000000 포함) → 기존 결과 replay")
      eq({ ...after, txNos: [] }, { ...before, txNos: [] }, "replay 는 입고·재고·거래·기입고를 바꾸지 않음")
      ok(r1.success && r2.success && r1.receivingInspectionId === r2.receivingInspectionId, "replay 는 최초 검사 ID 를 돌려줌")
      const conflict = await receiving.createReceivingInspection({ ...first, receivedQty: "21", acceptedQty: "21" })
      ok(!conflict.success && conflict.code === "CONFLICT", "같은 requestId·다른 내용 → 충돌 오류")
      const conflictLot = await receiving.createReceivingInspection({ ...first, note: "다른 비고" })
      ok(!conflictLot.success && conflictLot.code === "CONFLICT", "같은 requestId·비고만 달라도 충돌")
      eq(await snapshot(ctx.plainItemId, po.items[0].id, h.tenantId).then((x) => ({ ...x, txNos: [] })), { ...before, txNos: [] }, "충돌 요청은 아무것도 바꾸지 않음")
    }

    // 4. 동시 같은 requestId 12건 → 실제 입고 1회
    {
      const item4 = await freshItem(ctx)
      const po = await makePo(ctx, [{ itemId: item4, qty: 1000 }])
      const req = input(ctx, po, { receivedQty: "30", acceptedQty: "30" })
      const results = await Promise.all(Array.from({ length: 12 }, () => receiving.createReceivingInspection({ ...req })))
      ok(results.every((r) => r.success), "동시 12건(같은 requestId): 모두 성공 응답")
      eq(results.filter((r) => r.success && !r.replayed).length, 1, "동시 12건: 실제 처리는 정확히 1건, 나머지는 replay")
      const s = await snapshot(item4, po.items[0].id, h.tenantId)
      eq({ i: s.inspections, c: s.claims, t: s.txnCount, received: s.received }, { i: 1, c: 1, t: 1, received: "30" }, "동시 12건: 검사·처리기록·재고거래 1건, 기입고 30")
      eq(s.balanceOnHand, BigInt(30_000_000), "동시 12건: 재고에는 30 이 한 번만 반영")
    }

    // 5. 동시 서로 다른 요청 20건 → 모두 성공, 거래번호 중복 없음, 초과 불가
    {
      const item5 = await freshItem(ctx)
      const po = await makePo(ctx, [{ itemId: item5, qty: 200 }])
      const results = await Promise.all(Array.from({ length: 20 }, (_, i) => receiving.createReceivingInspection(input(ctx, po, { requestId: rid(`c${i}`), receivedQty: "10", acceptedQty: "10" }))))
      ok(results.every((r) => r.success), `동시 20건(각각 다른 requestId): 모두 성공 (실패: ${JSON.stringify(results.filter((r) => !r.success))})`)
      const s = await snapshot(item5, po.items[0].id, h.tenantId)
      eq({ i: s.inspections, received: s.received }, { i: 20, received: "200" }, "동시 20건: 검사 20건, 기입고 200")
      const poTxNos = await prisma.inventoryTransaction.findMany({ where: { tenantId: h.tenantId, refId: po.id }, select: { txNo: true } })
      eq(new Set(poTxNos.map((t) => t.txNo)).size, 20, "동시 20건: 입고 거래번호(RCV-…) 20개 모두 서로 다름 (A-02)")
      eq(s.balanceRows, 1, "동시 입고 후에도 비LOT 재고행은 1개(중복 행 없음)")
      const over = await receiving.createReceivingInspection(input(ctx, po, { receivedQty: "1", acceptedQty: "1" }))
      ok(!over.success && /잔여수량|입고할 수 없는 발주 상태/.test(over.message), "전량 입고(RECEIVED) 후 추가 입고는 거부")
    }

    // 6. 동시 과입고 방지: 잔량 10, 4씩 5건
    {
      const po = await makePo(ctx, [{ itemId: ctx.plainItemId, qty: 10 }])
      const results = await Promise.all(Array.from({ length: 5 }, (_, i) => receiving.createReceivingInspection(input(ctx, po, { requestId: rid(`o${i}`), receivedQty: "4", acceptedQty: "4" }))))
      eq(results.filter((r) => r.success).length, 2, "잔량 10 에 4씩 동시 5건: 성공 2건(합 8), 나머지는 거부")
      const s = await snapshot(ctx.plainItemId, po.items[0].id, h.tenantId)
      ok(Number(s.received) <= 10 && s.received === "8", "기입고가 발주수량을 넘지 않음")
      ok(results.filter((r) => !r.success).every((r) => !r.success && /잔여수량/.test(r.message)), "거부 사유는 사용자용 잔여수량 메시지")
    }

    // 7. 별도 부분 입고는 허용
    {
      const po = await makePo(ctx, [{ itemId: ctx.plainItemId, qty: 100 }])
      const a = await receiving.createReceivingInspection(input(ctx, po, { receivedQty: "30", acceptedQty: "30" }))
      eq((await prisma.purchaseOrder.findUniqueOrThrow({ where: { id: po.id } })).status, "PARTIAL_RECEIVED", "부분 입고 후 PARTIAL_RECEIVED")
      const b = await receiving.createReceivingInspection(input(ctx, po, { receivedQty: "70", acceptedQty: "70" }))
      ok(a.success && b.success && !("replayed" in b && b.replayed), "정상적인 별도 부분 입고(다른 requestId)는 허용")
      eq((await prisma.purchaseOrder.findUniqueOrThrow({ where: { id: po.id } })).status, "RECEIVED", "최종 입고 후 RECEIVED")
    }

    // 8. 수량 정밀도
    {
      const po = await makePo(ctx, [{ itemId: ctx.plainItemId, qty: "1000.5" }])
      const okRes = await receiving.createReceivingInspection(input(ctx, po, { receivedQty: "0.3", acceptedQty: "0.1", rejectedQty: "0.2" }))
      ok(okRes.success, "0.3 = 0.1 + 0.2 정확히 일치하면 허용")
      const ri = await prisma.receivingInspection.findFirstOrThrow({ where: { purchaseOrderItemId: po.items[0].id } })
      eq([ri.receivedQty.toString(), ri.acceptedQty.toString(), ri.rejectedQty.toString()], ["0.3", "0.1", "0.2"], "수량이 Decimal(18,6)으로 정확히 저장")
      const bad = async (over: Record<string, unknown>, re: RegExp, label: string) => {
        const r = await receiving.createReceivingInspection(input(ctx, po, over))
        ok(!r.success && re.test(r.message), `${label} → 거부`)
      }
      await bad({ receivedQty: "100", acceptedQty: "100.0005", rejectedQty: "0" }, /합은/, "합격 100.0005 + 불합격 0 ≠ 입고 100 (예전 0.001 허용오차 제거)")
      await bad({ receivedQty: "100", acceptedQty: "99.9995", rejectedQty: "0" }, /합은/, "합격 99.9995 ≠ 입고 100")
      await bad({ receivedQty: "0.1234567", acceptedQty: "0.1234567", rejectedQty: "0" }, /소수점 6자리/, "소수점 7자리")
      await bad({ receivedQty: Number.NaN, acceptedQty: 1, rejectedQty: 0 }, /숫자/, "NaN")
      await bad({ receivedQty: Number.POSITIVE_INFINITY, acceptedQty: 1, rejectedQty: 0 }, /숫자/, "Infinity")
      await bad({ receivedQty: "0", acceptedQty: "0", rejectedQty: "0" }, /0보다/, "입고수량 0")
      await bad({ receivedQty: "5", acceptedQty: "-1", rejectedQty: "6" }, /숫자|0 이상/, "음수 합격수량")
      await bad({ receivedQty: "5000", acceptedQty: "5000", rejectedQty: "0" }, /잔여수량/, "잔량 초과")
    }

    // 9. 중간 실패 → 전체 롤백, 같은 requestId 로 정상 재시도
    {
      const dup = await prisma.lot.create({ data: { tenantId: h.tenantId, itemId: ctx.otherItemId, lotNo: "SUPPLIER-LOT-X", status: "ACTIVE" } })
      const po = await makePo(ctx, [{ itemId: ctx.lotItemId, qty: 50 }])
      const req = input(ctx, po, { receivedQty: "20", acceptedQty: "20", lotNo: dup.lotNo })
      const fail = await receiving.createReceivingInspection(req)
      ok(!fail.success && /다른 품목에 이미 사용 중/.test(fail.message), "다른 품목이 쓰는 LOT 번호로 입고 → 사용자용 오류")
      const s0 = await snapshot(ctx.lotItemId, po.items[0].id, h.tenantId)
      eq({ i: s0.inspections, c: s0.claims, t: s0.txnCount, rows: s0.balanceRows, received: s0.received }, { i: 0, c: 0, t: 0, rows: 0, received: "0" }, "중간 실패: 입고·처리기록·재고거래·재고행·기입고 모두 롤백")
      eq((await prisma.purchaseOrder.findUniqueOrThrow({ where: { id: po.id } })).status, "ORDERED", "중간 실패: 발주 상태 변화 없음")
      eq(await prisma.lot.count({ where: { tenantId: h.tenantId, lotNo: "SUPPLIER-LOT-X" } }), 1, "중간 실패: 기존 LOT 데이터 보존")
      const retry = await receiving.createReceivingInspection({ ...req, lotNo: "SUPPLIER-LOT-OK-1" })
      ok(retry.success && !retry.replayed, "실패 후 같은 requestId 로(고친 내용) 정상 재시도 가능")
      const s1 = await snapshot(ctx.lotItemId, po.items[0].id, h.tenantId)
      eq({ i: s1.inspections, c: s1.claims, t: s1.txnCount, received: s1.received }, { i: 1, c: 1, t: 1, received: "20" }, "재시도 성공: 입고 1회 반영")
      const again = await receiving.createReceivingInspection({ ...req, lotNo: "SUPPLIER-LOT-OK-1" })
      ok(again.success && again.replayed === true, "응답 유실 후 재전송(같은 내용)은 중복 없이 replay")
    }

    // 10. 부분 성공 후 재저장(다이얼로그 시나리오): A 성공, B 실패 → A 재전송은 replay, B 는 고쳐서 성공
    {
      const po = await makePo(ctx, [{ itemId: ctx.plainItemId, qty: 20 }, { itemId: ctx.lotItemId, qty: 20 }])
      const a = input(ctx, po, { purchaseOrderItemId: po.items[0].id, receivedQty: "20", acceptedQty: "20" })
      const bBad = input(ctx, po, { purchaseOrderItemId: po.items[1].id, receivedQty: "99", acceptedQty: "99" })
      const ra = await receiving.createReceivingInspection(a)
      const rb = await receiving.createReceivingInspection(bBad)
      ok(ra.success && !rb.success, "품목 A 성공, 품목 B 실패(잔량 초과)")
      const raAgain = await receiving.createReceivingInspection({ ...a })
      ok(raAgain.success && raAgain.replayed === true, "저장 버튼을 다시 눌러 A 를 재전송해도 중복 입고되지 않음(replay)")
      const rbFixed = await receiving.createReceivingInspection({ ...bBad, requestId: rid("fix"), receivedQty: "20", acceptedQty: "20" })
      ok(rbFixed.success, "B 를 고쳐서 새 requestId 로 보내면 성공")
      eq((await snapshot(ctx.plainItemId, po.items[0].id, h.tenantId)).received, "20", "A 의 기입고는 20 그대로(중복 없음)")
    }

    // 11. 거부 조건
    {
      const po = await makePo(ctx, [{ itemId: ctx.plainItemId, qty: 10 }])
      const other = await makePo(ctx, [{ itemId: ctx.plainItemId, qty: 10 }])
      const mismatch = await receiving.createReceivingInspection(input(ctx, po, { purchaseOrderId: other.id }))
      ok(!mismatch.success && /속해 있지 않/.test(mismatch.message), "다른 발주의 purchaseOrderId 지정 거부")
      for (const status of ["DRAFT", "CANCELLED"] as const) {
        const bad = await makePo(ctx, [{ itemId: ctx.plainItemId, qty: 10 }], status)
        const r = await receiving.createReceivingInspection(input(ctx, bad))
        ok(!r.success && /입고할 수 없는 발주 상태/.test(r.message), `${status} 발주 입고 거부`)
      }
      const otherSite = await prisma.site.create({ data: { tenantId: h.tenantId, code: "S2", name: "Site2" } })
      const wh2 = await prisma.warehouse.create({ data: { tenantId: h.tenantId, siteId: otherSite.id, code: "WH2", name: "WH2" } })
      const wrongWh = await receiving.createReceivingInspection(input(ctx, po, { warehouseId: wh2.id }))
      ok(!wrongWh.success && /사이트/.test(wrongWh.message), "다른 사이트 창고 거부")
      for (const badId of ["", "short", "has space 12345678", "x".repeat(129)]) {
        const r = await receiving.createReceivingInspection(input(ctx, po, { requestId: badId }))
        ok(!r.success, `잘못된 requestId 거부 (${badId.slice(0, 12) || "빈 값"})`)
      }
      eq((await snapshot(ctx.plainItemId, po.items[0].id, h.tenantId)).inspections, 0, "거부된 요청은 입고를 만들지 않음")
      loginAs(h.users.VIEWER)
      const denied = await receiving.createReceivingInspection(input(ctx, po))
      ok(!denied.success && /권한/.test(denied.message), "VIEWER: 입고 권한 없음")
      loginAs(null)
      const anon = await receiving.createReceivingInspection(input(ctx, po))
      ok(!anon.success && /로그인/.test(anon.message), "비로그인: 로그인 필요 안내")
      setRawToken("a.b.c")
      ok(!(await receiving.createReceivingInspection(input(ctx, po))).success, "위조 토큰: 거부")
      loginAs(h.users.OWNER)
    }

    // 12. LOT 자동채번 동시 입고: LOT 번호 중복 없음
    {
      const po = await makePo(ctx, [{ itemId: ctx.lotItemId, qty: 200 }])
      const results = await Promise.all(Array.from({ length: 8 }, (_, i) => receiving.createReceivingInspection(input(ctx, po, { requestId: rid(`l${i}`), receivedQty: "10", acceptedQty: "10" }))))
      ok(results.every((r) => r.success), `LOT 자동발행 동시 8건 모두 성공 (실패: ${JSON.stringify(results.filter((r) => !r.success))})`)
      const lots = await prisma.inventoryTransaction.findMany({ where: { tenantId: h.tenantId, refId: po.id }, select: { lotId: true } })
      eq(new Set(lots.map((l) => l.lotId)).size, 8, "LOT 자동발행 동시 8건: LOT 8개 모두 서로 다름")
      const bal = await prisma.inventoryBalance.findMany({ where: { tenantId: h.tenantId, itemId: ctx.lotItemId, lotId: { in: lots.map((l) => l.lotId!) } } })
      eq(bal.length, 8, "LOT 별 재고행 8개")
    }

    // 13. A-31: 내부 오류 메시지 비노출
    {
      const po = await makePo(ctx, [{ itemId: ctx.plainItemId, qty: 10 }])
      const original = prisma.warehouse.findFirst
      const logs: string[] = []
      const origErr = console.error
      console.error = (...a: unknown[]) => { logs.push(a.map(String).join(" ")) }
      ;(prisma.warehouse as unknown as { findFirst: unknown }).findFirst = async () => { throw new Error("Invalid `prisma.warehouse.findFirst()` invocation: connection to postgresql://user:SECRETPW@db.example.com:5432/postgres failed (P1001)") }
      let res
      try { res = await receiving.createReceivingInspection(input(ctx, po)) } finally {
        ;(prisma.warehouse as unknown as { findFirst: unknown }).findFirst = original
        console.error = origErr
      }
      ok(!res.success && !/prisma|postgres|SECRETPW|P1001|connection/i.test(res.message), "내부 DB 오류는 사용자에게 노출되지 않음(일반 안내문)")
      ok(!res.success && /오류가 발생했습니다/.test(res.message), "일반 안내문 표시")
      ok(logs.length > 0 && !logs.join(" ").includes("SECRETPW"), "서버 로그에도 접속 정보(비밀번호)는 남지 않음 " + JSON.stringify(logs).slice(0, 400))
    }

    // 14. A-03/A-04: 발주 동시 등록·롤백·필터
    {
      const payload = (i: number) => ({
        supplierId: ctx.supplierId, orderDate: new Date(), expectedDate: new Date(), status: "ORDERED" as const,
        items: [{ itemId: ctx.plainItemId, qty: 5 + i, unitPrice: 10 }],
      })
      await prisma.purchaseOrder.deleteMany({ where: { tenantId: h.tenantId, orderNo: { startsWith: "PO-" } } })
      const created = await Promise.all(Array.from({ length: 20 }, (_, i) => poActions.createPurchaseOrder(h.tenantId, h.siteId, payload(i))))
      ok(created.every((r) => r.success), `동시 발주 등록 20건 모두 성공 (실패: ${JSON.stringify(created.filter((r) => !r.success))})`)
      const orders = await prisma.purchaseOrder.findMany({ where: { tenantId: h.tenantId, orderNo: { startsWith: "PO-" } }, select: { orderNo: true } })
      const nos = orders.map((o) => o.orderNo).sort()
      eq(new Set(nos).size, 20, "동시 발주 20건: 발주번호 중복 0")
      ok(nos.every((n) => /^PO-\d{4}-\d{3}$/.test(n)) && nos[0].endsWith("-001") && nos[19].endsWith("-020"), `발주번호 형식(PO-연도-3자리) 유지, 001~020 연속 (${nos[0]} … ${nos[19]})`)
      const fail = await poActions.createPurchaseOrder(h.tenantId, h.siteId, { ...payload(0), supplierId: "no-such-supplier" })
      ok(!fail.success && !/prisma|foreign key|constraint/i.test(fail.success ? "" : fail.error), "발주 등록 실패는 사용자용 메시지(내부 오류 비노출)")
      eq(await prisma.purchaseOrder.count({ where: { tenantId: h.tenantId, orderNo: { startsWith: "PO-" } } }), 20, "발주 등록 실패 시 데이터가 남지 않음(롤백)")
      eq(await prisma.purchaseOrderItem.count({ where: { purchaseOrder: { tenantId: h.tenantId, orderNo: { startsWith: "PO-" } } } }), 20, "발주 품목도 롤백 없이 20개만 존재")
      const empty = await poActions.createPurchaseOrder(h.tenantId, h.siteId, { ...payload(0), items: [] })
      ok(!empty.success, "품목 없는 발주는 거부")
      loginAs(h.users.VIEWER)
      const denied = await poActions.createPurchaseOrder(h.tenantId, h.siteId, payload(0))
      ok(!denied.success && /권한/.test(denied.error), "VIEWER: 발주 등록 권한 없음(결과로 반환)")
      loginAs(h.users.OWNER)

      // A-04: note NULL / 빈 문자열 일반 발주는 보이고 외주발주만 제외
      const vNull = await makePo(ctx, [{ itemId: ctx.plainItemId, qty: 1 }], "ORDERED", null, "VIS-NULL")
      const vEmpty = await makePo(ctx, [{ itemId: ctx.plainItemId, qty: 1 }], "ORDERED", "", "VIS-EMPTY")
      const vNote = await makePo(ctx, [{ itemId: ctx.plainItemId, qty: 1 }], "ORDERED", "일반 메모", "VIS-NOTE")
      const hOs = await makePo(ctx, [{ itemId: ctx.plainItemId, qty: 1 }], "ORDERED", null, "OS-HIDDEN-1")
      const hTag = await makePo(ctx, [{ itemId: ctx.plainItemId, qty: 1 }], "ORDERED", "x [OUTSOURCING] y", "HIDE-TAG")
      const list = (await poActions.getPurchaseOrders(h.tenantId)).map((o) => o.orderNo)
      ok(["VIS-NULL", "VIS-EMPTY", "VIS-NOTE"].every((n) => list.includes(n)), "A-04: note NULL·빈 문자열·일반 메모 발주는 목록에 보임")
      ok(!list.includes("OS-HIDDEN-1") && !list.includes("HIDE-TAG"), "A-04: OS- 접두·[OUTSOURCING] 발주는 제외")
      const pending = (await poActions.getPendingPurchaseOrdersForReceipt(h.tenantId, h.siteId)).map((o) => o.orderNo)
      ok(["VIS-NULL", "VIS-EMPTY", "VIS-NOTE"].every((n) => pending.includes(n)) && !pending.includes("OS-HIDDEN-1") && !pending.includes("HIDE-TAG"), "A-04: 자재입고 대기 목록도 같은 기준")
      void vNull; void vEmpty; void vNote; void hOs; void hTag
    }

    // 15. 데이터 전반 정합성: 재고수량 = 합격 입고 합계 = 재고거래 합계
    {
      const inspections = await prisma.receivingInspection.findMany({ where: { purchaseOrderItem: { purchaseOrder: { tenantId: h.tenantId } } }, select: { acceptedQty: true, purchaseOrderItem: { select: { itemId: true } } } })
      const txns = await prisma.inventoryTransaction.findMany({ where: { tenantId: h.tenantId, txType: "RECEIPT" }, select: { qty: true, itemId: true } })
      const balances = await prisma.inventoryBalance.findMany({ where: { tenantId: h.tenantId }, select: { qtyOnHand: true, itemId: true } })
      const total = (xs: Array<{ v: { toString(): string } }>) => xs.reduce<bigint>((a, x) => a + scale.toScaledQty(x.v.toString()), BigInt(0))
      const a = total(inspections.map((i) => ({ v: i.acceptedQty })))
      eq(total(txns.map((t) => ({ v: t.qty }))), a, "전체 정합성: 입고 재고거래 합계 = 합격 입고 합계")
      eq(total(balances.map((b) => ({ v: b.qtyOnHand }))), a, "전체 정합성: 재고수량 합계 = 합격 입고 합계")
      const dupTx = await prisma.inventoryTransaction.groupBy({ by: ["txNo"], where: { tenantId: h.tenantId }, _count: { txNo: true }, having: { txNo: { _count: { gt: 1 } } } })
      eq(dupTx.length, 0, "전체 정합성: 재고거래 번호 중복 0")
      const dupReq = await prisma.receivingRequest.groupBy({ by: ["requestId"], where: { tenantId: h.tenantId }, _count: { requestId: true }, having: { requestId: { _count: { gt: 1 } } } })
      eq(dupReq.length, 0, "전체 정합성: requestId 중복 0")
    }

    console.log(`\nreceiving integrity: ${passed} PASS`)
  } finally {
    const t = h.tenantId
    for (const op of [
      () => prisma.receivingRequest.deleteMany({ where: { tenantId: t } }),
      () => prisma.receivingInspection.deleteMany({ where: { purchaseOrderItem: { purchaseOrder: { tenantId: t } } } }),
      () => prisma.inventoryTransaction.deleteMany({ where: { tenantId: t } }),
      () => prisma.inventoryBalance.deleteMany({ where: { tenantId: t } }),
      () => prisma.lotNumberReservation.deleteMany({ where: { tenantId: t } }),
      () => prisma.lot.deleteMany({ where: { tenantId: t } }),
      () => prisma.purchaseOrderItem.deleteMany({ where: { purchaseOrder: { tenantId: t } } }),
      () => prisma.purchaseOrder.deleteMany({ where: { tenantId: t } }),
      () => prisma.item.deleteMany({ where: { tenantId: t } }),
      () => prisma.warehouse.deleteMany({ where: { tenantId: t } }),
      () => prisma.businessPartner.deleteMany({ where: { tenantId: t } }),
    ]) await op().catch(() => undefined)
    await cleanupHarness(h)
    await prisma.$disconnect()
  }
}
main().catch((e) => { console.error(e); process.exit(1) })
