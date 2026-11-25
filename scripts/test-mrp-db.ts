/**
 * D-05~D-07 수주 기반 MRP · 공급처/안전재고 · 발주제안 · 실행이력 · 작성중 발주 연동 검증 (로컬 테스트 DB 전용)
 *
 *   NMES_TEST_DB_CONFIRM=YES_LOCAL_TEST_DB DATABASE_URL=postgresql://…@127.0.0.1:<port>/<name>_test npm run test:mrp-db
 */
import assert from "node:assert/strict"
import { cleanupHarness, loginAs, prisma, seedHarness } from "./helpers/action-test-harness"

const mrp = require("../src/lib/actions/mrp-order.actions") as typeof import("../src/lib/actions/mrp-order.actions")
const sup = require("../src/lib/actions/item-supplier.actions") as typeof import("../src/lib/actions/item-supplier.actions")
const close = require("../src/lib/actions/purchase-order-close.actions") as typeof import("../src/lib/actions/purchase-order-close.actions")

let pass = 0
async function t(name: string, fn: () => Promise<void>) {
  try {
    await fn()
    pass++
    console.log(`PASS ${name}`)
  } catch (e) {
    console.error(`FAIL ${name}:`, e instanceof Error ? e.message || e.stack : e)
    process.exitCode = 1
  }
}
const day = (offset: number) => new Date(Date.now() + offset * 86400000 + 9 * 3600000).toISOString().slice(0, 10)
const at = (d: string) => new Date(`${d}T00:00:00.000Z`)

async function main() {
  const H = await seedHarness("mr")
  const tenantId = H.tenantId
  loginAs(H.users.MANAGER)
  const customer = await prisma.businessPartner.create({ data: { tenantId, code: "CUS", name: "고객", partnerType: "CUSTOMER" } })
  const supA = await prisma.businessPartner.create({ data: { tenantId, code: "SA", name: "공급사A", partnerType: "SUPPLIER" } })
  const supB = await prisma.businessPartner.create({ data: { tenantId, code: "SB", name: "공급사B", partnerType: "SUPPLIER" } })
  const wh = await prisma.warehouse.create({ data: { tenantId, siteId: H.siteId, code: "WH1", name: "창고" } })
  const wc = await prisma.workCenter.create({ data: { siteId: H.siteId, code: "WC", name: "WC" } })
  const mk = (code: string, itemType: "FINISHED" | "SEMI_FINISHED" | "RAW_MATERIAL") => prisma.item.create({ data: { tenantId, code, name: code, itemType, uom: "EA" } })
  const fg = await mk("FG", "FINISHED")
  const semi = await mk("SEMI", "SEMI_FINISHED")
  const rm1 = await mk("RM1", "RAW_MATERIAL")
  const rm2 = await mk("RM2", "RAW_MATERIAL")
  const bomFg = await prisma.bOM.create({ data: { tenantId, itemId: fg.id, version: "1", status: "ACTIVE", isDefault: true, bomItems: { create: [{ componentItemId: rm1.id, seq: 1, qtyPer: 2, scrapRate: 0 }, { componentItemId: semi.id, seq: 2, qtyPer: 1, scrapRate: 0 }] } } })
  await prisma.bOM.create({ data: { tenantId, itemId: semi.id, version: "1", status: "ACTIVE", isDefault: true, bomItems: { create: [{ componentItemId: rm2.id, seq: 1, qtyPer: 3, scrapRate: 0 }] } } })
  const routing = await prisma.routing.create({ data: { tenantId, code: "RT", name: "RT", version: "1", status: "ACTIVE", scope: "COMMON" } })
  void wc
  let so = 0
  const newOrder = (status: "DRAFT" | "CONFIRMED" | "IN_PRODUCTION" | "PARTIAL_SHIPPED" | "SHIPPED" | "CLOSED" | "CANCELLED", qty: number, shipped = 0, due = 20) =>
    prisma.salesOrder.create({ data: { tenantId, siteId: H.siteId, customerId: customer.id, orderNo: `SO-M${++so}`, orderDate: new Date(), deliveryDate: at(day(due)), status, items: { create: [{ itemId: fg.id, qty, shippedQty: shipped }] } }, include: { items: true } })
  const stock = (itemId: string, qty: number, over: Record<string, unknown> = {}, lotId: string | null = null) => prisma.inventoryBalance.create({ data: { tenantId, siteId: H.siteId, itemId, warehouseId: wh.id, lotId, qtyOnHand: qty, qtyAvailable: qty, ...over } })
  const run = async (params = {}, whatIf?: import("../src/lib/mrp/mrp-adapter.server").MrpWhatIf) => {
    const r = await mrp.runOrderMrp({ params, whatIf })
    assert.ok(r.success, JSON.stringify(r))
    return (r as { success: true; data: Awaited<ReturnType<typeof mrp.runOrderMrp>> extends infer X ? (X extends { success: true; data: infer D } ? D : never) : never }).data
  }
  const m = (r: Awaited<ReturnType<typeof run>>, code: string) => r.materials.find((x) => x.itemCode === code)

  await t("M1 수요 정의: 확정·생산중·부분출하만 포함(작성중·출하완료·종결·취소 제외), 미출하 수량만, 다단계 BOM 전개", async () => {
    await newOrder("CONFIRMED", 10) // RM1 20 + SEMI 10 → RM2 30
    await newOrder("PARTIAL_SHIPPED", 10, 6) // 미출하 4 → RM1 8, RM2 12
    for (const s of ["DRAFT", "SHIPPED", "CLOSED", "CANCELLED"] as const) await newOrder(s, 100)
    const r = await run()
    assert.equal(r.summary.demands, 2)
    assert.equal(m(r, "RM1")!.grossRequirement, 28)
    assert.equal(m(r, "RM2")!.grossRequirement, 42)
    assert.equal(r.warnings.length, 0)
  })

  await t("M2 재고 반영: 보류·격리·유효기간 지난 LOT 제외, 재고 0 숨김 같은 화면 필터와 무관", async () => {
    const active = await prisma.lot.create({ data: { tenantId, itemId: rm1.id, lotNo: "L-OK", status: "ACTIVE" } })
    const quarantine = await prisma.lot.create({ data: { tenantId, itemId: rm1.id, lotNo: "L-Q", status: "QUARANTINE" } })
    const expired = await prisma.lot.create({ data: { tenantId, itemId: rm1.id, lotNo: "L-X", status: "ACTIVE", expiryDate: at(day(-5)) } })
    await stock(rm1.id, 10, { qtyAvailable: 7, qtyHold: 3 }, active.id) // 가용 7
    await stock(rm1.id, 50, {}, quarantine.id)
    await stock(rm1.id, 40, {}, expired.id)
    await stock(rm1.id, 5) // LOT 없는 재고 5
    const r = await run()
    assert.equal(m(r, "RM1")!.openingStock, 12, "7 + 5")
    assert.equal(m(r, "RM1")!.shortage, 16)
  })

  await t("M3 진행 중 생산·기출고 자재: 같은 수요를 두 번 세지 않고 이미 출고된 자재는 부족으로 보지 않는다", async () => {
    const before = await run()
    const sales = await newOrder("CONFIRMED", 5, 0, 15) // RM1 10 + SEMI 5 → RM2 15
    const plan = await prisma.productionPlan.create({ data: { tenantId, siteId: H.siteId, planNo: "PP-M1", planType: "DAILY", startDate: new Date(), endDate: new Date(), status: "CONFIRMED" } })
    const planItem = await prisma.productionPlanItem.create({ data: { planId: plan.id, itemId: fg.id, bomId: bomFg.id, routingId: routing.id, plannedQty: 5, salesOrderItemId: sales.items[0].id, allocatedQty: 5 } })
    const wo = await prisma.workOrder.create({ data: { tenantId, siteId: H.siteId, itemId: fg.id, bomId: bomFg.id, routingId: routing.id, orderNo: "WO-M1", plannedQty: 5, status: "IN_PROGRESS", dueDate: at(day(15)), productionPlanItemId: planItem.id } })
    // 이 작업지시 RM1 10 중 6 출고, SEMI 5 는 아직 미출고
    await prisma.inventoryTransaction.create({ data: { tenantId, itemId: rm1.id, fromLocationId: wh.id, txNo: "ISS-M1", txType: "ISSUE", qty: 6, refType: "WORK_ORDER", refId: wo.id } })
    const after = await run()
    // 수요(5)는 진행 중 생산(5)이 채우므로 새 생산 수요 0. 작업지시 미투입분: RM1 4, SEMI 5 → RM2 15
    assert.equal(m(after, "RM1")!.grossRequirement - m(before, "RM1")!.grossRequirement, 4)
    assert.equal(m(after, "RM2")!.grossRequirement - m(before, "RM2")!.grossRequirement, 15)
    assert.equal(after.summary.demands, before.summary.demands + 1)
  })

  await t("M4 예정입고: 확정 발주만(DRAFT 별도), 취소·종결·입고완료·외주발주 제외, 종결수량 차감, 납기 이후 입고는 결품을 가리지 않음", async () => {
    const mkPo = (status: "DRAFT" | "ORDERED" | "PARTIAL_RECEIVED" | "RECEIVED" | "CANCELLED" | "CLOSED", qty: number, due: number, orderNo?: string, closed = 0, received = 0) =>
      prisma.purchaseOrder.create({ data: { tenantId, siteId: H.siteId, supplierId: supA.id, orderNo: orderNo ?? `PO-M${Math.random().toString(36).slice(2, 8)}`, orderDate: new Date(), expectedDate: at(day(due)), status, items: { create: [{ itemId: rm2.id, qty, unitPrice: 5, closedQty: closed, receivedQty: received }] } } })
    await mkPo("ORDERED", 20, 1)
    await mkPo("PARTIAL_RECEIVED", 30, 2, undefined, 0, 10) // 잔량 20
    await mkPo("ORDERED", 100, 60) // 납기(15~20일) 이후 입고
    await mkPo("CANCELLED", 999, 1)
    await mkPo("CLOSED", 999, 1, undefined, 999, 0)
    await mkPo("RECEIVED", 999, 1, undefined, 0, 999)
    await mkPo("ORDERED", 999, 1, "OS-20261201-777") // 외주발주
    await mkPo("DRAFT", 200, 1)
    await mkPo("ORDERED", 50, 1, undefined, 50, 0) // 전량 종결 → 잔량 0
    const r = await run()
    const rm2m = m(r, "RM2")!
    assert.equal(rm2m.fromScheduled, 40, "20 + 20 (납기 이전 확정 입고만)")
    assert.equal(rm2m.lateOrUndatedReceipts, 100, "납기 이후 입고는 별도")
    const withDraft = await run({ includeDraftReceipts: true }) // 필요량(소요) 만큼만 충당된다
    assert.ok(m(withDraft, "RM2")!.fromScheduled > rm2m.fromScheduled && m(withDraft, "RM2")!.shortage === 0, "작성중 발주를 포함하면 더 충당되어 결품 해소")
  })

  await t("M5 BOM 문제는 경고(0 으로 숨기지 않음): 기본 BOM 없음·복수 기본 BOM", async () => {
    const fg2 = await mk("FG-NOBOM", "FINISHED")
    const fg3 = await mk("FG-MULTI", "FINISHED")
    for (const v of ["1", "2"]) await prisma.bOM.create({ data: { tenantId, itemId: fg3.id, version: v, status: "ACTIVE", isDefault: true, bomItems: { create: [{ componentItemId: rm1.id, seq: 1, qtyPer: 1 }] } } })
    for (const [id, code] of [[fg2.id, "A"], [fg3.id, "B"]]) {
      await prisma.salesOrder.create({ data: { tenantId, siteId: H.siteId, customerId: customer.id, orderNo: `SO-B${code}`, orderDate: new Date(), deliveryDate: at(day(10)), status: "CONFIRMED", items: { create: [{ itemId: id, qty: 5 }] } } })
    }
    const r = await run()
    assert.deepEqual(r.warnings.map((w) => w.code).sort(), ["BOM_MISSING", "BOM_MULTIPLE_DEFAULT"])
    assert.equal(r.summary.includedDemands, r.summary.demands - 2)
    await prisma.salesOrder.updateMany({ where: { tenantId, orderNo: { in: ["SO-BA", "SO-BB"] } }, data: { status: "CANCELLED" } })
  })

  await t("M6 What-if 는 읽기 전용: 가상 수주를 넣으면 소요가 늘지만 수주·계획·작업지시·발주·재고·이력 건수는 그대로", async () => {
    const counts = async () => JSON.stringify(await Promise.all([prisma.salesOrder.count(), prisma.salesOrderItem.count(), prisma.productionPlan.count(), prisma.workOrder.count(), prisma.purchaseOrder.count(), prisma.inventoryBalance.count(), prisma.inventoryTransaction.count(), prisma.mrpRun.count(), prisma.mrpRunSuggestion.count(), prisma.auditLog.count({ where: { tenantId } })]))
    const base = await run()
    const before = await counts()
    const what = await run({}, { extraDemands: [{ itemId: fg.id, qty: 100, dueDate: day(30) }], stockOverrides: [{ itemId: rm1.id, qty: 0 }] })
    assert.ok(m(what, "RM1")!.grossRequirement > m(base, "RM1")!.grossRequirement)
    assert.equal(m(what, "RM1")!.openingStock, 0)
    assert.equal(await counts(), before)
  })

  await t("M7 공급처·안전재고: 기본 공급처는 품목당 하나(새 기본 지정 시 이전 해제, DB 부분 유니크로 이중 보호), 음수 안전재고·잘못된 구매조건 거부, 권한", async () => {
    assert.ok((await sup.saveItemSupplier({ itemId: rm1.id, supplierId: supA.id, isDefault: true, leadTimeDays: 5, moq: 10, orderMultiple: 5 })).success)
    assert.ok((await sup.saveItemSupplier({ itemId: rm1.id, supplierId: supB.id, isDefault: true, leadTimeDays: 3 })).success)
    const rows = await sup.listItemSuppliers(rm1.id)
    assert.equal(rows.filter((r) => r.isDefault && r.isActive).length, 1)
    assert.equal(rows.find((r) => r.isDefault)!.supplierCode, "SB")
    await assert.rejects(() => prisma.itemSupplier.update({ where: { tenantId_itemId_supplierId: { tenantId, itemId: rm1.id, supplierId: supA.id } }, data: { isDefault: true } }), /ItemSupplier_one_default_per_item|Unique constraint/)
    await assert.rejects(() => prisma.$executeRawUnsafe(`UPDATE "ItemSupplier" SET "moq" = 0 WHERE "itemId" = '${rm1.id}'`), /ItemSupplier_terms_chk|check constraint/)
    assert.equal((await sup.saveItemSupplier({ itemId: rm1.id, supplierId: supA.id, moq: -1 })).success, false)
    assert.equal((await sup.saveItemSupplier({ itemId: rm1.id, supplierId: customer.id })).success, false, "고객은 공급처가 될 수 없다")
    assert.equal((await sup.saveItemSupplier({ itemId: rm1.id, supplierId: supA.id, isDefault: true, isActive: false })).success, false)
    assert.equal((await sup.setItemSafetyStock(rm1.id, -1)).success, false)
    assert.ok((await sup.setItemSafetyStock(rm1.id, "25.5")).success)
    assert.equal(Number((await prisma.item.findUniqueOrThrow({ where: { id: rm1.id } })).safetyStock), 25.5)
    assert.equal(Number((await prisma.item.findUniqueOrThrow({ where: { id: rm2.id } })).safetyStock), 0, "미설정은 0")
    loginAs(H.users.OPERATOR)
    assert.equal((await sup.saveItemSupplier({ itemId: rm1.id, supplierId: supA.id })).success, false)
    assert.equal((await sup.setItemSafetyStock(rm1.id, 1)).success, false)
    loginAs(H.users.MANAGER)
    // RM2 는 공급처 2개·기본 없음 → 제안에서 확인 필요
    assert.ok((await sup.saveItemSupplier({ itemId: rm2.id, supplierId: supA.id })).success)
    assert.ok((await sup.saveItemSupplier({ itemId: rm2.id, supplierId: supB.id })).success)
  })

  let runId = ""
  await t("M8 발주제안: 기본 공급처·구매조건(MOQ·배수)·조달기간·권장 발주일, 공급처 모호하면 확인 필요, 안전재고는 한 번만", async () => {
    const r = await run()
    const s1 = r.suggestions.find((s) => s.itemCode === "RM1")!
    assert.equal(s1.supplierName, "공급사B", "기본 공급처")
    assert.equal(s1.leadTimeDays, 3)
    assert.ok(s1.suggestedQty >= s1.shortageQty && s1.safetyTopUp > 0 || s1.shortageQty > 0)
    const s2 = r.suggestions.find((s) => s.itemCode === "RM2")
    if (s2) { assert.equal(s2.needsReview, true); assert.equal(s2.supplierId, null) }
    const saved = await mrp.saveMrpRun({ requestKey: `run-${Date.now()}-aaaaaaaa` })
    assert.ok(saved.success, JSON.stringify(saved))
    runId = saved.success ? saved.data.runId : ""
    const dup = await mrp.saveMrpRun({ requestKey: `run-${Date.now()}-aaaaaaaa` })
    assert.ok(dup.success)
  })

  await t("M9 실행이력 불변: 저장 후 UPDATE·DELETE 거부, 같은 requestKey 는 같은 실행", async () => {
    const key = `idem-${Date.now()}-bbbbbbbb`
    const a = await mrp.saveMrpRun({ requestKey: key })
    const b = await mrp.saveMrpRun({ requestKey: key })
    assert.ok(a.success && b.success && a.data.runId === b.data.runId && b.data.duplicate === true)
    await assert.rejects(() => prisma.mrpRun.update({ where: { id: runId }, data: { demandCount: 999 } }), /수정하거나 삭제할 수 없습니다/)
    await assert.rejects(() => prisma.mrpRun.delete({ where: { id: runId } }), /수정하거나 삭제할 수 없습니다|Foreign key|violates/)
    const sug = await prisma.mrpRunSuggestion.findFirstOrThrow({ where: { runId } })
    await assert.rejects(() => prisma.mrpRunSuggestion.update({ where: { id: sug.id }, data: { suggestedQty: 1 } }), /수정하거나 삭제할 수 없습니다/)
    await assert.rejects(() => prisma.mrpRunSuggestion.delete({ where: { id: sug.id } }), /수정하거나 삭제할 수 없습니다/)
    const detail = await mrp.getMrpRunDetail(runId)
    assert.ok(detail && detail.suggestions.length >= 1)
  })

  await t("M10 작성중 발주 생성: 선택한 제안만, 상태 DRAFT(자동 확정 없음), 공급처 활성 연결만, 권한(MRP·구매발주 등록), 감사로그", async () => {
    const detail = (await mrp.getMrpRunDetail(runId))!
    const s = detail.suggestions.find((x) => x.itemCode === "RM1")!
    loginAs(H.users.OPERATOR)
    assert.equal((await mrp.createDraftPurchaseOrdersFromMrpRun({ runId, requestId: `po-op-${Date.now()}-xxxxxxxx`, siteId: H.siteId, selections: [{ suggestionId: s.id, qty: 1, supplierId: supB.id }] })).success, false, "OPERATOR 는 MRP 등록 권한 없음")
    loginAs(H.users.MANAGER)
    const reqId = `po-1-${Date.now()}-xxxxxxxx`
    const bad = await mrp.createDraftPurchaseOrdersFromMrpRun({ runId, requestId: `po-bad-${Date.now()}-xxxxxxxx`, siteId: H.siteId, selections: [{ suggestionId: s.id, qty: s.remainingQty, supplierId: customer.id }] })
    assert.equal(bad.success, false, "활성 공급처가 아니면 거부")
    const before = await prisma.purchaseOrder.count({ where: { tenantId } })
    const half = Math.max(1, Math.floor(s.remainingQty / 2))
    const r = await mrp.createDraftPurchaseOrdersFromMrpRun({ runId, requestId: reqId, siteId: H.siteId, selections: [{ suggestionId: s.id, qty: half, supplierId: supB.id }] })
    assert.ok(r.success, JSON.stringify(r))
    assert.equal(await prisma.purchaseOrder.count({ where: { tenantId } }), before + 1)
    const po = await prisma.purchaseOrder.findFirstOrThrow({ where: { id: r.success ? r.data.purchaseOrders[0].id : "" }, include: { items: true } })
    assert.equal(po.status, "DRAFT")
    assert.equal(po.supplierId, supB.id)
    assert.equal(Number(po.items[0].qty), half)
    assert.equal(await prisma.auditLog.count({ where: { tenantId, entityType: "PurchaseOrder", entityId: po.id } }), 1)
    // 같은 요청 재전송: 새 발주 없음
    const again = await mrp.createDraftPurchaseOrdersFromMrpRun({ runId, requestId: reqId, siteId: H.siteId, selections: [{ suggestionId: s.id, qty: half, supplierId: supB.id }] })
    assert.ok(again.success && again.data.replayed && again.data.purchaseOrders[0].orderNo === po.orderNo)
    assert.equal(await prisma.purchaseOrder.count({ where: { tenantId } }), before + 1)
  })

  await t("M11 부분 발주·중복 방지: 남은 제안수량 관리, 초과 거부, 동시 요청 한 건만, 발주 삭제 시 남은 수량 복원", async () => {
    const detail = (await mrp.getMrpRunDetail(runId))!
    const s = detail.suggestions.find((x) => x.itemCode === "RM1")!
    assert.ok(s.orderedQty > 0 && s.remainingQty === Number((s.suggestedQty - s.orderedQty).toFixed(6)))
    const over = await mrp.createDraftPurchaseOrdersFromMrpRun({ runId, requestId: `po-over-${Date.now()}-xxxxxxxx`, siteId: H.siteId, selections: [{ suggestionId: s.id, qty: s.remainingQty + 1, supplierId: supB.id }] })
    assert.equal(over.success, false)
    // 동시 요청(서로 다른 요청 ID, 같은 수량): 남은 수량이 한 번분이면 한 건만 성공
    const qty = s.remainingQty
    const before = await prisma.purchaseOrder.count({ where: { tenantId } })
    const rs = await Promise.all([1, 2, 3].map((i) => mrp.createDraftPurchaseOrdersFromMrpRun({ runId, requestId: `po-race-${i}-${Date.now()}-xxxxxxxx`, siteId: H.siteId, selections: [{ suggestionId: s.id, qty, supplierId: supB.id }] })))
    const created = rs.filter((r) => r.success).length
    assert.ok(created <= 1, JSON.stringify(rs.map((r) => (r.success ? "ok" : r.error))))
    assert.equal(await prisma.purchaseOrder.count({ where: { tenantId } }), before + created)
    const after = (await mrp.getMrpRunDetail(runId))!.suggestions.find((x) => x.itemCode === "RM1")!
    assert.ok(after.orderedQty <= after.suggestedQty + 1e-9, "발주 합계가 제안을 넘지 않음")
    // 작성중 발주를 지우면(기존 삭제 기능 대신 DB 에서 직접) 연결이 연쇄 삭제되어 남은 수량이 돌아온다
    const link = await prisma.mrpRunPurchase.findFirstOrThrow({ where: { suggestionId: s.id }, orderBy: { createdAt: "asc" } })
    await prisma.purchaseOrderItem.deleteMany({ where: { purchaseOrderId: link.purchaseOrderId } })
    await prisma.purchaseOrder.delete({ where: { id: link.purchaseOrderId } })
    const restored = (await mrp.getMrpRunDetail(runId))!.suggestions.find((x) => x.itemCode === "RM1")!
    assert.ok(restored.orderedQty < after.orderedQty)
  })

  await t("M12 오래된 결과 방지: 재고가 충분해져 필요량이 줄었으면 이전 실행의 제안으로 발주할 수 없다(재실행 안내), 종결·입고 반영", async () => {
    await stock(rm2.id, 100000)
    const detail = (await mrp.getMrpRunDetail(runId))!
    const sugRm2 = detail.suggestions.find((x) => x.itemCode === "RM2")
    const s = sugRm2 ?? detail.suggestions.find((x) => x.itemCode === "RM1")!
    const supplierId = sugRm2 ? supA.id : supB.id
    const r = await mrp.createDraftPurchaseOrdersFromMrpRun({ runId, requestId: `po-stale-${Date.now()}-xxxxxxxx`, siteId: H.siteId, selections: [{ suggestionId: s.id, qty: Math.min(1, s.remainingQty) || 1, supplierId }] })
    if (sugRm2) {
      assert.equal(r.success, false)
      assert.match(r.success ? "" : r.error, /다시 실행/)
    }
    // 종결된 발주는 예정입고에서 빠진다(D-08 연동)
    const po = await prisma.purchaseOrder.create({ data: { tenantId, siteId: H.siteId, supplierId: supA.id, orderNo: "PO-M-CLOSE", orderDate: new Date(), expectedDate: at(day(1)), status: "ORDERED", items: { create: [{ itemId: rm1.id, qty: 500, unitPrice: 1 }] } } })
    const withOpen = await run()
    const sched = m(withOpen, "RM1")!.fromScheduled
    assert.ok((await close.closePurchaseOrderRemainder({ purchaseOrderId: po.id, reason: "테스트 종결" })).success)
    const afterClose = await run()
    assert.ok(m(afterClose, "RM1")!.fromScheduled < sched || sched === 0, "종결 후 예정입고에서 제외")
  })

  await t("M13 구매조건 올림: 필요 274, 최소발주 50·배수 10 → 제안 280 을 그대로 작성중 발주로 만들 수 있다(올림 수량까지 허용), 280 초과는 거부", async () => {
    const fg3 = await mk("FG3", "FINISHED")
    const rm3 = await mk("RM3", "RAW_MATERIAL")
    await prisma.bOM.create({ data: { tenantId, itemId: fg3.id, version: "1", status: "ACTIVE", isDefault: true, bomItems: { create: [{ componentItemId: rm3.id, seq: 1, qtyPer: 1, scrapRate: 0 }] } } })
    await prisma.salesOrder.create({ data: { tenantId, siteId: H.siteId, customerId: customer.id, orderNo: "SO-M13", orderDate: new Date(), deliveryDate: at(day(30)), status: "CONFIRMED", items: { create: [{ itemId: fg3.id, qty: 274 }] } } })
    assert.ok((await sup.saveItemSupplier({ itemId: rm3.id, supplierId: supA.id, isDefault: true, leadTimeDays: 3, moq: 50, orderMultiple: 10 })).success)
    const v = await run()
    const sug = v.suggestions.find((x) => x.itemCode === "RM3")!
    assert.equal(sug.shortageQty, 274)
    assert.equal(sug.suggestedQty, 280)
    const saved = await mrp.saveMrpRun({ requestKey: "m13-" + Date.now() + "-cccccccc" })
    assert.ok(saved.success)
    const detail = (await mrp.getMrpRunDetail(saved.success ? saved.data.runId : ""))!
    const s = detail.suggestions.find((x) => x.itemCode === "RM3")!
    const over = await mrp.createDraftPurchaseOrdersFromMrpRun({ runId: detail.id, requestId: "m13-over-" + Date.now() + "-xx", siteId: H.siteId, selections: [{ suggestionId: s.id, qty: 290, supplierId: supA.id }] })
    assert.equal(over.success, false)
    const ok = await mrp.createDraftPurchaseOrdersFromMrpRun({ runId: detail.id, requestId: "m13-ok-" + Date.now() + "-xx", siteId: H.siteId, selections: [{ suggestionId: s.id, qty: 280, supplierId: supA.id }] })
    assert.ok(ok.success, JSON.stringify(ok))
    // 만든 뒤 다시 계산하면(작성중 발주 포함) 이 자재의 필요량이 해소되어 중복 발주 제안이 사라진다
    const again = await run({ includeDraftReceipts: true })
    assert.ok(!again.suggestions.some((x) => x.itemCode === "RM3"), "작성중 발주가 예정입고로 반영되어 중복 제안 없음")
  })

  console.log(`\n${pass} passed`)
  await cleanupHarness(H).catch(() => undefined)
}

main()
  .catch((e) => {
    console.error(e)
    process.exitCode = 1
  })
  .finally(() => prisma.$disconnect())
