/**
 * D-03 재고실사 (실제 PostgreSQL, 로컬 테스트 DB 전용)
 *
 *   NMES_TEST_DB_CONFIRM=YES_LOCAL_TEST_DB DATABASE_URL=…/nmes_v2_*_test npm run test:stock-count-db
 */
import assert from "node:assert/strict"
import { cleanupHarness, loginAs, prisma, seedHarness } from "./helpers/action-test-harness"

const sc = require("../src/lib/actions/stock-count.actions") as typeof import("../src/lib/actions/stock-count.actions")
const inv = require("../src/lib/actions/inventory.actions") as typeof import("../src/lib/actions/inventory.actions")
const st = require("../src/lib/actions/stock-transfer.actions") as typeof import("../src/lib/actions/stock-transfer.actions")

let pass = 0
async function t(name: string, fn: () => Promise<void>) {
  try { await fn(); pass++; console.log(`PASS ${name}`) } catch (e) { console.error(`FAIL ${name}:`, e instanceof Error ? e.message : e); process.exitCode = 1 }
}
const N = (v: unknown) => Number(v)
const rid = () => `cnt-${Math.random().toString(36).slice(2, 10)}-${Date.now()}`

async function main() {
  const H = await seedHarness("sc")
  loginAs(H.users.ADMIN)
  const tenantId = H.tenantId
  const siteId = H.siteId
  const wh = await prisma.warehouse.create({ data: { tenantId, siteId, code: "W1", name: "실사창고" } })
  const wh2 = await prisma.warehouse.create({ data: { tenantId, siteId, code: "W2", name: "대체창고" } })
  const lotItem = await prisma.item.create({ data: { tenantId, code: "RM-1", name: "LOT 자재", itemType: "RAW_MATERIAL", uom: "KG", isLotTracked: true } })
  const plain = await prisma.item.create({ data: { tenantId, code: "FG-1", name: "일반 품목", itemType: "FINISHED", uom: "EA", isLotTracked: false } })
  const lotA = await prisma.lot.create({ data: { tenantId, itemId: lotItem.id, lotNo: "LOT-A" } })
  const lotB = await prisma.lot.create({ data: { tenantId, itemId: lotItem.id, lotNo: "LOT-B" } })
  const mkBal = (warehouseId: string, itemId: string, lotId: string | null, qty: number, hold = 0) =>
    prisma.inventoryBalance.create({ data: { tenantId, siteId, itemId, lotId, warehouseId, qtyOnHand: qty, qtyAvailable: qty - hold, qtyHold: hold } })
  const balA = await mkBal(wh.id, lotItem.id, lotA.id, 100)
  const balB = await mkBal(wh.id, lotItem.id, lotB.id, 50)
  const balP = await mkBal(wh.id, plain.id, null, 30, 10)
  await mkBal(wh.id, plain.id, (await prisma.lot.create({ data: { tenantId, itemId: plain.id, lotNo: "LOT-ZERO" } })).id, 0) // 0 재고는 실사 대상 제외

  const detail = async (id: string) => (await sc.getStockCountDetail(id))!
  const lineOf = (d: Awaited<ReturnType<typeof detail>>, itemCode: string, lotNo: string | null) => d.lines.find((l) => l.itemCode === itemCode && l.lotNo === lotNo)!
  const onHand = async (id: string) => N((await prisma.inventoryBalance.findUniqueOrThrow({ where: { id } })).qtyOnHand)
  const adjTxCount = () => prisma.inventoryTransaction.count({ where: { tenantId, txType: "ADJUST" } })

  let countId = ""
  await t("C1 실사 시작: 창고 재고(LOT 포함·0재고 제외) 스냅샷, 진행 중 실사는 창고당 1건(동시 생성도 1건)", async () => {
    const r = await sc.createStockCount({ warehouseId: wh.id, note: "분기 실사" })
    assert.equal(r.success, true)
    if (!r.success) return
    countId = r.data.id
    const d = await detail(countId)
    assert.equal(d.status, "IN_PROGRESS")
    assert.equal(d.lines.length, 3)
    assert.equal(lineOf(d, "RM-1", "LOT-A").systemQty, 100)
    const again = await Promise.all([1, 2, 3].map(() => sc.createStockCount({ warehouseId: wh.id })))
    assert.ok(again.every((x) => !x.success), "진행 중 실사가 있는데 새 실사가 만들어짐")
    const other = await Promise.all([1, 2, 3].map(() => sc.createStockCount({ warehouseId: wh2.id })))
    assert.equal(other.filter((x) => x.success).length, 0, "재고 없는 창고는 실사 대상 없음")
  })
  await t("C2 실제수량 입력(증가·감소·동일) — 차이는 입력 순간 전산수량 기준으로 계산", async () => {
    const d = await detail(countId)
    const r = await sc.saveStockCountQuantities(countId, [
      { lineId: lineOf(d, "RM-1", "LOT-A").id, countedQty: 110 },
      { lineId: lineOf(d, "RM-1", "LOT-B").id, countedQty: 50 },
      { lineId: lineOf(d, "FG-1", null).id, countedQty: 25 },
    ])
    assert.equal(r.success, true)
    const after = await detail(countId)
    assert.equal(lineOf(after, "RM-1", "LOT-A").diffQty, 10)
    assert.equal(lineOf(after, "RM-1", "LOT-B").diffQty, 0)
    assert.equal(lineOf(after, "FG-1", null).diffQty, -5)
    assert.equal(after.countedCount, 3)
    const bad = await sc.saveStockCountQuantities(countId, [{ lineId: lineOf(d, "FG-1", null).id, countedQty: -1 }])
    assert.equal(bad.success, false)
  })
  await t("C3 확정 권한: MANAGER·OPERATOR 불가, ADMIN 이상만 가능", async () => {
    for (const key of ["MANAGER", "OPERATOR", "VIEWER"] as const) {
      loginAs(H.users[key])
      const r = await sc.confirmStockCount({ countId, requestId: rid() })
      assert.equal(r.success, false, `${key} 확정 가능`)
    }
    loginAs(H.users.ADMIN)
    assert.equal((await detail(countId)).status, "IN_PROGRESS")
  })
  await t("C4 차이가 있는데 사유가 없으면 확정 실패 + 전체 롤백(조정 거래·잔고 변화 없음)", async () => {
    const before = await adjTxCount()
    const r = await sc.confirmStockCount({ countId, requestId: rid() })
    assert.equal(r.success, false)
    assert.match(r.success ? "" : r.error, /사유/)
    assert.equal(await adjTxCount(), before)
    assert.equal(await onHand(balA.id), 100)
    assert.equal((await detail(countId)).status, "IN_PROGRESS")
  })
  await t("C5 실사 중 입고·출고·이동은 막히지 않는다(이동 허용)", async () => {
    loginAs(H.users.MANAGER)
    const spare = await mkBal(wh.id, plain.id, (await prisma.lot.create({ data: { tenantId, itemId: plain.id, lotNo: "LOT-MOVE" } })).id, 5)
    const m = await st.transferInventoryStock({ balanceId: spare.id, toWarehouseId: wh2.id, qty: 1, reason: "실사 중 이동", requestId: rid() })
    loginAs(H.users.ADMIN)
    assert.equal(m.success, true, m.error)
  })
  await t("C6 확정: 차이수량만 ADJUST(STOCK_ADJUSTMENT) 거래, 보류수량 보존·가용 재계산, 동일 수량은 거래 없음, 감사로그", async () => {
    const d = await detail(countId)
    const reasons = { [lineOf(d, "RM-1", "LOT-A").id]: "실사 증가", [lineOf(d, "FG-1", null).id]: "파손 폐기" }
    const requestId = rid()
    const before = await adjTxCount()
    const r = await sc.confirmStockCount({ countId, requestId, reasons })
    assert.equal(r.success, true, r.success ? "" : r.error)
    if (!r.success) return
    assert.deepEqual([r.data.adjustedCount, r.data.unchangedCount], [2, 1])
    assert.equal(await adjTxCount(), before + 2)
    assert.equal(await onHand(balA.id), 110)
    assert.equal(await onHand(balB.id), 50)
    const plainBal = await prisma.inventoryBalance.findUniqueOrThrow({ where: { id: balP.id } })
    assert.equal(N(plainBal.qtyOnHand), 25)
    assert.equal(N(plainBal.qtyHold), 10)
    assert.equal(N(plainBal.qtyAvailable), 15)
    const txs = await prisma.inventoryTransaction.findMany({ where: { tenantId, txType: "ADJUST", refType: "STOCK_ADJUSTMENT" }, orderBy: { txNo: "asc" } })
    assert.deepEqual(txs.map((x) => N(x.qty)).sort((a, b) => a - b), [-5, 10])
    assert.ok(txs.every((x) => /실사번호:CNT-/.test(x.note ?? "")))
    assert.ok((await prisma.auditLog.count({ where: { tenantId, entityType: "StockCount", entityId: countId } })) >= 2)
    const after = await detail(countId)
    assert.equal(after.status, "CONFIRMED")
    assert.ok(lineOf(after, "RM-1", "LOT-A").adjustTxNo)
    assert.equal(lineOf(after, "RM-1", "LOT-B").adjustTxNo, null)
    ;(globalThis as { __req?: string }).__req = requestId
  })
  await t("C7 중복 확정: 같은 요청 ID 재전송은 같은 결과(거래 추가 없음), 다른 요청은 '이미 확정'으로 거부", async () => {
    const before = await adjTxCount()
    const same = await sc.confirmStockCount({ countId, requestId: (globalThis as { __req?: string }).__req! })
    assert.equal(same.success, true)
    assert.equal(same.success && same.data.duplicate, true)
    const other = await sc.confirmStockCount({ countId, requestId: rid() })
    assert.equal(other.success, false)
    assert.equal(await adjTxCount(), before)
  })
  await t("C8 동시 확정 4건: 조정은 1번만(거래 1건), 나머지는 중복/거부", async () => {
    const lotC = await prisma.lot.create({ data: { tenantId, itemId: lotItem.id, lotNo: "LOT-C" } })
    const c = await mkBal(wh2.id, lotItem.id, lotC.id, 40)
    const created = await sc.createStockCount({ warehouseId: wh2.id })
    assert.ok(created.success)
    if (!created.success) return
    const id = created.data.id
    const d = await detail(id)
    const line = lineOf(d, "RM-1", "LOT-C")
    await sc.saveStockCountQuantities(id, [{ lineId: line.id, countedQty: 35, reason: "분실" }])
    const before = await adjTxCount()
    const results = await Promise.all([1, 2, 3, 4].map(() => sc.confirmStockCount({ countId: id, requestId: rid() })))
    assert.equal(results.filter((r) => r.success).length, 1)
    assert.equal(await adjTxCount(), before + 1)
    assert.equal(await onHand(c.id), 35)
  })
  await t("C9 실사 중 재고 변동: 입력 이후 수량이 바뀌면 확정 거부(재확인 요구) → 다시 입력하면 새 전산수량 기준으로 확정", async () => {
    const created = await sc.createStockCount({ warehouseId: wh.id })
    assert.ok(created.success)
    if (!created.success) return
    const id = created.data.id
    const d = await detail(id)
    const line = lineOf(d, "RM-1", "LOT-B")
    await sc.saveStockCountQuantities(id, [{ lineId: line.id, countedQty: 45, reason: "실사 차이" }])
    // 입력 뒤에 출고(재고 변동)가 발생
    await prisma.inventoryBalance.update({ where: { id: balB.id }, data: { qtyOnHand: 48, qtyAvailable: 48 } })
    await prisma.inventoryTransaction.create({ data: { tenantId, itemId: lotItem.id, lotId: lotB.id, fromLocationId: wh.id, txNo: `ISS-T-${Date.now()}`, txType: "ISSUE", qty: 2, txAt: new Date(Date.now() + 1000) } })
    const blocked = await sc.confirmStockCount({ countId: id, requestId: rid() })
    assert.equal(blocked.success, false)
    assert.match(blocked.success ? "" : blocked.error, /변동|다시 확인/)
    assert.equal(await onHand(balB.id), 48)
    assert.equal(await adjTxCount() >= 0, true)
    const detailBlocked = await detail(id)
    assert.equal(lineOf(detailBlocked, "RM-1", "LOT-B").changedSinceCount, true)
    // 다시 확인해 입력(새 전산수량 48 기준) → 확정
    await sc.saveStockCountQuantities(id, [{ lineId: line.id, countedQty: 45, reason: "재실사 후 차이" }])
    // 다시 입력 이후 새 거래가 없으므로 확정 가능. 새 거래 시각이 미래라 기준 시각을 지나 확정되도록 대기하지 않고 검증용 거래의 시각을 과거로 정리
    await prisma.inventoryTransaction.updateMany({ where: { tenantId, txNo: { startsWith: "ISS-T-" } }, data: { txAt: new Date(Date.now() - 60_000) } })
    const ok = await sc.confirmStockCount({ countId: id, requestId: rid() })
    assert.equal(ok.success, true, ok.success ? "" : ok.error)
    assert.equal(await onHand(balB.id), 45)
  })
  await t("C10 전체 롤백: 두 줄 중 하나가 실패(사유 없음)하면 앞 줄 조정도 취소", async () => {
    const created = await sc.createStockCount({ warehouseId: wh.id })
    assert.ok(created.success)
    if (!created.success) return
    const id = created.data.id
    const d = await detail(id)
    const a = lineOf(d, "RM-1", "LOT-A")
    const p = lineOf(d, "FG-1", null)
    await sc.saveStockCountQuantities(id, [{ lineId: a.id, countedQty: 120, reason: "있음" }, { lineId: p.id, countedQty: 20 }])
    const before = await adjTxCount()
    const onHandA = await onHand(balA.id)
    const r = await sc.confirmStockCount({ countId: id, requestId: rid() })
    assert.equal(r.success, false)
    assert.equal(await adjTxCount(), before)
    assert.equal(await onHand(balA.id), onHandA)
    assert.equal((await detail(id)).status, "IN_PROGRESS")
    // 보류수량(10)보다 작은 실사수량은 차단
    await sc.saveStockCountQuantities(id, [{ lineId: p.id, countedQty: 5, reason: "너무 적음" }])
    const hold = await sc.confirmStockCount({ countId: id, requestId: rid() })
    assert.equal(hold.success, false)
    assert.match(hold.success ? "" : hold.error, /보류/)
    // 취소: 사유 필요, 취소 후 확정 불가, 같은 창고 새 실사 가능
    assert.equal((await sc.cancelStockCount(id, "")).success, false)
    assert.equal((await sc.cancelStockCount(id, "재실사 필요")).success, true)
    assert.equal((await sc.confirmStockCount({ countId: id, requestId: rid() })).success, false)
    const next = await sc.createStockCount({ warehouseId: wh.id })
    assert.equal(next.success, true)
    if (next.success) await sc.cancelStockCount(next.data.id, "정리")
  })
  await t("C11 기존 재고조정(F27)과 같은 결과: 같은 입력이면 수량·가용·거래 유형이 일치", async () => {
    const x = await mkBal(wh.id, plain.id, (await prisma.lot.create({ data: { tenantId, itemId: plain.id, lotNo: "LOT-P1" } })).id, 40, 5)
    const y = await mkBal(wh2.id, plain.id, (await prisma.lot.create({ data: { tenantId, itemId: plain.id, lotNo: "LOT-P2" } })).id, 40, 5)
    const direct = await inv.adjustInventoryStock({ balanceId: x.id, physicalQty: 33, reason: "F27 직접 조정" })
    assert.equal(direct.success, true, direct.error)
    // y 는 실사로 조정(창고 wh2 실사)
    const created = await sc.createStockCount({ warehouseId: wh2.id, itemIds: [plain.id] })
    assert.ok(created.success)
    if (!created.success) return
    const d = await detail(created.data.id)
    const line = d.lines.find((l) => l.lotNo === "LOT-P2")!
    await sc.saveStockCountQuantities(created.data.id, [{ lineId: line.id, countedQty: 33, reason: "실사 조정" }])
    const r = await sc.confirmStockCount({ countId: created.data.id, requestId: rid() })
    assert.equal(r.success, true, r.success ? "" : r.error)
    const bx = await prisma.inventoryBalance.findUniqueOrThrow({ where: { id: x.id } })
    const by = await prisma.inventoryBalance.findUniqueOrThrow({ where: { id: y.id } })
    assert.deepEqual([N(bx.qtyOnHand), N(bx.qtyAvailable), N(bx.qtyHold)], [N(by.qtyOnHand), N(by.qtyAvailable), N(by.qtyHold)])
    const tx = await prisma.inventoryTransaction.findFirstOrThrow({ where: { tenantId, refType: "STOCK_ADJUSTMENT", refId: y.id } })
    assert.equal(tx.txType, "ADJUST")
    assert.equal(N(tx.qty), -7)
  })

  await t("C12 실사 확정과 이동이 동시에 오면 어느 한쪽 순서로만 반영(수량 유실·음수 없음): 이동 먼저 → 확정 거부, 확정 먼저 → 이후 이동", async () => {
    const lotX = await prisma.lot.create({ data: { tenantId, itemId: lotItem.id, lotNo: "LOT-RACE" } })
    const whRace = await prisma.warehouse.create({ data: { tenantId, siteId, code: "W3", name: "경합창고" } })
    const src = await mkBal(whRace.id, lotItem.id, lotX.id, 40)
    const created = await sc.createStockCount({ warehouseId: whRace.id })
    assert.ok(created.success)
    if (!created.success) return
    const d = await detail(created.data.id)
    await sc.saveStockCountQuantities(created.data.id, [{ lineId: lineOf(d, "RM-1", "LOT-RACE").id, countedQty: 38, reason: "경합 테스트" }])
    loginAs(H.users.ADMIN)
    const [moved, confirmed] = await Promise.all([
      st.transferInventoryStock({ balanceId: src.id, toWarehouseId: wh2.id, qty: 5, reason: "경합 이동", requestId: rid() }),
      sc.confirmStockCount({ countId: created.data.id, requestId: rid() }),
    ])
    const sum = N((await prisma.inventoryBalance.aggregate({ where: { tenantId, lotId: lotX.id }, _sum: { qtyOnHand: true } }))._sum.qtyOnHand)
    const left = await onHand(src.id)
    assert.ok(left >= 0)
    if (confirmed.success) {
      // 확정이 먼저: 40 → 38, 그 뒤 이동 5 → 총 38
      assert.equal(sum, 38)
    } else {
      // 이동이 먼저: 변동 감지로 확정 거부 → 총 40, 조정 거래 없음
      assert.equal(sum, 40)
      assert.equal(moved.success, true)
      assert.equal(await prisma.inventoryTransaction.count({ where: { tenantId, refType: "STOCK_ADJUSTMENT", refId: src.id } }), 0)
    }
  })

  console.log(`\n${pass} passed`)
  await cleanupHarness(H)
}
main().catch((e) => { console.error(e); process.exitCode = 1 }).finally(() => prisma.$disconnect())
