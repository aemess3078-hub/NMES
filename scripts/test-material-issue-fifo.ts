/**
 * 동일 자재 복수 LOT 출고 — FIFO 제안 + 서버 재검증 (실제 PostgreSQL, 로컬 테스트 DB 전용)
 *
 *   NMES_TEST_DB_CONFIRM=YES_LOCAL_TEST_DB DATABASE_URL=…/nmes_v2_*_test npm run test:material-issue-fifo
 */
import assert from "node:assert/strict"
import { suggestFifoLots } from "../src/lib/material-issue/lot-fifo"
import { cleanupHarness, loginAs, prisma, seedHarness } from "./helpers/action-test-harness"

const issue = require("../src/lib/actions/material-issue.actions") as typeof import("../src/lib/actions/material-issue.actions")
const st = require("../src/lib/actions/stock-transfer.actions") as typeof import("../src/lib/actions/stock-transfer.actions")

let pass = 0
async function t(name: string, fn: () => Promise<void>) {
  try { await fn(); pass++; console.log(`PASS ${name}`) } catch (e) { console.error(`FAIL ${name}:`, e instanceof Error ? e.message : e); process.exitCode = 1 }
}
const N = (v: unknown) => Number(v)
const d = (day: number) => new Date(Date.UTC(2026, 0, day)).toISOString()

async function main() {
  // ── 순수 제안 규칙 ──
  await t("U1 FIFO 제안: 입고일 순으로 채우고 부족분 표시, 0 재고·잘못된 수량 무시", async () => {
    const opts = [
      { lotId: "C", lotNo: "C", warehouseId: "w", qtyAvailable: 100, inboundAt: d(3) },
      { lotId: "A", lotNo: "A", warehouseId: "w", qtyAvailable: 30, inboundAt: d(1) },
      { lotId: "B", lotNo: "B", warehouseId: "w", qtyAvailable: 50, inboundAt: d(2) },
      { lotId: "Z", lotNo: "Z", warehouseId: "w", qtyAvailable: 0, inboundAt: d(0) },
    ]
    const s = suggestFifoLots(opts, 100)
    assert.deepEqual(s.lots.map((l) => [l.lotId, l.qty]), [["A", 30], ["B", 50], ["C", 20]])
    assert.equal(s.shortage, 0)
    assert.equal(suggestFifoLots(opts, 500).shortage, 320) // 가용 합계 180 → 500 요청 시 320 부족
    assert.deepEqual(suggestFifoLots(opts, 0), { lots: [], shortage: 0 })
    assert.deepEqual(suggestFifoLots(opts, Number.NaN), { lots: [], shortage: 0 })
    const frac = suggestFifoLots([{ lotId: "A", lotNo: "A", warehouseId: "w", qtyAvailable: 0.3, inboundAt: d(1) }, { lotId: "B", lotNo: "B", warehouseId: "w", qtyAvailable: 5, inboundAt: d(2) }], 0.6)
    assert.deepEqual(frac.lots.map((l) => l.qty), [0.3, 0.3])
  })

  const h = await seedHarness("fi")
  const tenantId = h.tenantId
  loginAs(h.users.ADMIN)
  const wh = await prisma.warehouse.create({ data: { tenantId, siteId: h.siteId, code: "W1", name: "창고1" } })
  const wh2 = await prisma.warehouse.create({ data: { tenantId, siteId: h.siteId, code: "W2", name: "창고2" } })
  const fg = await prisma.item.create({ data: { tenantId, code: "FG", name: "FG", itemType: "FINISHED" } })
  const rm = await prisma.item.create({ data: { tenantId, code: "RM", name: "LOT 자재", itemType: "RAW_MATERIAL", isLotTracked: true } })
  const bom = await prisma.bOM.create({ data: { tenantId, itemId: fg.id, version: "1", bomItems: { create: [{ componentItemId: rm.id, seq: 1, qtyPer: 1, scrapRate: 0 }] } } })
  const wc = await prisma.workCenter.create({ data: { siteId: h.siteId, code: "WC", name: "wc" } })
  const routing = await prisma.routing.create({ data: { tenantId, code: "R1", name: "r", version: "1", status: "ACTIVE", scope: "COMMON", operations: { create: [{ seq: 10, operationCode: "OP", name: "op", workCenterId: wc.id, standardTime: 1 }] } } })
  let woSeq = 0
  const mkWo = (planned: number) => prisma.workOrder.create({ data: { tenantId, siteId: h.siteId, itemId: fg.id, bomId: bom.id, routingId: routing.id, orderNo: `WO-F${++woSeq}`, plannedQty: planned, status: "RELEASED" } })
  const mkLot = async (lotNo: string, qty: number, inbound: Date, status: "ACTIVE" | "ON_HOLD" | "QUARANTINE" = "ACTIVE", warehouseId = wh.id) => {
    const lot = await prisma.lot.create({ data: { tenantId, itemId: rm.id, lotNo, status } })
    await prisma.inventoryBalance.create({ data: { tenantId, siteId: h.siteId, itemId: rm.id, lotId: lot.id, warehouseId, qtyOnHand: qty, qtyAvailable: qty } })
    await prisma.inventoryTransaction.create({ data: { tenantId, itemId: rm.id, lotId: lot.id, toLocationId: warehouseId, txNo: `RCP-${lotNo}`, txType: "RECEIPT", qty, txAt: inbound } })
    return lot
  }
  const onHand = async (lotId: string, warehouseId = wh.id) => N((await prisma.inventoryBalance.findFirstOrThrow({ where: { tenantId, lotId, warehouseId } })).qtyOnHand)
  const rid = (n: string) => `fifo-${n}-${h.suffix}`.replace(/[^A-Za-z0-9_-]/g, "").padEnd(16, "x").slice(0, 100)
  const call = (workOrderId: string, issueQty: number, lots: Array<{ lotId: string; warehouseId: string; quantity: number }>, requestId?: string) =>
    issue.issueMaterialsForWorkOrder({ workOrderId, siteId: h.siteId, warehouseId: wh.id, requestId, items: [{ itemId: rm.id, issueQty, requiredQty: 0, reservationId: null, lots }] as never }, tenantId)

  const lotA = await mkLot("LOT-A", 30, new Date(Date.UTC(2026, 0, 1)))
  const lotB = await mkLot("LOT-B", 50, new Date(Date.UTC(2026, 0, 2)))
  const lotC = await mkLot("LOT-C", 100, new Date(Date.UTC(2026, 0, 3)))
  const lotHold = await mkLot("LOT-HOLD", 100, new Date(Date.UTC(2025, 11, 1)), "ON_HOLD")
  const lotQ = await mkLot("LOT-Q", 100, new Date(Date.UTC(2025, 11, 2)), "QUARANTINE")

  await t("F1 LOT 목록: 입고일 FIFO 순서, 보류·격리 LOT 제외, 입고일 제공", async () => {
    const list = (await issue.getLotStockByItems([rm.id], tenantId))[rm.id]
    assert.deepEqual(list.map((l) => l.lotNo), ["LOT-A", "LOT-B", "LOT-C"])
    assert.ok(list.every((l) => !!l.inboundAt))
    assert.ok(!list.some((l) => l.lotId === lotHold.id || l.lotId === lotQ.id))
  })
  const wo1 = await mkWo(100)
  await t("F2 FIFO 제안(100) 그대로 한 번에 분할 출고: LOT별 수불·추적·재고 정확, 예약 충족", async () => {
    const list = (await issue.getLotStockByItems([rm.id], tenantId))[rm.id]
    const s = suggestFifoLots(list.map((l) => ({ lotId: l.lotId, lotNo: l.lotNo, warehouseId: l.warehouseId, qtyAvailable: l.qtyAvailable, inboundAt: l.inboundAt ?? null })), 100)
    assert.deepEqual(s.lots.map((l) => l.qty), [30, 50, 20])
    const r = await call(wo1.id, 100, s.lots.map((l) => ({ lotId: l.lotId, warehouseId: l.warehouseId, quantity: l.qty })), rid("f2"))
    assert.equal(r.ok, true, r.error)
    assert.deepEqual([await onHand(lotA.id), await onHand(lotB.id), await onHand(lotC.id)], [0, 0, 80])
    const txs = await prisma.inventoryTransaction.findMany({ where: { tenantId, refType: "WORK_ORDER", refId: wo1.id, txType: "ISSUE" } })
    assert.deepEqual(txs.map((x) => N(x.qty)).sort((a, b) => a - b), [20, 30, 50])
    assert.equal(await prisma.workOrderMaterialLot.count({ where: { workOrderId: wo1.id, materialItemId: rm.id } }), 3)
    const res = await prisma.materialReservation.findFirstOrThrow({ where: { workOrderId: wo1.id, itemId: rm.id } })
    assert.equal(N(res.issuedQty), 100)
    assert.equal(res.status, "FULFILLED")
  })
  await t("F3 같은 요청 ID 재전송은 재고를 다시 차감하지 않는다(중복 요청)", async () => {
    const r = await call(wo1.id, 100, [{ lotId: lotC.id, warehouseId: wh.id, quantity: 20 }], rid("f2"))
    assert.ok(r.ok === false || r.ok === true)
    assert.equal(await onHand(lotC.id), 80)
  })
  const lotD = await mkLot("LOT-D", 60, new Date(Date.UTC(2026, 0, 4)))
  const lotE = await mkLot("LOT-E", 60, new Date(Date.UTC(2026, 0, 5)))
  const wo2 = await mkWo(100)
  await t("F4 사용자가 제안 수량을 바꿔도 합계가 필요량이면 출고(LOT-C 10 / LOT-D 60 / LOT-E 30)", async () => {
    const r = await call(wo2.id, 100, [{ lotId: lotC.id, warehouseId: wh.id, quantity: 10 }, { lotId: lotD.id, warehouseId: wh.id, quantity: 60 }, { lotId: lotE.id, warehouseId: wh.id, quantity: 30 }], rid("f4"))
    assert.equal(r.ok, true, r.error)
    assert.deepEqual([await onHand(lotC.id), await onHand(lotD.id), await onHand(lotE.id)], [70, 0, 30])
  })
  const wo3 = await mkWo(100)
  await t("F5 부적격 LOT(보류·격리)·다른 품목·과출고는 차단", async () => {
    const hold = await call(wo3.id, 10, [{ lotId: lotHold.id, warehouseId: wh.id, quantity: 10 }], rid("f5a"))
    assert.equal(hold.ok, false)
    const quarantine = await call(wo3.id, 10, [{ lotId: lotQ.id, warehouseId: wh.id, quantity: 10 }], rid("f5b"))
    assert.equal(quarantine.ok, false)
    const over = await call(wo3.id, 101, [{ lotId: lotC.id, warehouseId: wh.id, quantity: 70 }, { lotId: lotE.id, warehouseId: wh.id, quantity: 30 }, { lotId: lotHold.id, warehouseId: wh.id, quantity: 1 }], rid("f5c"))
    assert.equal(over.ok, false)
    assert.equal(await onHand(lotC.id), 70)
  })
  await t("F6 한 LOT 라도 재고가 모자라면 요청 전체 롤백(앞선 LOT 도 출고되지 않음)", async () => {
    const before = [await onHand(lotC.id), await onHand(lotE.id)]
    const r = await call(wo3.id, 80, [{ lotId: lotC.id, warehouseId: wh.id, quantity: 30 }, { lotId: lotE.id, warehouseId: wh.id, quantity: 50 }], rid("f6"))
    assert.equal(r.ok, false)
    assert.deepEqual([await onHand(lotC.id), await onHand(lotE.id)], before)
    assert.equal(await prisma.inventoryTransaction.count({ where: { tenantId, refType: "WORK_ORDER", refId: wo3.id } }), 0)
  })
  await t("F7 누적 출고 초과 차단: 필요 100 을 이미 출고한 작업지시에 추가 출고 불가", async () => {
    const r = await call(wo1.id, 5, [{ lotId: lotC.id, warehouseId: wh.id, quantity: 5 }], rid("f7"))
    assert.equal(r.ok, false)
    assert.equal(await onHand(lotC.id), 70)
  })
  await t("F8 동시 출고: 같은 LOT(70) 에서 두 작업지시가 각 50 → 1건만 성공, 음수 없음", async () => {
    const [a, b] = await Promise.all([mkWo(50), mkWo(50)])
    const results = await Promise.all([call(a.id, 50, [{ lotId: lotC.id, warehouseId: wh.id, quantity: 50 }], rid("f8a")), call(b.id, 50, [{ lotId: lotC.id, warehouseId: wh.id, quantity: 50 }], rid("f8b"))])
    assert.equal(results.filter((r) => r.ok).length, 1)
    assert.equal(await onHand(lotC.id), 20)
  })
  await t("F9 이동과 자재출고 동시 요청: 같은 LOT 20 을 출고 20 vs 이동 20 → 한쪽만 성공, 합계 보존·음수 없음", async () => {
    const wo = await mkWo(20)
    loginAs(h.users.ADMIN)
    const src = await prisma.inventoryBalance.findFirstOrThrow({ where: { tenantId, lotId: lotC.id, warehouseId: wh.id } })
    const [issued, moved] = await Promise.all([
      call(wo.id, 20, [{ lotId: lotC.id, warehouseId: wh.id, quantity: 20 }], rid("f9")),
      st.transferInventoryStock({ balanceId: src.id, toWarehouseId: wh2.id, qty: 20, reason: "동시 이동", requestId: rid("f9m") }),
    ])
    const left = await onHand(lotC.id)
    const dest = await prisma.inventoryBalance.findFirst({ where: { tenantId, lotId: lotC.id, warehouseId: wh2.id } })
    const total = left + N(dest?.qtyOnHand ?? 0)
    assert.ok(left >= 0)
    assert.equal(issued.ok && moved.success, false, "둘 다 성공하면 중복 사용")
    assert.equal(total, issued.ok ? 0 : 20, `출고 성공이면 합계 0, 이동 성공이면 합계 20(창고만 이동) :: ${JSON.stringify({ issuedOk: issued.ok, issuedErr: (issued as { error?: string }).error, moved, left, dest: dest ? N(dest.qtyOnHand) : null, total })}`)
  })

  console.log(`\n${pass} passed`)
  await cleanupHarness(h)
}
main().catch((e) => { console.error(e); process.exitCode = 1 }).finally(() => prisma.$disconnect())
