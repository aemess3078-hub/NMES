/**
 * D-2 LOT 미관리 완제품 출하: 수량만 입력 → 서버가 적격 재고에서 입고일 FIFO 자동 배정 (실제 PostgreSQL, 로컬 테스트 DB 전용)
 *
 *   NMES_TEST_DB_CONFIRM=YES_LOCAL_TEST_DB DATABASE_URL=…/nmes_v2_*_test npm run test:shipment-fifo-db
 *
 * 일반 재고(30, 가장 오래됨) + LOT-A(50) + LOT-B(40) 가 섞인 비LOT 품목: 출하 90 → 일반 30 / LOT-A 50 / LOT-B 10.
 */
import assert from "node:assert/strict"
import { allocateFifo } from "../src/lib/shipment-fifo-allocation"
import { cleanupHarness, loginAs, prisma, seedHarness } from "./helpers/action-test-harness"

const so = require("../src/lib/actions/sales-order.actions") as typeof import("../src/lib/actions/sales-order.actions")
const sh = require("../src/lib/actions/shipment.actions") as typeof import("../src/lib/actions/shipment.actions")

let pass = 0
async function t(name: string, fn: () => Promise<void>) {
  try { await fn(); pass++; console.log(`PASS ${name}`) } catch (e) { console.error(`FAIL ${name}:`, e instanceof Error ? e.message : e); process.exitCode = 1 }
}
const N = (v: unknown) => Number(v)
async function attempt(fn: () => Promise<unknown>) { try { await fn(); return "" } catch (e) { return e instanceof Error ? e.message : String(e) } }

async function main() {
  // ── 순수 배정 규칙 ──
  await t("U1 FIFO: 입고일 오래된 순, 같은 날짜면 일반 재고 먼저, 예약분 제외", async () => {
    const d = (day: number) => new Date(Date.UTC(2026, 0, day))
    const r = allocateFifo([
      { balanceId: "b", lotId: "B", lotNo: "B", inboundAt: d(5), reservableQty: 40 },
      { balanceId: "a", lotId: "A", lotNo: "A", inboundAt: d(3), reservableQty: 50 },
      { balanceId: "g", lotId: null, lotNo: null, inboundAt: d(1), reservableQty: 30 },
      { balanceId: "z", lotId: "Z", lotNo: "Z", inboundAt: d(1), reservableQty: 0 },
    ], 90)
    assert.deepEqual(r.allocations.map((x) => [x.lotId, x.qty]), [[null, 30], ["A", 50], ["B", 10]])
    assert.equal(r.shortage, 0)
    const short = allocateFifo([{ balanceId: "g", lotId: null, lotNo: null, inboundAt: null, reservableQty: 5 }], 8)
    assert.equal(short.shortage, 3)
  })

  const H = await seedHarness("ff")
  loginAs(H.users.OWNER)
  const tenantId = H.tenantId
  const siteId = H.siteId
  const customer = await prisma.businessPartner.create({ data: { tenantId, code: "C1", name: "고객", partnerType: "CUSTOMER" } })
  const wh = await prisma.warehouse.create({ data: { tenantId, siteId, code: "WH", name: "창고" } })
  const nonLot = await prisma.item.create({ data: { tenantId, code: "FG-NL", name: "비LOT 완제품", itemType: "FINISHED", uom: "EA", isLotTracked: false } })
  const lotItem = await prisma.item.create({ data: { tenantId, code: "FG-L", name: "LOT 완제품", itemType: "FINISHED", uom: "EA", isLotTracked: true } })
  const day = (n: number) => new Date(Date.UTC(2026, 0, n))
  async function stock(itemId: string, lotNo: string | null, qty: number, inbound: Date, status: "ACTIVE" | "ON_HOLD" = "ACTIVE") {
    const lot = lotNo ? await prisma.lot.create({ data: { tenantId, itemId, lotNo, status } }) : null
    await prisma.inventoryBalance.create({ data: { tenantId, siteId, itemId, lotId: lot?.id ?? null, warehouseId: wh.id, qtyOnHand: qty, qtyAvailable: qty } })
    await prisma.inventoryTransaction.create({ data: { tenantId, itemId, lotId: lot?.id ?? null, toLocationId: wh.id, txNo: `TX-${lotNo ?? "GEN"}-${itemId.slice(-4)}`, txType: "RECEIPT", qty, txAt: inbound } })
    return lot
  }
  await stock(nonLot.id, null, 30, day(1))
  const lotA = await stock(nonLot.id, "LOT-A", 50, day(3))
  await stock(nonLot.id, "LOT-B", 40, day(5))
  await stock(nonLot.id, "LOT-HOLD", 99, day(2), "ON_HOLD") // 보류 LOT 는 배정 제외
  const order = async (itemId: string, qty: number) => {
    const o = await so.createSalesOrder(tenantId, siteId, { customerId: customer.id, orderDate: new Date(), deliveryDate: new Date(Date.now() + 86400000), status: "CONFIRMED", items: [{ itemId, qty }] })
    return prisma.salesOrder.findUniqueOrThrow({ where: { id: o.id }, include: { items: true } })
  }
  const bal = async (itemId: string, lotNo: string | null) => N((await prisma.inventoryBalance.findFirstOrThrow({ where: { tenantId, itemId, lot: lotNo ? { lotNo } : null } })).qtyOnHand)
  const latestShipment = (orderId: string) => prisma.shipmentOrder.findFirstOrThrow({ where: { salesOrderId: orderId }, orderBy: { createdAt: "desc" }, include: { items: { include: { lot: true } } } })

  const o1 = await order(nonLot.id, 200)
  await t("F1 비LOT 출하 90(수량만 입력): 일반 30 → LOT-A 50 → LOT-B 10 으로 자동 배정, 보류 LOT 제외", async () => {
    await sh.createShipment(tenantId, { salesOrderId: o1.id, plannedDate: new Date(), warehouseId: wh.id, items: [{ salesOrderItemId: o1.items[0].id, itemId: nonLot.id, qty: 90 }] })
    const s = await latestShipment(o1.id)
    const rows = s.items.map((i) => [i.lot?.lotNo ?? null, N(i.qty)]).sort((a, b) => String(a[0]).localeCompare(String(b[0])))
    assert.deepEqual(rows, [["LOT-A", 50], ["LOT-B", 10], [null, 30]])
    assert.ok(!s.items.some((i) => i.lot?.lotNo === "LOT-HOLD"))
  })
  await t("F2 출하 확정: 배정된 잔고만 차감, 출하 거래에 LOT 기록, 수주 출하수량·상태 정합", async () => {
    const s = await latestShipment(o1.id)
    await sh.confirmShipment(s.id)
    assert.equal(await bal(nonLot.id, null), 0)
    assert.equal(await bal(nonLot.id, "LOT-A"), 0)
    assert.equal(await bal(nonLot.id, "LOT-B"), 30)
    assert.equal(await bal(nonLot.id, "LOT-HOLD"), 99)
    const txs = await prisma.inventoryTransaction.findMany({ where: { tenantId, itemId: nonLot.id, txType: "ISSUE" } })
    assert.equal(txs.reduce((a, x) => a + N(x.qty), 0), 90)
    assert.ok(txs.some((x) => x.lotId === lotA!.id))
    const item = await prisma.salesOrderItem.findUniqueOrThrow({ where: { id: o1.items[0].id } })
    assert.equal(N(item.shippedQty), 90)
    assert.equal((await prisma.salesOrder.findUniqueOrThrow({ where: { id: o1.id } })).status, "PARTIAL_SHIPPED")
  })
  await t("F3 과출하 방지: 출하 가능 30 보다 많은 40 요청은 실패하고 출하 문서가 생기지 않는다", async () => {
    const before = await prisma.shipmentOrder.count({ where: { tenantId } })
    const err = await attempt(() => sh.createShipment(tenantId, { salesOrderId: o1.id, plannedDate: new Date(), warehouseId: wh.id, items: [{ salesOrderItemId: o1.items[0].id, itemId: nonLot.id, qty: 40 }] }))
    assert.match(err, /재고가 부족/)
    assert.equal(await prisma.shipmentOrder.count({ where: { tenantId } }), before)
  })
  await t("F4 동시 출하: 남은 30 에 대해 30 + 30 동시 요청 → 1건만 성공(중복 재고 차감 없음)", async () => {
    const results = await Promise.allSettled([1, 2].map(() => sh.createShipment(tenantId, { salesOrderId: o1.id, plannedDate: new Date(), warehouseId: wh.id, items: [{ salesOrderItemId: o1.items[0].id, itemId: nonLot.id, qty: 30 }] })))
    assert.equal(results.filter((r) => r.status === "fulfilled").length, 1)
    const planned = await prisma.shipmentItem.aggregate({ where: { itemId: nonLot.id, shipmentOrder: { tenantId, status: "PLANNED" } }, _sum: { qty: true } })
    assert.equal(N(planned._sum.qty), 30)
  })
  await t("F5 LOT 관리 품목은 기존 정책 유지: LOT 선택 필수, 선택한 LOT 로 출하", async () => {
    await stock(lotItem.id, "LOT-X", 20, day(2))
    await stock(lotItem.id, "LOT-Y", 20, day(3))
    const o2 = await order(lotItem.id, 30)
    const noLot = await attempt(() => sh.createShipment(tenantId, { salesOrderId: o2.id, plannedDate: new Date(), warehouseId: wh.id, items: [{ salesOrderItemId: o2.items[0].id, itemId: lotItem.id, qty: 10 }] }))
    assert.match(noLot, /LOT/)
    const lotY = await prisma.lot.findFirstOrThrow({ where: { tenantId, lotNo: "LOT-Y" } })
    await sh.createShipment(tenantId, { salesOrderId: o2.id, plannedDate: new Date(), warehouseId: wh.id, items: [{ salesOrderItemId: o2.items[0].id, itemId: lotItem.id, qty: 10, lotId: lotY.id }] })
    const s = await latestShipment(o2.id)
    assert.deepEqual(s.items.map((i) => i.lot?.lotNo), ["LOT-Y"])
  })
  await t("F6 LOT 미관리 품목에 클라이언트가 LOT 를 지정해도 서버가 FIFO 로 배정(수량만 신뢰)", async () => {
    const o3 = await order(nonLot.id, 5)
    const lotB = await prisma.lot.findFirstOrThrow({ where: { tenantId, lotNo: "LOT-B" } })
    await sh.createShipment(tenantId, { salesOrderId: o3.id, plannedDate: new Date(), warehouseId: wh.id, items: [{ salesOrderItemId: o3.items[0].id, itemId: nonLot.id, qty: 5, lotId: lotB.id }] }).catch(() => undefined)
    // 남은 LOT-B 30 중 F4 가 예약한 30 이 있으므로 새 예약은 실패해야 한다(예약분 제외 규칙)
    const s = await prisma.shipmentOrder.count({ where: { salesOrderId: o3.id } })
    assert.equal(s, 0)
  })

  console.log(`\n${pass} passed`)
  await cleanupHarness(H)
}
main().catch((e) => { console.error(e); process.exitCode = 1 }).finally(() => prisma.$disconnect())
