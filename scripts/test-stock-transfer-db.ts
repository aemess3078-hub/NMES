/**
 * D-02 창고 간 재고이동 + 역거래 (실제 PostgreSQL, 로컬 테스트 DB 전용)
 *
 *   NMES_TEST_DB_CONFIRM=YES_LOCAL_TEST_DB DATABASE_URL=…/nmes_v2_*_test npm run test:stock-transfer-db
 */
import assert from "node:assert/strict"
import { cleanupHarness, isDenied, loginAs, outcome, prisma, seedHarness } from "./helpers/action-test-harness"

const st = require("../src/lib/actions/stock-transfer.actions") as typeof import("../src/lib/actions/stock-transfer.actions")
const so = require("../src/lib/actions/sales-order.actions") as typeof import("../src/lib/actions/sales-order.actions")
const sh = require("../src/lib/actions/shipment.actions") as typeof import("../src/lib/actions/shipment.actions")

let pass = 0
async function t(name: string, fn: () => Promise<void>) {
  try { await fn(); pass++; console.log(`PASS ${name}`) } catch (e) { console.error(`FAIL ${name}:`, e instanceof Error ? e.message : e); process.exitCode = 1 }
}
const N = (v: unknown) => Number(v)
const rid = () => `req-${Math.random().toString(36).slice(2, 10)}-${Date.now()}`

async function main() {
  const H = await seedHarness("tr")
  loginAs(H.users.MANAGER)
  const tenantId = H.tenantId
  const siteId = H.siteId
  const site2 = await prisma.site.create({ data: { tenantId, code: "S2", name: "제2공장" } })
  const mkWh = (code: string, sId = siteId) => prisma.warehouse.create({ data: { tenantId, siteId: sId, code, name: `창고${code}` } })
  const whA = await mkWh("A")
  const whB = await mkWh("B")
  const whC = await mkWh("C")
  const whOther = await mkWh("X", site2.id)
  const lotItem = await prisma.item.create({ data: { tenantId, code: "RM-L", name: "LOT 자재", itemType: "RAW_MATERIAL", uom: "KG", isLotTracked: true } })
  const plain = await prisma.item.create({ data: { tenantId, code: "FG-P", name: "일반 완제품", itemType: "FINISHED", uom: "EA", isLotTracked: false } })
  const lot1 = await prisma.lot.create({ data: { tenantId, itemId: lotItem.id, lotNo: "LOT-001" } })
  const bal = (warehouseId: string, itemId: string, lotId: string | null, qty: number, hold = 0) =>
    prisma.inventoryBalance.create({ data: { tenantId, siteId: warehouseId === whOther.id ? site2.id : siteId, itemId, warehouseId, lotId, qtyOnHand: qty, qtyAvailable: qty - hold, qtyHold: hold } })
  const read = async (warehouseId: string, itemId: string, lotId: string | null) =>
    prisma.inventoryBalance.findFirst({ where: { tenantId, warehouseId, itemId, lotId } })
  const total = async (itemId: string) => N((await prisma.inventoryBalance.aggregate({ where: { tenantId, itemId }, _sum: { qtyOnHand: true } }))._sum.qtyOnHand)
  const move = (balanceId: string, toWarehouseId: string, qty: number, requestId = rid(), reason = "테스트 이동") => st.transferInventoryStock({ balanceId, toWarehouseId, qty, reason, requestId })

  const a1 = await bal(whA.id, lotItem.id, lot1.id, 100)
  await t("T1 부분 이동 40: 출발 60 / 도착 신규 40, LOT 보존, 전체 합계 100 보존, TRANSFER 거래·감사로그", async () => {
    const r = await move(a1.id, whB.id, 40)
    assert.equal(r.success, true, r.error)
    assert.equal(N((await read(whA.id, lotItem.id, lot1.id))!.qtyOnHand), 60)
    const dest = await read(whB.id, lotItem.id, lot1.id)
    assert.equal(N(dest!.qtyOnHand), 40)
    assert.equal(N(dest!.qtyAvailable), 40)
    assert.equal(await total(lotItem.id), 100)
    const tx = await prisma.inventoryTransaction.findFirstOrThrow({ where: { tenantId, txNo: r.txNo } })
    assert.equal(tx.txType, "TRANSFER")
    assert.equal(tx.lotId, lot1.id)
    assert.equal(tx.fromLocationId, whA.id)
    assert.equal(tx.toLocationId, whB.id)
    assert.ok(/사유:테스트 이동/.test(tx.note ?? ""))
    assert.ok((await prisma.auditLog.count({ where: { tenantId, menuName: "재고이동", entityId: a1.id } })) >= 1)
  })
  await t("T2 전량 이동: 출발 잔고 0, 도착에 합산, 합계 보존", async () => {
    const r = await move(a1.id, whB.id, 60)
    assert.equal(r.success, true, r.error)
    assert.equal(N((await read(whA.id, lotItem.id, lot1.id))!.qtyOnHand), 0)
    assert.equal(N((await read(whB.id, lotItem.id, lot1.id))!.qtyOnHand), 100)
    assert.equal(await total(lotItem.id), 100)
  })
  const b1 = (await read(whB.id, lotItem.id, lot1.id))!
  await t("T3 차단 규칙: 재고 부족·같은 창고·0 이하·사유 없음·요청ID 없음·다른 사업장·없는 창고", async () => {
    const cases: Array<[string, Awaited<ReturnType<typeof move>>]> = [
      ["부족", await move(b1.id, whC.id, 101)],
      ["같은 창고", await move(b1.id, whB.id, 1)],
      ["0", await move(b1.id, whC.id, 0)],
      ["사유", await st.transferInventoryStock({ balanceId: b1.id, toWarehouseId: whC.id, qty: 1, reason: " ", requestId: rid() })],
      ["요청ID", await st.transferInventoryStock({ balanceId: b1.id, toWarehouseId: whC.id, qty: 1, reason: "x", requestId: "" })],
      ["사업장", await move(b1.id, whOther.id, 1)],
      ["없는 창고", await move(b1.id, "no-such-wh", 1)],
    ]
    for (const [label, r] of cases) assert.equal(r.success, false, `${label} 차단 실패`)
    assert.equal(N((await read(whB.id, lotItem.id, lot1.id))!.qtyOnHand), 100, "차단 시 잔고 변경 없음(롤백)")
    assert.equal(await prisma.inventoryBalance.count({ where: { tenantId, warehouseId: { in: [whC.id, whOther.id] } } }), 0)
  })
  await t("T4 보류수량은 이동 불가: 보유 50(보류 20) 에서 31 이동 차단, 30 허용", async () => {
    const held = await bal(whA.id, plain.id, null, 50, 20)
    assert.equal((await move(held.id, whB.id, 31)).success, false)
    assert.equal((await move(held.id, whB.id, 30)).success, true)
    const after = (await read(whA.id, plain.id, null))!
    assert.equal(N(after.qtyOnHand), 20)
    assert.equal(N(after.qtyHold), 20)
  })
  await t("T5 출하 예정(PLANNED) 예약분은 이동 불가", async () => {
    const customer = await prisma.businessPartner.create({ data: { tenantId, code: "C1", name: "고객", partnerType: "CUSTOMER" } })
    await bal(whC.id, plain.id, null, 40)
    const order = await so.createSalesOrder(tenantId, siteId, { customerId: customer.id, orderDate: new Date(), deliveryDate: new Date(Date.now() + 86400000), status: "CONFIRMED", items: [{ itemId: plain.id, qty: 35 }] })
    const orderRow = await prisma.salesOrder.findUniqueOrThrow({ where: { id: order.id }, include: { items: true } })
    await sh.createShipment(tenantId, { salesOrderId: order.id, plannedDate: new Date(), warehouseId: whC.id, items: [{ salesOrderItemId: orderRow.items[0].id, itemId: plain.id, qty: 35 }] })
    const c = (await read(whC.id, plain.id, null))!
    assert.equal((await move(c.id, whB.id, 6)).success, false, "예약 35 를 뺀 가능 수량 5 보다 큰 이동은 차단")
    assert.equal((await move(c.id, whB.id, 5)).success, true)
  })
  await t("T6 중복 요청 방지: 같은 요청 ID 6건 동시 → 1회만 이동, 나머지는 duplicate", async () => {
    const src = await bal(whA.id, lotItem.id, (await prisma.lot.create({ data: { tenantId, itemId: lotItem.id, lotNo: "LOT-DUP" } })).id, 100)
    const requestId = rid()
    const results = await Promise.all(Array.from({ length: 6 }, () => move(src.id, whC.id, 10, requestId)))
    assert.ok(results.every((r) => r.success), JSON.stringify(results.map((r) => r.error)))
    assert.equal(results.filter((r) => !r.duplicate).length, 1)
    assert.equal(N((await prisma.inventoryBalance.findUniqueOrThrow({ where: { id: src.id } })).qtyOnHand), 90)
    assert.equal(await prisma.inventoryTransaction.count({ where: { tenantId, refType: "STOCK_TRANSFER", refId: requestId } }), 1)
  })
  await t("T7 동시 이동: 100 에서 60 + 60 동시 → 1건만 성공, 음수 없음", async () => {
    const lot = await prisma.lot.create({ data: { tenantId, itemId: lotItem.id, lotNo: "LOT-CC" } })
    const src = await bal(whA.id, lotItem.id, lot.id, 100)
    const results = await Promise.all([move(src.id, whB.id, 60), move(src.id, whC.id, 60)])
    assert.equal(results.filter((r) => r.success).length, 1)
    assert.ok(N((await prisma.inventoryBalance.findUniqueOrThrow({ where: { id: src.id } })).qtyOnHand) >= 0)
    assert.equal(await total(lotItem.id) - (await total(lotItem.id)), 0)
    const sum = N((await prisma.inventoryBalance.aggregate({ where: { tenantId, lotId: lot.id }, _sum: { qtyOnHand: true } }))._sum.qtyOnHand)
    assert.equal(sum, 100)
  })
  await t("T8 양방향 동시 이동(A→B, B→A) 교착 없이 완료, 합계 보존", async () => {
    const lot = await prisma.lot.create({ data: { tenantId, itemId: lotItem.id, lotNo: "LOT-DD" } })
    const x = await bal(whA.id, lotItem.id, lot.id, 50)
    const y = await bal(whB.id, lotItem.id, lot.id, 50)
    const runs = await Promise.all(Array.from({ length: 6 }, (_, i) => (i % 2 === 0 ? move(x.id, whB.id, 5) : move(y.id, whA.id, 5))))
    assert.ok(runs.every((r) => r.success), JSON.stringify(runs.map((r) => r.error)))
    const sum = N((await prisma.inventoryBalance.aggregate({ where: { tenantId, lotId: lot.id }, _sum: { qtyOnHand: true } }))._sum.qtyOnHand)
    assert.equal(sum, 100)
  })
  await t("T9 이동과 출하 동시 요청: 같은 재고를 출하 확정 + 이동 → 합계 보존·음수 없음", async () => {
    const item = await prisma.item.create({ data: { tenantId, code: "FG-C", name: "동시성 완제품", itemType: "FINISHED", uom: "EA", isLotTracked: false } })
    const src = await bal(whA.id, item.id, null, 30)
    const customer = await prisma.businessPartner.findFirstOrThrow({ where: { tenantId, code: "C1" } })
    const order = await so.createSalesOrder(tenantId, siteId, { customerId: customer.id, orderDate: new Date(), deliveryDate: new Date(Date.now() + 86400000), status: "CONFIRMED", items: [{ itemId: item.id, qty: 30 }] })
    const row = await prisma.salesOrder.findUniqueOrThrow({ where: { id: order.id }, include: { items: true } })
    await sh.createShipment(tenantId, { salesOrderId: order.id, plannedDate: new Date(), warehouseId: whA.id, items: [{ salesOrderItemId: row.items[0].id, itemId: item.id, qty: 30 }] })
    const shipment = await prisma.shipmentOrder.findFirstOrThrow({ where: { salesOrderId: order.id } })
    const [moveResult, shipResult] = await Promise.allSettled([move(src.id, whB.id, 10), sh.confirmShipment(shipment.id)])
    // 출하 예약 30 이 전량이므로 이동은 차단되고 출하는 확정되어야 한다
    assert.equal(moveResult.status === "fulfilled" && moveResult.value.success, false)
    assert.equal(shipResult.status, "fulfilled")
    assert.equal(N((await read(whA.id, item.id, null))!.qtyOnHand), 0)
    assert.equal(await prisma.inventoryBalance.count({ where: { tenantId, itemId: item.id, warehouseId: whB.id } }), 0)
  })
  const revLot = await prisma.lot.create({ data: { tenantId, itemId: lotItem.id, lotNo: "LOT-REV" } })
  const revSrc = await bal(whA.id, lotItem.id, revLot.id, 80)
  let revTx = ""
  await t("T10 이동 취소(역거래): 기존 거래는 남기고 반대 방향 TRANSFER 추가, 잔고 원복, 이력에 '취소됨'", async () => {
    const m = await move(revSrc.id, whB.id, 30)
    const orig = await prisma.inventoryTransaction.findFirstOrThrow({ where: { tenantId, txNo: m.txNo } })
    revTx = orig.id
    const r = await st.reverseInventoryTransfer({ transactionId: orig.id, reason: "잘못된 창고" })
    assert.equal(r.success, true, r.error)
    assert.equal(N((await read(whA.id, lotItem.id, revLot.id))!.qtyOnHand), 80)
    assert.equal(N((await read(whB.id, lotItem.id, revLot.id))!.qtyOnHand), 0)
    assert.equal(await prisma.inventoryTransaction.count({ where: { id: orig.id } }), 1)
    const rev = await prisma.inventoryTransaction.findFirstOrThrow({ where: { tenantId, txNo: r.txNo } })
    assert.equal(rev.fromLocationId, whB.id)
    assert.equal(rev.toLocationId, whA.id)
    const history = await st.getStockTransferHistory({ limit: 500 })
    assert.equal(history.find((h) => h.id === orig.id)!.reversed, true)
    assert.ok(history.some((h) => h.kind === "REVERSAL" && h.txNo === r.txNo))
  })
  await t("T11 같은 이동을 다시/동시에 취소: 1번만 처리(역거래 1건)", async () => {
    const results = await Promise.all([1, 2, 3].map(() => st.reverseInventoryTransfer({ transactionId: revTx, reason: "재취소" })))
    assert.equal(await prisma.inventoryTransaction.count({ where: { tenantId, refType: "STOCK_TRANSFER_REVERSAL", refId: revTx } }), 1)
    assert.equal(N((await read(whA.id, lotItem.id, revLot.id))!.qtyOnHand), 80)
    assert.ok(results.every((r) => r.success === true || /이미 취소|소비|취소할 수 없습니다/.test(r.error ?? "")))
  })
  await t("T12 이동 후 일부가 소비·재이동되었으면 취소 제한(되돌릴 수 있는 수량 안내), 잔고 불변", async () => {
    const lot = await prisma.lot.create({ data: { tenantId, itemId: lotItem.id, lotNo: "LOT-CONSUMED" } })
    const src = await bal(whA.id, lotItem.id, lot.id, 50)
    const m = await move(src.id, whB.id, 50)
    const orig = await prisma.inventoryTransaction.findFirstOrThrow({ where: { tenantId, txNo: m.txNo } })
    const dest = (await read(whB.id, lotItem.id, lot.id))!
    await move(dest.id, whC.id, 20) // 도착 재고 일부를 다시 이동(소비와 동일하게 도착 재고 감소)
    const r = await st.reverseInventoryTransfer({ transactionId: orig.id, reason: "취소 시도" })
    assert.equal(r.success, false)
    assert.match(r.error ?? "", /되돌릴 수 있는 수량|취소할 수 없습니다/)
    assert.equal(N((await read(whB.id, lotItem.id, lot.id))!.qtyOnHand), 30)
    assert.equal(await prisma.inventoryTransaction.count({ where: { tenantId, refType: "STOCK_TRANSFER_REVERSAL", refId: orig.id } }), 0)
  })
  await t("T13 권한: OPERATOR·VIEWER 는 이동·취소 불가, MANAGER 이상만 가능", async () => {
    const lot = await prisma.lot.create({ data: { tenantId, itemId: lotItem.id, lotNo: "LOT-PERM" } })
    const src = await bal(whA.id, lotItem.id, lot.id, 10)
    for (const key of ["OPERATOR", "VIEWER"] as const) {
      loginAs(H.users[key])
      const r = await outcome(() => move(src.id, whB.id, 1))
      assert.ok(isDenied(r) || (r.ok && r.value.success === false), `${key} 가 이동할 수 있음`)
      const rr = await outcome(() => st.reverseInventoryTransfer({ transactionId: revTx, reason: "x" }))
      assert.ok(isDenied(rr) || (rr.ok && rr.value.success === false), `${key} 가 취소할 수 있음`)
    }
    loginAs(H.users.ADMIN)
    assert.equal((await move(src.id, whB.id, 1)).success, true)
    loginAs(H.users.MANAGER)
    assert.equal(N((await read(whA.id, lotItem.id, lot.id))!.qtyOnHand), 9)
  })

  console.log(`\n${pass} passed`)
  await cleanupHarness(H)
}
main().catch((e) => { console.error(e); process.exitCode = 1 }).finally(() => prisma.$disconnect())
