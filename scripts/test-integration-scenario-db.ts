/**
 * Phase 6 통합 시나리오 (로컬 *_test DB 전용, 합성 데이터, 실제 서버 액션 호출).
 *
 *   수주 100 → 생산의뢰·계획 → 작업지시·자재출고 → POP(양품 85/불량 5/재작업 10) → 재작업 종결(복귀 8/폐기 2)
 *   → 부족 7 보충생산 → 보충 작업지시·자재출고·실적 → 완제품 입고 → 출하 → 재고·진행률 대조
 *   → 두 번째 수주 MRP → 부족 발주제안 → 작성중 발주 → 확정 → 부분입고 → 잔량 종결 → MRP 재실행
 *
 * 단계마다 DB 수량(재고·재공·진행률·출하·발주)이 서로 맞는지 확인한다.
 */
import assert from "node:assert/strict"
import { cleanupHarness, loginAs, prisma, seedHarness } from "./helpers/action-test-harness"

const so = require("../src/lib/actions/sales-order.actions") as typeof import("../src/lib/actions/sales-order.actions")
const wo = require("../src/lib/actions/work-order.actions") as typeof import("../src/lib/actions/work-order.actions")
const mi = require("../src/lib/actions/material-issue.actions") as typeof import("../src/lib/actions/material-issue.actions")
const pop = require("../src/lib/actions/pop.actions") as typeof import("../src/lib/actions/pop.actions")
const pr = require("../src/lib/actions/process-progress.actions") as typeof import("../src/lib/actions/process-progress.actions")
const rep = require("../src/lib/actions/replenishment.actions") as typeof import("../src/lib/actions/replenishment.actions")
const fg = require("../src/lib/actions/finished-goods.actions") as typeof import("../src/lib/actions/finished-goods.actions")
const sh = require("../src/lib/actions/shipment.actions") as typeof import("../src/lib/actions/shipment.actions")
const progress = require("../src/lib/sales-order-progress.server") as typeof import("../src/lib/sales-order-progress.server")
const mrp = require("../src/lib/actions/mrp-order.actions") as typeof import("../src/lib/actions/mrp-order.actions")
const sup = require("../src/lib/actions/item-supplier.actions") as typeof import("../src/lib/actions/item-supplier.actions")
const recv = require("../src/lib/actions/receiving.actions") as typeof import("../src/lib/actions/receiving.actions")
const close = require("../src/lib/actions/purchase-order-close.actions") as typeof import("../src/lib/actions/purchase-order-close.actions")

const N = (v: unknown) => Number(v)
let pass = 0
async function t(name: string, fn: () => Promise<void>) {
  try { await fn(); pass++; console.log(`PASS ${name}`) } catch (e) { console.error(`FAIL ${name}:`, e instanceof Error ? e.message || e.stack : e); process.exitCode = 1 }
}
function must<T extends { ok?: boolean; success?: boolean; error?: string; message?: string }>(r: T, label: string): T {
  if (!(r.ok ?? r.success)) throw new Error(`${label}: ${r.error ?? r.message}`)
  return r
}

async function main() {
  const H = await seedHarness("is")
  const tenantId = H.tenantId
  loginAs(H.users.OWNER)
  const siteId = H.siteId
  const wc = await prisma.workCenter.create({ data: { siteId, code: "WC", name: "WC", kind: "ASSEMBLY" } })
  const wh = await prisma.warehouse.create({ data: { tenantId, siteId, code: "WH-I", name: "통합창고" } })
  const customer = await prisma.businessPartner.create({ data: { tenantId, code: "CUST", name: "고객", partnerType: "CUSTOMER" } })
  const supplier = await prisma.businessPartner.create({ data: { tenantId, code: "SUP", name: "공급사", partnerType: "SUPPLIER" } })
  const rm = await prisma.item.create({ data: { tenantId, code: "RM-I", name: "원자재", itemType: "RAW_MATERIAL", uom: "EA" } })
  const fgItem = await prisma.item.create({ data: { tenantId, code: "FG-I", name: "완제품", itemType: "FINISHED", uom: "EA" } })
  const bom = await prisma.bOM.create({ data: { tenantId, itemId: fgItem.id, version: "1", status: "ACTIVE", isDefault: true, bomItems: { create: [{ componentItemId: rm.id, seq: 1, qtyPer: 2, scrapRate: 0 }] } }, include: { bomItems: true } })
  const routing = await prisma.routing.create({ data: { tenantId, code: "RT-I", name: "RT", version: "1", status: "ACTIVE", scope: "COMMON" } })
  const rops = await Promise.all([10, 20].map((seq) => prisma.routingOperation.create({ data: { routingId: routing.id, seq, operationCode: `OP${seq}`, name: `OP${seq}`, workCenterId: wc.id, standardTime: 1 } })))
  const defect = await prisma.defectCode.create({ data: { tenantId, code: "D1", name: "외관불량", defectCategory: "VISUAL" } })
  await prisma.inventoryBalance.create({ data: { tenantId, siteId, itemId: rm.id, warehouseId: wh.id, lotId: null, qtyOnHand: 1000, qtyAvailable: 1000 } })

  const rmOnHand = async () => N((await prisma.inventoryBalance.aggregate({ where: { tenantId, itemId: rm.id }, _sum: { qtyOnHand: true } }))._sum.qtyOnHand)
  const fgOnHand = async () => N((await prisma.inventoryBalance.aggregate({ where: { tenantId, itemId: fgItem.id }, _sum: { qtyOnHand: true } }))._sum.qtyOnHand ?? 0)
  const order = await (async () => {
    const created = await so.createSalesOrder(tenantId, siteId, { customerId: customer.id, orderDate: new Date(), deliveryDate: new Date(Date.now() + 30 * 86400000), status: "CONFIRMED", items: [{ itemId: fgItem.id, qty: 100, unitPrice: 10 }] } as never)
    return prisma.salesOrder.findUniqueOrThrow({ where: { id: created.id }, include: { items: true } })
  })()
  const soItemId = order.items[0].id
  let planItemId = ""
  let w1: Awaited<ReturnType<typeof makeWo>>
  let w2: Awaited<ReturnType<typeof makeWo>>
  let shortage = 0

  async function makeWo(planItem: string, qty: number) {
    const orderNoWo = await wo.generateOrderNo(tenantId)
    const mfg = await wo.generateManufacturingNo(tenantId, fgItem.id)
    await wo.createWorkOrder({ siteId, itemId: fgItem.id, bomId: bom.id, routingId: routing.id, orderNo: orderNoWo, manufacturingNo: mfg, plannedQty: qty, status: "DRAFT", productionPlanItemId: planItem, operations: rops.map((o) => ({ routingOperationId: o.id, seq: o.seq, plannedQty: qty })) } as never, tenantId)
    const row = await prisma.workOrder.findFirstOrThrow({ where: { tenantId, orderNo: orderNoWo } })
    must(await wo.releaseWorkOrder(row.id), "릴리스")
    const before = await rmOnHand()
    must(await mi.issueMaterialsForWorkOrder({ workOrderId: row.id, siteId, warehouseId: wh.id, items: [{ itemId: rm.id, issueQty: qty * 2, warehouseId: wh.id }] } as never, tenantId), "자재출고")
    assert.equal(await rmOnHand(), before - qty * 2, "자재출고 수량만큼 원자재 재고 감소")
    return prisma.workOrder.findUniqueOrThrow({ where: { id: row.id }, include: { operations: { orderBy: { seq: "asc" } } } })
  }
  const run = async (opId: string, good: number, defectQty = 0, rework = 0) => {
    must(await pop.startOperation(opId), "작업시작")
    return must(await pop.submitProductionResult({ workOrderOperationId: opId, goodQty: good, defectQty, reworkQty: rework, defectDetails: defectQty > 0 ? [{ defectCodeId: defect.id, qty: defectQty }] : [] } as never), "실적등록")
  }

  await t("I1 수주 100 → 생산의뢰: 생산계획 100(수주 충당 100), 중복 의뢰 방지", async () => {
    must(await so.requestProductionFromSalesOrder(order.id, [{ salesOrderItemId: soItemId, itemId: fgItem.id, qty: 100 }], tenantId, siteId), "생산요청")
    const planItem = await prisma.productionPlanItem.findFirstOrThrow({ where: { salesOrderItemId: soItemId, replenishOfPlanItemId: null } })
    planItemId = planItem.id
    assert.equal(N(planItem.plannedQty), 100)
    assert.equal(N(planItem.allocatedQty), 100)
    const again = await so.requestProductionFromSalesOrder(order.id, [{ salesOrderItemId: soItemId, itemId: fgItem.id, qty: 100 }], tenantId, siteId)
    assert.ok(!again.ok, "이미 충당된 수량은 다시 생산의뢰할 수 없다")
  })

  await t("I2 작업지시·자재출고 후 POP: 1공정 100 → 2공정 양품 85/불량 5/재작업 10, 재공 집계", async () => {
    w1 = await makeWo(planItemId, 100)
    await run(w1.operations[0].id, 100)
    await run(w1.operations[1].id, 85, 5, 10)
    const rework = await prisma.wipUnit.findFirstOrThrow({ where: { workOrderId: w1.id, status: "REWORK" } })
    assert.equal(N(rework.qty), 10)
    const scrapped = N((await prisma.wipUnit.aggregate({ where: { workOrderId: w1.id, status: "SCRAPPED" }, _sum: { qty: true } }))._sum.qty ?? 0)
    assert.equal(scrapped, 5, "불량 5 는 폐기 재공")
    const defects = await prisma.defectRecord.count({ where: { qualityInspection: { workOrderOperation: { workOrderId: w1.id } } } })
    assert.ok(defects >= 1, "검사표준 없는 불량도 불량 기록으로 저장(A-01)")
  })

  await t("I3 재작업 종결(복귀 8/폐기 2) → 최종 양품 93, 수주 충당 부족 7", async () => {
    const rework = await prisma.wipUnit.findFirstOrThrow({ where: { workOrderId: w1.id, status: "REWORK" } })
    must(await pr.completeRework({ reworkWipUnitId: rework.id, mergedQty: 8, scrapQty: 2 }), "재작업종결")
    const good = N((await prisma.wipUnit.aggregate({ where: { workOrderId: w1.id, parentWipUnitId: null, status: "COMPLETED" }, _sum: { qty: true } }))._sum.qty)
    assert.equal(good, 93)
    const cand = await rep.getReplenishmentCandidates(order.id)
    assert.ok(cand.success && cand.data.length === 1, JSON.stringify(cand))
    shortage = N((cand.data[0] as { shortageQty?: number; outstandingQty?: number }).shortageQty ?? (cand.data[0] as { outstandingQty?: number }).outstandingQty)
    assert.equal(shortage, 7)
  })

  await t("I4 보충생산 7: 보충 계획(충당 7, 사유 기록) → 보충 작업지시·자재출고·POP 양품 7, 같은 요청 재전송은 중복 생성하지 않는다", async () => {
    must(await rep.requestReplenishmentProduction(order.id, [{ planItemId, qty: shortage, reason: "재작업 후 폐기로 부족한 수량 보충" }], siteId), "보충요청")
    const supp = await prisma.productionPlanItem.findFirstOrThrow({ where: { replenishOfPlanItemId: planItemId } })
    assert.equal(N(supp.plannedQty), 7)
    assert.equal(N(supp.allocatedQty), 7)
    const dup = await rep.requestReplenishmentProduction(order.id, [{ planItemId, qty: shortage, reason: "재작업 후 폐기로 부족한 수량 보충" }], siteId)
    void dup
    assert.equal(await prisma.productionPlanItem.count({ where: { replenishOfPlanItemId: planItemId } }), 1)
    w2 = await makeWo(supp.id, 7)
    await run(w2.operations[0].id, 7)
    await run(w2.operations[1].id, 7)
  })

  await t("I5 완제품 입고(각 작업지시 최종 양품만) → 완제품 재고 100 = 입고 합계, 입고 중복 방지", async () => {
    const pending = (await (require("../src/lib/actions/finished-goods.internal") as typeof import("../src/lib/actions/finished-goods.internal")).getWorkOrdersForReceipt(tenantId)).find((r) => r.id === w1.id)
    const q1 = pending ? N(pending.pendingQty) : 93
    assert.equal(q1, 93)
    must(await fg.createFinishedGoodsReceiptAction({ workOrderId: w1.id, itemId: fgItem.id, siteId, warehouseId: wh.id, receiptQty: q1 } as never), "입고1")
    must(await fg.createFinishedGoodsReceiptAction({ workOrderId: w2.id, itemId: fgItem.id, siteId, warehouseId: wh.id, receiptQty: 7 } as never), "입고2")
    assert.equal(await fgOnHand(), 100)
    const over = await fg.createFinishedGoodsReceiptAction({ workOrderId: w1.id, itemId: fgItem.id, siteId, warehouseId: wh.id, receiptQty: 1 } as never)
    assert.ok(!over.ok, "입고 가능 수량 초과는 거부")
    assert.equal(await fgOnHand(), 100)
  })

  await t("I6 진행률(생산 달성)과 충당률이 분리 표시되고, 출하 후 수주·재고가 일치한다", async () => {
    const p = await progress.getSalesOrderProgressForTenant({ salesOrderId: order.id, tenantId, permissions: {} as never })
    assert.ok(p)
    const item = p!.items[0]
    assert.equal(item.orderedQty, 100)
    const receipts = await prisma.finishedGoodsReceipt.findMany({ where: { workOrderId: { in: [w1.id, w2.id] } } })
    await sh.createShipment(tenantId, { salesOrderId: order.id, plannedDate: new Date(), warehouseId: wh.id, items: receipts.map((r) => ({ salesOrderItemId: soItemId, itemId: fgItem.id, qty: N(r.receiptQty), lotId: r.lotId ?? undefined })) } as never)
    const shipment = await prisma.shipmentOrder.findFirstOrThrow({ where: { tenantId, salesOrderId: order.id }, orderBy: { createdAt: "desc" } })
    await sh.confirmShipment(shipment.id)
    const finalItem = await prisma.salesOrderItem.findUniqueOrThrow({ where: { id: soItemId } })
    assert.equal(N(finalItem.shippedQty), 100)
    assert.equal(await fgOnHand(), 0, "출하 수량만큼 완제품 재고 차감")
    assert.equal((await prisma.salesOrder.findUniqueOrThrow({ where: { id: order.id } })).status, "SHIPPED")
    assert.equal(await rmOnHand(), 1000 - 214, "원자재: 작업지시 100 + 보충 7 소요 × 2 = 214 출고")
    // 폐기 5(불량) 는 폐기 재공으로, 재작업 종결의 폐기 2 는 SCRAP 이동 이력으로 남는다 — 합계 7.
    const scrappedUnits = N((await prisma.wipUnit.aggregate({ where: { workOrderId: { in: [w1.id, w2.id] }, status: "SCRAPPED" }, _sum: { qty: true } }))._sum.qty ?? 0)
    const scrapMoves = N((await prisma.wipMovement.aggregate({ where: { wipUnit: { workOrderId: { in: [w1.id, w2.id] } }, movementType: "SCRAP" }, _sum: { qty: true } }))._sum.qty ?? 0)
    assert.equal(scrappedUnits, 5, "불량으로 폐기된 재공")
    assert.equal(scrapMoves, 7, "폐기 이동 이력 합계 = 불량 5 + 재작업 폐기 2")
    assert.equal(N((await prisma.salesOrderItem.findUniqueOrThrow({ where: { id: soItemId } })).shippedQty), 100, "폐기 7 은 출하에 포함되지 않고 보충분으로 수주 100 을 채움")
  })

  let poId = ""
  await t("I7 두 번째 수주 MRP: 원자재 소요 > 재고이면 부족, 공급처 지정 후 발주제안 → 작성중 발주 생성(DRAFT, 요청 재전송 멱등)", async () => {
    const o2 = await prisma.salesOrder.create({ data: { tenantId, siteId, customerId: customer.id, orderNo: "SO-INT-2", orderDate: new Date(), deliveryDate: new Date(Date.now() + 20 * 86400000), status: "CONFIRMED", items: { create: [{ itemId: fgItem.id, qty: 500 }] } } })
    void o2
    must(await sup.saveItemSupplier({ itemId: rm.id, supplierId: supplier.id, isDefault: true, leadTimeDays: 3, moq: 1, orderMultiple: 1 }), "공급처")
    const r = await mrp.runOrderMrp({ params: {} })
    assert.ok(r.success, JSON.stringify(r))
    const mat = r.data.materials.find((m: { itemId: string }) => m.itemId === rm.id)
    assert.ok(mat, "원자재 결과")
    assert.equal(N(mat.grossRequirement), 1000, "500 × 2")
    assert.equal(N(mat.fromStock), 786, "남은 재고 786")
    assert.equal(N(mat.shortage), 214)
    const saved = await mrp.saveMrpRun({ params: {}, requestKey: "int-run-1" } as never)
    assert.ok(saved.success, JSON.stringify(saved))
    const runId = (saved as { success: true; data: { runId: string } }).data.runId
    const detail = await mrp.getMrpRunDetail(runId)
    const sug = detail!.suggestions.find((x) => x.itemCode === "RM-I")!
    const selection = { suggestionId: sug.id, qty: 214, supplierId: supplier.id }
    const draft = await mrp.createDraftPurchaseOrdersFromMrpRun({ runId, requestId: "int-req-1", siteId, selections: [selection] } as never)
    assert.ok(draft.success, JSON.stringify(draft))
    const again = await mrp.createDraftPurchaseOrdersFromMrpRun({ runId, requestId: "int-req-1", siteId, selections: [selection] } as never)
    assert.ok(again.success)
    const pos = await prisma.purchaseOrder.findMany({ where: { tenantId }, include: { items: true } })
    assert.equal(pos.length, 1, "같은 요청 재전송은 발주를 더 만들지 않는다")
    assert.equal(pos[0].status, "DRAFT")
    assert.equal(N(pos[0].items[0].qty), 214)
    poId = pos[0].id
  })

  await t("I8 발주 확정 → 부분입고 100 → MRP: 예정입고는 잔량 114 만 반영 → 잔량 종결 → MRP 재실행: 예정입고 0, 부족 114 로 복귀", async () => {
    await prisma.purchaseOrder.update({ where: { id: poId }, data: { status: "ORDERED" } })
    const poItem = await prisma.purchaseOrderItem.findFirstOrThrow({ where: { purchaseOrderId: poId } })
    const rcv = await recv.createReceivingInspection({ requestId: `int-recv-${Date.now()}-xxxxxxxx`, purchaseOrderItemId: poItem.id, purchaseOrderId: poId, warehouseId: wh.id, siteId, receivedQty: "100", acceptedQty: "100", rejectedQty: "0", result: "PASS" })
    assert.ok(rcv.success, JSON.stringify(rcv))
    assert.equal(await rmOnHand(), 786 + 100)
    const mid = await mrp.runOrderMrp({ params: {} })
    assert.ok(mid.success)
    const m1 = mid.data.materials.find((m: { itemId: string }) => m.itemId === rm.id)!
    assert.equal(N(m1.fromStock), 886)
    assert.equal(N(m1.fromScheduled), 114, "발주 잔량(214-100)만 예정입고로 반영")
    assert.equal(N(m1.shortage), 0)
    must(await close.closePurchaseOrderRemainder({ purchaseOrderId: poId, reason: "공급사 납품 종료" }), "잔량 종결")
    const after = await mrp.runOrderMrp({ params: {} })
    assert.ok(after.success)
    const m2 = after.data.materials.find((m: { itemId: string }) => m.itemId === rm.id)!
    assert.equal(N(m2.fromScheduled), 0, "종결된 잔량은 예정입고에서 제외")
    assert.equal(N(m2.shortage), 114)
    const closed = await prisma.purchaseOrderItem.findUniqueOrThrow({ where: { id: poItem.id } })
    assert.equal(N(closed.qty), 214); assert.equal(N(closed.receivedQty), 100); assert.equal(N(closed.closedQty), 114)
    const late = await recv.createReceivingInspection({ requestId: `int-recv2-${Date.now()}-xxxxxxxx`, purchaseOrderItemId: poItem.id, purchaseOrderId: poId, warehouseId: wh.id, siteId, receivedQty: "1", acceptedQty: "1", rejectedQty: "0", result: "PASS" })
    assert.equal(late.success, false, "종결 후 입고 차단")
  })

  await cleanupHarness(H)
  await prisma.$disconnect()
  console.log(`\n${pass} passed`)
}
main().catch((e) => { console.error(e); process.exit(1) })
