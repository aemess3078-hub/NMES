/**
 * D-01 / B-20 / D-19 / H-24 생산유형·충당수량·자동 확정·진행률/충당률 테스트 (실제 로컬 PostgreSQL *_test)
 */
import assert from "node:assert/strict"
import { cleanupHarness, loginAs, prisma, seedHarness } from "./helpers/action-test-harness"

let passed = 0
function ok(value: unknown, label: string) { assert.ok(value, label); passed += 1; console.log(`PASS ${label}`) }

const so = require("../src/lib/actions/sales-order.actions") as typeof import("../src/lib/actions/sales-order.actions")
const pp = require("../src/lib/actions/production-plan.actions") as typeof import("../src/lib/actions/production-plan.actions")
const quotation = require("../src/lib/actions/quotation.actions") as typeof import("../src/lib/actions/quotation.actions")
const progressModule = require("../src/lib/sales-order-progress.server") as typeof import("../src/lib/sales-order-progress.server")
const model = require("../src/lib/production-quantity-model") as typeof import("../src/lib/production-quantity-model")

async function main() {
  // ── 순수 모델 단위 검증 ──
  {
    const base = { salesOrderItemId: "soi", cancelled: false }
    const item = (id: string, kind: "ORDER" | "ORDER_EXTRA" | "STOCK" | null, planned: number, allocated: number | null, produced: number, cancelled = false) =>
      ({ id, kind, plannedQty: planned, allocatedQty: allocated, producedGoodQty: produced, ...base, cancelled, salesOrderItemId: kind === "STOCK" ? null : "soi" })
    const a = model.summarizeOrderItem({ orderedQty: 100, shippedQty: 0, planItems: [item("p1", "ORDER", 100, 100, 100)] })
    ok(a.fulfillmentRate === 1 && a.productionProgressRate === 1 && a.productionCompleted && !a.shipmentCompleted, "100/100 완료: 충당률·진행률 100%, 생산완료이지만 출하완료 아님")
    const b = model.summarizeOrderItem({ orderedQty: 100, shippedQty: 0, planItems: [item("p1", "ORDER_EXTRA", 120, 100, 120)] })
    ok(b.fulfillmentRate === 1 && b.productionProgressRate === 1 && b.allocatedCompletedQty === 100 && b.extraQty === 20, "100/120: 여유 20 은 충당에 포함되지 않음(충당률 100%, 진행률 100%)")
    const c = model.summarizeOrderItem({ orderedQty: 100, shippedQty: 0, planItems: [item("p1", "ORDER_EXTRA", 120, 100, 60)] })
    ok(Math.abs(c.fulfillmentRate - 0.6) < 1e-9 && Math.abs(c.productionProgressRate - 0.5) < 1e-9, "진행률(60/120)과 충당률(60/100)은 분모가 달라 따로 계산됨")
    const d = model.summarizeOrderItem({ orderedQty: 100, shippedQty: 0, planItems: [item("p1", "ORDER", 100, 100, 80), item("s1", "STOCK", 50, 0, 50)] })
    ok(d.fulfillmentRate === 0.8 && d.producedQty === 130, "재고생산 수량은 수주 충당률에 들어가지 않음")
    const e = model.summarizeOrderItem({ orderedQty: 100, shippedQty: 0, planItems: [item("p1", "ORDER", 60, 60, 60), item("p2", "ORDER", 40, 40, 40), item("p2", "ORDER", 40, 40, 40)] })
    ok(e.fulfillmentRate === 1 && e.allocatedCompletedQty === 100, "여러 계획 합산, 같은 계획 품목을 두 번 세지 않음")
    const f = model.summarizeOrderItem({ orderedQty: 100, shippedQty: 0, planItems: [item("p1", "ORDER", 100, 100, 100, true)] })
    ok(f.fulfillmentRate === 0 && f.allocatedPlanQty === 0 && f.remainingRequestableQty === 100, "취소된 계획은 충당·진행률에서 제외되고 의뢰 가능량이 복구됨")
    const g = model.summarizeOrderItem({ orderedQty: 100, shippedQty: 0, planItems: [item("p1", null, 150, null, 150)] })
    ok(g.fulfillmentRate === 1 && g.allocatedCompletedQty === 100 && g.remainingRequestableQty === 0, "미분류 초과 계획도 충당률은 100% 를 넘지 않음")
    const h = model.summarizeOrderItem({ orderedQty: 100, shippedQty: 100, planItems: [item("p1", "ORDER", 100, 100, 50)] })
    ok(h.shipmentCompleted && !h.productionCompleted, "출하수량과 생산 충당 완료는 별개")
  }

  const h = await seedHarness("pq")
  const tenantId = h.tenantId
  try {
    loginAs(h.users.ADMIN)
    const customer = await prisma.businessPartner.create({ data: { tenantId, code: `C-${h.suffix}`.slice(0, 60), name: "cust", partnerType: "CUSTOMER" } })
    const fg = await prisma.item.create({ data: { tenantId, code: `FG-${h.suffix}`.slice(0, 60), name: "fg", itemType: "FINISHED" } })
    const bom = await prisma.bOM.create({ data: { tenantId, itemId: fg.id, version: "1" } })
    const wc = await prisma.workCenter.create({ data: { siteId: h.siteId, code: "WC1", name: "wc" } })
    const routing = await prisma.routing.create({ data: { tenantId, code: `R-${h.suffix}`.slice(0, 60), name: "r", version: "1", status: "ACTIVE", scope: "COMMON", operations: { create: [{ seq: 10, operationCode: "OP", name: "op", workCenterId: wc.id, standardTime: 1 }] } }, include: { operations: true } })

    const newOrder = async (qty: number, status: "DRAFT" | "CONFIRMED" = "DRAFT") => {
      const created = await so.createSalesOrder(tenantId, h.siteId, { customerId: customer.id, orderDate: new Date(), deliveryDate: new Date(Date.now() + 86400000), status, items: [{ itemId: fg.id, qty }] })
      return prisma.salesOrder.findUniqueOrThrow({ where: { id: created.id }, include: { items: true } })
    }
    const request = (order: Awaited<ReturnType<typeof newOrder>>, qty: number, extra?: { extraQty?: number; extraReason?: string }, requestId?: string) =>
      so.requestProductionFromSalesOrder(order.id, [{ salesOrderItemId: order.items[0].id, itemId: fg.id, qty, ...extra }], tenantId, h.siteId, requestId ? { requestId } : {})
    const planItemsOf = (orderItemId: string) => prisma.productionPlanItem.findMany({ where: { salesOrderItemId: orderItemId }, include: { plan: true }, orderBy: { id: "asc" } })

    // ── D-19 자동 확정 ──
    const orderA = await newOrder(100, "DRAFT")
    ok(orderA.status === "CONFIRMED", "신규 수주는 DRAFT 로 보내도 확정(CONFIRMED)으로 저장")
    const quote = await prisma.quotation.create({ data: { tenantId, siteId: h.siteId, customerId: customer.id, quotationNo: `Q-${h.suffix}`.slice(0, 60), quotationDate: new Date(), validUntil: new Date(Date.now() + 86400000), status: "WON", items: { create: [{ itemId: fg.id, qty: 5, unitPrice: 10 }] } } })
    const converted = await quotation.convertToSalesOrder(quote.id, tenantId)
    ok((await prisma.salesOrder.findUniqueOrThrow({ where: { id: converted } })).status === "CONFIRMED", "견적 → 수주 전환 수주도 확정으로 저장")
    const older = await prisma.salesOrder.create({ data: { tenantId, siteId: h.siteId, customerId: customer.id, orderNo: `OLD-${h.suffix}`.slice(0, 60), orderDate: new Date(), deliveryDate: new Date(), status: "DRAFT" } })
    ok((await prisma.salesOrder.findUniqueOrThrow({ where: { id: older.id } })).status === "DRAFT", "기존 DRAFT 수주의 상태는 그대로(자동 확정은 신규에만 적용)")

    // ── 수주생산: 수주 100 / 계획 100 ──
    const r1 = await request(orderA, 100)
    ok(r1.ok && !!r1.planNo, `수주 100 / 계획 100 의뢰: ${r1.error ?? r1.planNo}`)
    const itemsA = await planItemsOf(orderA.items[0].id)
    ok(itemsA.length === 1 && itemsA[0].productionKind === "ORDER" && Number(itemsA[0].allocatedQty) === 100 && Number(itemsA[0].plannedQty) === 100 && itemsA[0].extraReason === null, "수주생산: 충당=계획=100, 여유 없음")
    ok(itemsA[0].plan.status === "CONFIRMED", "생산의뢰로 만든 생산계획은 확정(CONFIRMED)")
    ok((await prisma.salesOrder.findUniqueOrThrow({ where: { id: orderA.id } })).status === "IN_PRODUCTION", "수주 상태가 생산중으로 전환")

    // ── 중복·초과 의뢰 차단 ──
    const dup = await request(orderA, 1)
    ok(!dup.ok && (dup.error ?? "").includes("잔여"), `이미 충당된 수주에 중복 의뢰 차단: ${dup.error}`)
    ok((await planItemsOf(orderA.items[0].id)).length === 1, "차단된 의뢰는 계획을 만들지 않음")

    // ── 멱등 요청 ──
    const orderB = await newOrder(100)
    const reqId = `req-${h.suffix}-1`.replace(/[^A-Za-z0-9_-]/g, "").slice(0, 60).padEnd(8, "x")
    const first = await request(orderB, 40, undefined, reqId)
    const replay = await request(orderB, 40, undefined, reqId)
    ok(first.ok && replay.ok && replay.replayed === true && replay.planNo === first.planNo, "같은 requestId 재시도는 같은 계획을 돌려줌")
    ok((await planItemsOf(orderB.items[0].id)).length === 1, "재시도로 계획이 중복 생성되지 않음")
    const conflict = await request(orderB, 41, undefined, reqId)
    ok(!conflict.ok && (conflict.error ?? "").includes("다른 내용"), "같은 requestId 에 다른 내용은 거부")

    // ── 여러 계획 합산 + 초과 차단 ──
    const over = await request(orderB, 61)
    ok(!over.ok && (over.error ?? "").includes("잔여: 60"), `다중 계획: 잔여(60) 초과 의뢰 차단: ${over.error}`)
    const second = await request(orderB, 60)
    ok(second.ok, "다중 계획: 잔여 60 의뢰 성공")
    ok((await request(orderB, 1)).ok === false, "다중 계획: 충당이 가득 차면 추가 의뢰 불가")

    // ── 수주+여유생산 ──
    const orderC = await newOrder(100)
    const noReason = await request(orderC, 100, { extraQty: 20 })
    ok(!noReason.ok && (noReason.error ?? "").includes("사유"), "여유 생산은 사유 필수")
    ok((await request(orderC, 100, { extraQty: -1, extraReason: "x" })).ok === false, "음수 여유수량 거부")
    ok((await request(orderC, 100, { extraQty: 0.0000001, extraReason: "x" })).ok === false, "소수 7자리 수량 거부")
    const withExtra = await request(orderC, 100, { extraQty: 20, extraReason: "불량 대비" })
    ok(withExtra.ok, "수주+여유생산(100 + 20) 의뢰 성공")
    const itemsC = await planItemsOf(orderC.items[0].id)
    ok(itemsC[0].productionKind === "ORDER_EXTRA" && Number(itemsC[0].plannedQty) === 120 && Number(itemsC[0].allocatedQty) === 100 && itemsC[0].extraReason === "불량 대비", "수주+여유: 계획 120 / 충당 100 / 사유 저장")
    ok((await request(orderC, 20)).ok === false, "여유분(20)은 수주 충당 가능량에 포함되지 않아 추가 의뢰 불가(이중 충당 방지)")

    // ── 품목 불일치·타 수주 품목 ──
    const other = await prisma.item.create({ data: { tenantId, code: `OT-${h.suffix}`.slice(0, 60), name: "other", itemType: "FINISHED" } })
    const orderD = await newOrder(10)
    const mismatch = await so.requestProductionFromSalesOrder(orderD.id, [{ salesOrderItemId: orderD.items[0].id, itemId: other.id, qty: 1 }], tenantId, h.siteId)
    ok(!mismatch.ok && (mismatch.error ?? "").includes("일치"), "수주 품목과 다른 품목으로 의뢰 거부")
    const foreign = await so.requestProductionFromSalesOrder(orderD.id, [{ salesOrderItemId: orderA.items[0].id, itemId: fg.id, qty: 1 }], tenantId, h.siteId)
    ok(!foreign.ok && (foreign.error ?? "").includes("속하지 않은"), "다른 수주의 품목으로 의뢰 거부")
    const draftOrder = await prisma.salesOrder.create({ data: { tenantId, siteId: h.siteId, customerId: customer.id, orderNo: `DR-${h.suffix}`.slice(0, 60), orderDate: new Date(), deliveryDate: new Date(), status: "DRAFT", items: { create: [{ itemId: fg.id, qty: 5 }] } }, include: { items: true } })
    const draftReq = await so.requestProductionFromSalesOrder(draftOrder.id, [{ salesOrderItemId: draftOrder.items[0].id, itemId: fg.id, qty: 5 }], tenantId, h.siteId)
    ok(!draftReq.ok && (draftReq.error ?? "").includes("확정된 수주"), "확정되지 않은 수주는 생산의뢰 불가")

    // ── 동시 의뢰 ──
    const orderE = await newOrder(100)
    const racers = await Promise.all([request(orderE, 100), request(orderE, 100), request(orderE, 100)])
    ok(racers.filter((r) => r.ok).length === 1, `동시 의뢰 3건 중 정확히 1건만 성공 (${racers.filter((r) => r.ok).length})`)
    ok((await planItemsOf(orderE.items[0].id)).length === 1, "동시 의뢰 후 충당 합계가 수주수량을 넘지 않음")

    // ── 재고생산(수주 연결 없음) ──
    const stockPlan = await pp.createPlan({ siteId: h.siteId, planNo: "ignored", planType: "DAILY", startDate: "2026-11-24", endDate: "2026-11-25", status: "DRAFT", items: [{ itemId: fg.id, plannedQty: 50 }] }, tenantId)
    ok(stockPlan.success, "재고생산 계획 등록")
    const stockItem = await prisma.productionPlanItem.findFirstOrThrow({ where: { salesOrderItemId: null, itemId: fg.id }, include: { plan: true } })
    ok(stockItem.productionKind === "STOCK" && Number(stockItem.allocatedQty) === 0 && stockItem.plan.status === "CONFIRMED", "재고생산: STOCK/충당 0, 신규 계획은 DRAFT 로 보내도 확정")
    const badStock = await pp.createPlan({ siteId: h.siteId, planNo: "ignored", planType: "DAILY", startDate: "2026-11-24", endDate: "2026-11-25", status: "DRAFT", items: [{ itemId: fg.id, plannedQty: 0 }] }, tenantId)
    ok(!badStock.success, "계획수량 0 거부")
    const linkAttempt = await pp.createPlan({ siteId: h.siteId, planNo: "ignored", planType: "DAILY", startDate: "2026-11-24", endDate: "2026-11-25", status: "DRAFT", items: [{ itemId: fg.id, plannedQty: 5, salesOrderItemId: orderD.items[0].id }] }, tenantId)
    ok(!linkAttempt.success, "직접 등록하는 계획에 수주 연결 지정 불가(충당 우회 방지)")

    // ── 계획 수정 검증 ──
    const planA = itemsA[0].plan
    const editInput = (planItemId: string, plannedQty: number, extra: { allocatedQty?: number; extraReason?: string } = {}) => ({
      siteId: h.siteId, planNo: planA.planNo, planType: planA.planType, startDate: "2026-11-24", endDate: "2026-11-25", status: "CONFIRMED" as const,
      items: [{ productionPlanItemId: planItemId, salesOrderItemId: orderA.items[0].id, itemId: fg.id, plannedQty, ...extra }],
    })
    const grow = await pp.updatePlan(planA.id, editInput(itemsA[0].id, 110))
    ok(!grow.success && grow.error.includes("사유"), `충당 100 계획을 110 으로 늘리면 여유 사유 필수: ${!grow.success && grow.error}`)
    const growOk = await pp.updatePlan(planA.id, editInput(itemsA[0].id, 110, { extraReason: "라인 손실 대비" }))
    ok(growOk.success, "사유와 함께 여유 10 추가")
    const afterGrow = await prisma.productionPlanItem.findUniqueOrThrow({ where: { id: itemsA[0].id } })
    ok(afterGrow.productionKind === "ORDER_EXTRA" && Number(afterGrow.allocatedQty) === 100 && Number(afterGrow.plannedQty) === 110, "수정 후 ORDER_EXTRA, 충당 100 유지")
    const below = await pp.updatePlan(planA.id, editInput(itemsA[0].id, 90))
    ok(!below.success && below.error.includes("충당수량"), "충당수량보다 작은 계획수량 거부")
    const raiseAlloc = await pp.updatePlan(planA.id, editInput(itemsA[0].id, 130, { allocatedQty: 120, extraReason: "x" }))
    ok(!raiseAlloc.success && raiseAlloc.error.includes("잔여"), "충당수량을 수주수량 초과로 올리는 수정 거부")
    const back = await pp.updatePlan(planA.id, editInput(itemsA[0].id, 100))
    ok(back.success && (await prisma.productionPlanItem.findUniqueOrThrow({ where: { id: itemsA[0].id } })).productionKind === "ORDER", "여유를 없애면 다시 수주생산으로 분류되고 사유가 지워짐")

    // 작업지시 연결 후 수량 축소 불가
    const wo = await prisma.workOrder.create({ data: { tenantId, siteId: h.siteId, itemId: fg.id, bomId: bom.id, routingId: routing.id, orderNo: `WO-A-${h.suffix}`.slice(0, 60), plannedQty: 100, productionPlanItemId: itemsA[0].id } })
    const woOp = await prisma.workOrderOperation.create({ data: { workOrderId: wo.id, routingOperationId: routing.operations[0].id, seq: 10, plannedQty: 100 } })
    const shrink = await pp.updatePlan(planA.id, editInput(itemsA[0].id, 100, { allocatedQty: 80, extraReason: "축소" }))
    ok(shrink.success, "충당수량 축소(80)는 작업지시 수량(100) 이내에서 허용(계획 100 유지, 여유 20)")
    const belowWo = await pp.updatePlan(planA.id, { ...editInput(itemsA[0].id, 90, { allocatedQty: 80, extraReason: "축소" }) })
    ok(!belowWo.success && belowWo.error.includes("작업지시"), "작업지시 수량 아래로 계획수량 축소 거부")
    const removeLinked = await pp.updatePlan(planA.id, { ...editInput(itemsA[0].id, 100), items: [{ itemId: other.id, plannedQty: 3 }] })
    ok(!removeLinked.success && removeLinked.error.includes("작업지시"), "작업지시가 연결된 계획 품목 삭제 거부")
    await pp.updatePlan(planA.id, editInput(itemsA[0].id, 100, { allocatedQty: 100 }))

    // ── 진행률 vs 충당률 (불량·폐기 제외) ──
    const perms = { canReadProductionPlan: true, canReadWorkOrder: true, canReadShipment: true }
    await prisma.productionResult.create({ data: { workOrderOperationId: woOp.id, goodQty: 80, defectQty: 20, startedAt: new Date() } })
    const progA = await progressModule.getSalesOrderProgressForTenant({ salesOrderId: orderA.id, tenantId, permissions: perms })
    const rowA = progA!.items[0]
    ok(rowA.producedQty === 80 && Math.abs(rowA.productionProgressRate - 0.8) < 1e-9 && Math.abs(rowA.fulfillmentRate - 0.8) < 1e-9, "양품 80/불량 20: 진행률·충당률 80% (불량 제외)")
    ok(rowA.productionStatus === "IN_PROGRESS", "충당 완료가 수주수량 미만이면 생산중")
    await prisma.productionResult.create({ data: { workOrderOperationId: woOp.id, goodQty: 20, defectQty: 0, startedAt: new Date() } })
    const progA2 = (await progressModule.getSalesOrderProgressForTenant({ salesOrderId: orderA.id, tenantId, permissions: perms }))!.items[0]
    ok(progA2.fulfillmentRate === 1 && progA2.productionStatus === "COMPLETED" && progA2.shippedQty === 0, "충당 100% 면 생산완료이지만 출하는 0 (출하완료와 분리)")

    // 수주+여유: 계획 120 전량 생산 → 충당률 100% 를 넘지 않고, 여유 20 은 충당에 안 들어감
    const woC = await prisma.workOrder.create({ data: { tenantId, siteId: h.siteId, itemId: fg.id, bomId: bom.id, routingId: routing.id, orderNo: `WO-C-${h.suffix}`.slice(0, 60), plannedQty: 120, productionPlanItemId: itemsC[0].id } })
    const woOpC = await prisma.workOrderOperation.create({ data: { workOrderId: woC.id, routingOperationId: routing.operations[0].id, seq: 10, plannedQty: 120 } })
    await prisma.productionResult.create({ data: { workOrderOperationId: woOpC.id, goodQty: 120, defectQty: 5, startedAt: new Date() } })
    const rowC = (await progressModule.getSalesOrderProgressForTenant({ salesOrderId: orderC.id, tenantId, permissions: perms }))!.items[0]
    ok(rowC.fulfillmentRate === 1 && rowC.allocatedCompletedQty === 100 && rowC.productionProgressRate === 1 && rowC.extraQty === 20, "수주+여유 120 생산: 충당률 100%(여유 20 제외), 진행률 100%")

    // 재고생산 산출은 어떤 수주 충당률에도 들어가지 않음
    const woS = await prisma.workOrder.create({ data: { tenantId, siteId: h.siteId, itemId: fg.id, bomId: bom.id, routingId: routing.id, orderNo: `WO-S-${h.suffix}`.slice(0, 60), plannedQty: 50, productionPlanItemId: stockItem.id } })
    const woOpS = await prisma.workOrderOperation.create({ data: { workOrderId: woS.id, routingOperationId: routing.operations[0].id, seq: 10, plannedQty: 50 } })
    await prisma.productionResult.create({ data: { workOrderOperationId: woOpS.id, goodQty: 50, startedAt: new Date() } })
    const rowE = (await progressModule.getSalesOrderProgressForTenant({ salesOrderId: orderE.id, tenantId, permissions: perms }))!.items[0]
    ok(rowE.producedQty === 0 && rowE.fulfillmentRate === 0, "재고생산 산출(50)은 다른 수주 충당률에 반영되지 않음")

    // 다중 계획: 두 계획의 산출이 한 수주에 합산되고 중복 집계되지 않음
    const itemsB = await planItemsOf(orderB.items[0].id)
    for (const planItem of itemsB) {
      const w = await prisma.workOrder.create({ data: { tenantId, siteId: h.siteId, itemId: fg.id, bomId: bom.id, routingId: routing.id, orderNo: `WO-B${Number(planItem.plannedQty)}-${h.suffix}`.slice(0, 60), plannedQty: planItem.plannedQty, productionPlanItemId: planItem.id } })
      const o = await prisma.workOrderOperation.create({ data: { workOrderId: w.id, routingOperationId: routing.operations[0].id, seq: 10, plannedQty: planItem.plannedQty } })
      await prisma.productionResult.create({ data: { workOrderOperationId: o.id, goodQty: planItem.plannedQty, startedAt: new Date() } })
    }
    const rowB = (await progressModule.getSalesOrderProgressForTenant({ salesOrderId: orderB.id, tenantId, permissions: perms }))!.items[0]
    ok(rowB.producedQty === 100 && rowB.fulfillmentRate === 1 && rowB.allocatedPlanQty === 100, "다중 계획(40+60) 합산: 충당률 100%, 이중 집계 없음")

    // ── 계획 취소 시 충당 복구 ──
    const eItems = await planItemsOf(orderE.items[0].id)
    await pp.cancelProductionPlan(eItems[0].planId, "테스트 취소")
    const afterCancel = (await progressModule.getSalesOrderProgressForTenant({ salesOrderId: orderE.id, tenantId, permissions: perms }))!.items[0]
    ok(afterCancel.allocatedPlanQty === 0 && afterCancel.plannedQty === 0, "취소된 계획은 충당·계획 수량에서 제외")
    const reRequest = await request(orderE, 100)
    ok(reRequest.ok, "계획 취소 후 다시 의뢰 가능(충당 복구)")

    // ── 미분류 기존 데이터(kind null) 보호 ──
    const orderF = await newOrder(100)
    const legacyPlan = await prisma.productionPlan.create({ data: { tenantId, siteId: h.siteId, planNo: `LEG-${h.suffix}`.slice(0, 60), planType: "DAILY", startDate: new Date(), endDate: new Date(), status: "CONFIRMED", items: { create: [{ itemId: fg.id, plannedQty: 150, salesOrderItemId: orderF.items[0].id }] } }, include: { items: true } })
    const legacyReq = await request(orderF, 1)
    ok(!legacyReq.ok, "미분류 초과 계획이 있는 수주는 추가 의뢰 불가")
    const legacyGrow = await pp.updatePlan(legacyPlan.id, { siteId: h.siteId, planNo: legacyPlan.planNo, planType: "DAILY", startDate: "2026-11-24", endDate: "2026-11-25", status: "CONFIRMED", items: [{ productionPlanItemId: legacyPlan.items[0].id, salesOrderItemId: orderF.items[0].id, itemId: fg.id, plannedQty: 160 }] })
    ok(!legacyGrow.success && legacyGrow.error.includes("미분류"), "미분류 기존 계획은 수량을 늘릴 수 없음")
    const legacyShrink = await pp.updatePlan(legacyPlan.id, { siteId: h.siteId, planNo: legacyPlan.planNo, planType: "DAILY", startDate: "2026-11-24", endDate: "2026-11-25", status: "CONFIRMED", items: [{ productionPlanItemId: legacyPlan.items[0].id, salesOrderItemId: orderF.items[0].id, itemId: fg.id, plannedQty: 100 }] })
    ok(legacyShrink.success && (await prisma.productionPlanItem.findUniqueOrThrow({ where: { id: legacyPlan.items[0].id } })).productionKind === null, "미분류 기존 계획은 줄이는 것은 가능하고 임의로 분류하지 않음")

    // DB 제약
    let checkError = ""
    try { await prisma.$executeRawUnsafe(`UPDATE "ProductionPlanItem" SET "allocatedQty" = 5 WHERE "id" = '${stockItem.id}'`) } catch (e) { checkError = e instanceof Error ? e.message : String(e) }
    ok(/check|consistency/i.test(checkError), "DB 제약: 재고생산 행에 충당수량을 넣을 수 없음")

    console.log(`\nproduction quantity flow: ${passed} PASS`)
  } finally {
    await prisma.productionResult.deleteMany({ where: { workOrderOperation: { workOrder: { tenantId } } } }).catch(() => undefined)
    await prisma.workOrderOperation.deleteMany({ where: { workOrder: { tenantId } } }).catch(() => undefined)
    await prisma.workOrder.deleteMany({ where: { tenantId } }).catch(() => undefined)
    await prisma.productionPlanItem.deleteMany({ where: { plan: { tenantId } } }).catch(() => undefined)
    await prisma.productionPlan.deleteMany({ where: { tenantId } }).catch(() => undefined)
    await prisma.quotationItem.deleteMany({ where: { quotation: { tenantId } } }).catch(() => undefined)
    await prisma.quotation.deleteMany({ where: { tenantId } }).catch(() => undefined)
    await prisma.salesOrderItem.deleteMany({ where: { salesOrder: { tenantId } } }).catch(() => undefined)
    await prisma.salesOrder.deleteMany({ where: { tenantId } }).catch(() => undefined)
    await prisma.routingOperation.deleteMany({ where: { routing: { tenantId } } }).catch(() => undefined)
    await prisma.routing.deleteMany({ where: { tenantId } }).catch(() => undefined)
    await prisma.workCenter.deleteMany({ where: { site: { tenantId } } }).catch(() => undefined)
    await prisma.bOM.deleteMany({ where: { tenantId } }).catch(() => undefined)
    await prisma.businessPartner.deleteMany({ where: { tenantId } }).catch(() => undefined)
    await prisma.item.deleteMany({ where: { tenantId } }).catch(() => undefined)
    await cleanupHarness(h)
    await prisma.$disconnect()
  }
}
main().catch((e) => { console.error(e); process.exit(1) })
