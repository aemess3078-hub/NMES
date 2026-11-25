/**
 * R-1 보충생산 / P3-1 재작업 회복 양품 충당 테스트 (실제 로컬 PostgreSQL *_test)
 * 수주 100 → 계획 100 → POP(양품 85 / 불량 5 / 재작업 10) → 재작업 종결(복귀 8 / 폐기 2) → 부족 7 → 보충생산 7 → 완료 → 충당 100%
 */
import assert from "node:assert/strict"
import { cleanupHarness, loginAs, prisma, seedHarness } from "./helpers/action-test-harness"

let pass = 0
function ok(value: unknown, label: string) { assert.ok(value, label); pass += 1; console.log(`PASS ${label}`) }

const so = require("../src/lib/actions/sales-order.actions") as typeof import("../src/lib/actions/sales-order.actions")
const pp = require("../src/lib/actions/production-plan.actions") as typeof import("../src/lib/actions/production-plan.actions")
const rep = require("../src/lib/actions/replenishment.actions") as typeof import("../src/lib/actions/replenishment.actions")
const pop = require("../src/lib/actions/pop.actions") as typeof import("../src/lib/actions/pop.actions")
const prog = require("../src/lib/actions/process-progress.actions") as typeof import("../src/lib/actions/process-progress.actions")
const progressModule = require("../src/lib/sales-order-progress.server") as typeof import("../src/lib/sales-order-progress.server")
const wipQty = require("../src/lib/production-wip-quantity") as typeof import("../src/lib/production-wip-quantity")
const model = require("../src/lib/production-quantity-model") as typeof import("../src/lib/production-quantity-model")

const N = (v: unknown) => Number(v)
const perms = { canReadProductionPlan: true, canReadWorkOrder: true, canReadShipment: true }

async function main() {
  // ── 순수 규칙 ──
  {
    const base = { kind: "ORDER" as const, salesOrderItemId: "x", cancelled: false }
    const sf = (planned: number, allocated: number, scrapped: number) => N(model.unrecoveredShortfall({ ...base, plannedQty: planned, allocatedQty: allocated, scrappedQty: scrapped })) / 1e6
    ok(sf(100, 100, 7) === 7, "폐기 7 / 여유 0 → 부족 7")
    ok(sf(120, 100, 15) === 0, "폐기 15 가 여유 20 안에서 흡수되면 부족 0(여유로 회복 가능한 수량을 중복 부족으로 보지 않음)")
    ok(sf(120, 100, 25) === 5, "폐기 25 / 여유 20 → 부족 5")
    ok(sf(100, 100, 500) === 100, "부족은 충당수량을 넘지 않음")
    const fin = wipQty.computeWorkOrderFinalGoodQty(
      [{ id: "o1", seq: 10, productionResults: [{ goodQty: 100 }] }, { id: "o2", seq: 20, productionResults: [{ goodQty: 85 }] }],
      [
        { id: "r", qty: 93, status: "COMPLETED", parentWipUnitId: null, sourceProductionResultId: null, workOrderOperationId: "o2", movements: [] },
        { id: "c1", qty: 5, status: "SCRAPPED", parentWipUnitId: "r", sourceProductionResultId: "res", workOrderOperationId: "o2", movements: [] },
        { id: "c2", qty: 10, status: "COMPLETED", parentWipUnitId: "r", sourceProductionResultId: "res", workOrderOperationId: "o2", movements: [{ movementType: "SCRAP", sourceType: "ReworkCompletion", qty: 2 }] },
      ],
    )
    ok(fin === 93, "최종 양품은 완료 root 수량(정상 85 + 재작업 회복 8 = 93)이며 이중 집계하지 않음")
    ok(wipQty.computeWorkOrderScrappedQty([
      { id: "c1", qty: 5, status: "SCRAPPED", parentWipUnitId: "r", sourceProductionResultId: "res", workOrderOperationId: "o2", movements: [] },
      { id: "c2", qty: 10, status: "COMPLETED", parentWipUnitId: "r", sourceProductionResultId: "res", workOrderOperationId: "o2", movements: [{ movementType: "SCRAP", sourceType: "ReworkCompletion", qty: 2 }] },
      { id: "c3", qty: 4, status: "REWORK", parentWipUnitId: "r", sourceProductionResultId: "res", workOrderOperationId: "o2", movements: [] },
    ]) === 7, "폐기 확정 = 불량 5 + 재작업 폐기 2 (진행 중 재작업 4 는 제외)")
  }

  const h = await seedHarness("rp")
  const tenantId = h.tenantId
  try {
    loginAs(h.users.OWNER)
    const customer = await prisma.businessPartner.create({ data: { tenantId, code: "C1", name: "cust", partnerType: "CUSTOMER" } })
    const fg = await prisma.item.create({ data: { tenantId, code: "FG-R", name: "fg", itemType: "FINISHED", uom: "EA" } })
    const bom = await prisma.bOM.create({ data: { tenantId, itemId: fg.id, version: "1", status: "ACTIVE" } })
    const wc = await prisma.workCenter.create({ data: { siteId: h.siteId, code: "WC", name: "wc", kind: "ASSEMBLY" } })
    const routing = await prisma.routing.create({ data: { tenantId, code: "RT", name: "RT", version: "1", status: "ACTIVE", scope: "COMMON" } })
    const rops = await Promise.all([10, 20].map((seq) => prisma.routingOperation.create({ data: { routingId: routing.id, seq, operationCode: `OP${seq}`, name: `OP${seq}`, workCenterId: wc.id, standardTime: 1 } })))
    const code = await prisma.defectCode.create({ data: { tenantId, code: "D1", name: "불량", defectCategory: "VISUAL" } })
    let woSeq = 0

    const newOrder = async (qty: number) => {
      const created = await so.createSalesOrder(tenantId, h.siteId, { customerId: customer.id, orderDate: new Date(), deliveryDate: new Date(Date.now() + 86400000), status: "CONFIRMED", items: [{ itemId: fg.id, qty }] })
      return prisma.salesOrder.findUniqueOrThrow({ where: { id: created.id }, include: { items: true } })
    }
    const planFor = async (order: Awaited<ReturnType<typeof newOrder>>, qty: number, extra?: { extraQty: number; extraReason: string }) => {
      const r = await so.requestProductionFromSalesOrder(order.id, [{ salesOrderItemId: order.items[0].id, itemId: fg.id, qty, ...extra }], tenantId, h.siteId)
      assert.ok(r.ok, r.error)
      return prisma.productionPlanItem.findFirstOrThrow({ where: { salesOrderItemId: order.items[0].id, replenishOfPlanItemId: null }, orderBy: { id: "asc" } })
    }
    // 자재출고 완료 상태(root WIP WAITING)의 작업지시
    const mkWo = async (planItemId: string, planned: number) => {
      const wo = await prisma.workOrder.create({ data: { tenantId, siteId: h.siteId, itemId: fg.id, bomId: bom.id, routingId: routing.id, orderNo: `WO-R${++woSeq}`, manufacturingNo: `MFG-R${woSeq}`, plannedQty: planned, status: "RELEASED", productionPlanItemId: planItemId } })
      const ops = []
      for (const r of rops) ops.push(await prisma.workOrderOperation.create({ data: { workOrderId: wo.id, routingOperationId: r.id, seq: r.seq, plannedQty: planned } }))
      const root = await prisma.wipUnit.create({ data: { tenantId, siteId: h.siteId, workOrderId: wo.id, workOrderOperationId: ops[0].id, itemId: fg.id, qty: planned, status: "WAITING", manufacturingNo: wo.manufacturingNo } })
      await prisma.wipMovement.create({ data: { tenantId, wipUnitId: root.id, movementType: "CREATED", qty: planned } })
      return { wo, ops, root }
    }
    const popRun = async (opId: string, good: number, defect = 0, rework = 0) => {
      const s = await pop.startOperation(opId)
      assert.equal(s.success, true, `start: ${s.error}`)
      return pop.submitProductionResult({ workOrderOperationId: opId, goodQty: good, defectQty: defect, reworkQty: rework, defectDetails: defect > 0 ? [{ defectCodeId: code.id, qty: defect }] : [] } as never)
    }
    const row = async (orderId: string) => (await progressModule.getSalesOrderProgressForTenant({ salesOrderId: orderId, tenantId, permissions: perms }))!.items[0]
    const candidates = async (orderId: string) => {
      const r = await rep.getReplenishmentCandidates(orderId)
      assert.ok(r.success)
      return r.success ? r.data : []
    }

    // ═══ 시나리오 1: 수주 100 / 계획 100 / 양품 85·불량 5·재작업 10 ═══
    const order = await newOrder(100)
    const original = await planFor(order, 100)
    const w1 = await mkWo(original.id, 100)
    ok((await popRun(w1.ops[0].id, 100)).success, "1공정 양품 100")
    const second = await popRun(w1.ops[1].id, 85, 5, 10)
    ok(second.success, `2공정(최종) 양품 85 / 불량 5(표준 없음) / 재작업 10: ${second.error ?? "ok"}`)
    const inspection = await prisma.qualityInspection.findFirstOrThrow({ where: { workOrderOperationId: w1.ops[1].id }, include: { defectRecords: true } })
    ok(inspection.inspectionSpecId === null && inspection.defectRecords.length === 1, "불량은 검사표준 없이 기록됨")

    let r1 = await row(order.id)
    ok(r1.producedQty === 85 && Math.abs(r1.fulfillmentRate - 0.85) < 1e-9, "진행: 최종 양품 85 → 충당률 85%")
    let c = await candidates(order.id)
    ok(c.length === 1 && c[0].scrappedQty === 5 && c[0].shortfallQty === 5 && c[0].outstandingQty === 5, "폐기 확정 5 만 부족(재작업 진행 10 은 제외): 보충 가능 5")
    const early = await rep.requestReplenishmentProduction(order.id, [{ planItemId: original.id, qty: 6, reason: "x" }], h.siteId)
    ok(!early.success && early.error.includes("보충 가능"), `재작업 진행 중인 수량까지 포함한 보충(6) 차단: ${!early.success && early.error}`)
    const noReason = await rep.requestReplenishmentProduction(order.id, [{ planItemId: original.id, qty: 1, reason: "  " }], h.siteId)
    ok(!noReason.success && noReason.error.includes("사유"), "보충생산 사유 필수")
    const normalReq = await so.requestProductionFromSalesOrder(order.id, [{ salesOrderItemId: order.items[0].id, itemId: fg.id, qty: 1 }], tenantId, h.siteId)
    ok(!normalReq.ok, `부족분은 보충생산 몫이라 일반 생산의뢰로는 가져갈 수 없음: ${normalReq.error}`)

    // ── 재작업 종결: 복귀 8 / 폐기 2 ──
    const reworkRow = (await (require("../src/lib/actions/process-progress.internal") as typeof import("../src/lib/actions/process-progress.internal")).getReworkPendingList(tenantId)).find((x) => x.workOrderOperationId === w1.ops[1].id)
    ok(!!reworkRow && reworkRow.canComplete, "재작업 대상 10 이 재작업 목록에 표시됨")
    const dup = await Promise.all([
      prog.completeRework({ reworkWipUnitId: reworkRow!.id, mergedQty: 8, scrapQty: 2 }),
      prog.completeRework({ reworkWipUnitId: reworkRow!.id, mergedQty: 8, scrapQty: 2 }),
    ])
    ok(dup.filter((d) => d.ok).length === 1, "동시 재작업 완료 요청 2건 중 1건만 성공(중복 처리 방지)")
    const rootAfter = await prisma.wipUnit.findUniqueOrThrow({ where: { id: w1.root.id } })
    ok(N(rootAfter.qty) === 93, "재작업 양품 8 이 완료 root 에 복귀(85 → 93)")
    r1 = await row(order.id)
    ok(r1.producedQty === 93 && Math.abs(r1.fulfillmentRate - 0.93) < 1e-9, "회복 양품 반영: 최종 양품 93 → 충당률 93% (이중 집계 없음)")
    c = await candidates(order.id)
    ok(c[0].scrappedQty === 7 && c[0].outstandingQty === 7, "폐기 확정 7(불량 5 + 재작업 폐기 2) → 보충 가능 7")

    // ── 동시 보충생산 요청: 같은 부족수량 중복 할당 방지 ──
    const reqs = await Promise.all([1, 2, 3].map((i) => rep.requestReplenishmentProduction(order.id, [{ planItemId: original.id, qty: 7, reason: `폐기 보충 ${i}` }], h.siteId, { requestId: `rep-req-${h.suffix}-${i}`.replace(/[^A-Za-z0-9_-]/g, "") })))
    ok(reqs.filter((r) => r.success).length === 1, `동시 보충생산 3건 중 1건만 성공 (${reqs.filter((r) => r.success).length})`)
    const supp = await prisma.productionPlanItem.findFirstOrThrow({ where: { replenishOfPlanItemId: original.id }, include: { plan: true } })
    ok(supp.productionKind === "ORDER" && N(supp.allocatedQty) === 7 && N(supp.plannedQty) === 7 && supp.plan.status === "CONFIRMED" && !!supp.replenishReason, "보충 계획: 수주생산(ORDER) 7, 확정, 사유·원본 연결 저장")
    const origAfter = await prisma.productionPlanItem.findUniqueOrThrow({ where: { id: original.id } })
    ok(N(origAfter.plannedQty) === 100 && N(origAfter.allocatedQty) === 100 && origAfter.productionKind === "ORDER", "최초 생산계획·충당수량 이력은 수정되지 않음")
    ok(N((await prisma.salesOrderItem.findUniqueOrThrow({ where: { id: order.items[0].id } })).qty) === 100, "수주수량은 늘리지 않음")
    c = await candidates(order.id)
    ok(c.find((x) => x.planItemId === original.id)!.outstandingQty === 0 && c.find((x) => x.planItemId === original.id)!.requestedQty === 7, "이미 요청한 보충 7 은 중복 반영되지 않음(보충 가능 0)")
    const more = await rep.requestReplenishmentProduction(order.id, [{ planItemId: original.id, qty: 1, reason: "또" }], h.siteId)
    ok(!more.success, "추가 보충 요청 차단")
    const replayId = `rep-replay-${h.suffix}`.replace(/[^A-Za-z0-9_-]/g, "")
    void replayId

    // ── 취소된 계획 보호 / 수정 규칙 ──
    const cancelOriginal = await pp.cancelProductionPlan(original.planId, "테스트").then(() => "", (e: Error) => e.message)
    ok(cancelOriginal.includes("보충생산"), "보충생산 계획이 연결된 원본 계획은 취소할 수 없음")
    const suppPlanId = supp.planId
    const editUp = await pp.updatePlan(suppPlanId, { siteId: h.siteId, planNo: supp.plan.planNo, planType: "DAILY", startDate: "2026-11-25", endDate: "2026-11-26", status: "CONFIRMED", items: [{ productionPlanItemId: supp.id, salesOrderItemId: supp.salesOrderItemId, itemId: fg.id, plannedQty: 9 }] })
    ok(!editUp.success && editUp.error.includes("보충"), `보충 가능 수량(7)을 넘는 수정 차단: ${!editUp.success && editUp.error}`)
    const editDown = await pp.updatePlan(suppPlanId, { siteId: h.siteId, planNo: supp.plan.planNo, planType: "DAILY", startDate: "2026-11-25", endDate: "2026-11-26", status: "CONFIRMED", items: [{ productionPlanItemId: supp.id, salesOrderItemId: supp.salesOrderItemId, itemId: fg.id, plannedQty: 6 }] })
    ok(editDown.success && N((await prisma.productionPlanItem.findUniqueOrThrow({ where: { id: supp.id } })).allocatedQty) === 6, "보충 수량을 6 으로 줄이면 충당도 6(여유 없음)")
    c = await candidates(order.id)
    ok(c.find((x) => x.planItemId === original.id)!.outstandingQty === 1, "줄어든 1 은 다시 보충 가능")
    const restore = await pp.updatePlan(suppPlanId, { siteId: h.siteId, planNo: supp.plan.planNo, planType: "DAILY", startDate: "2026-11-25", endDate: "2026-11-26", status: "CONFIRMED", items: [{ productionPlanItemId: supp.id, salesOrderItemId: supp.salesOrderItemId, itemId: fg.id, plannedQty: 7 }] })
    ok(restore.success, "보충 수량을 7 로 되돌림")

    // ── 보충생산 실행: 작업지시 → POP → 완료 ──
    const w2 = await mkWo(supp.id, 7)
    ok((await popRun(w2.ops[0].id, 7)).success && (await popRun(w2.ops[1].id, 7)).success, "보충 작업지시: 1·2공정 양품 7")
    const final = await row(order.id)
    ok(final.producedQty === 100 - 0 || final.allocatedCompletedQty === 100, `최종 충당 완료 100 (정상 93 + 보충 7) — 충당률 ${final.fulfillmentRate}`)
    ok(final.fulfillmentRate === 1 && final.fulfillmentRate <= 1, "수주 충당률 100%, 100% 를 넘지 않음")
    ok(final.allocatedPlanQty === 100 && final.unrecoveredShortfallQty === 7, "유효 충당 100(원본 93 + 보충 7), 회복 불가 부족 7 은 보충 계획이 채움")
    ok((await prisma.productionPlanItem.count({ where: { salesOrderItemId: order.items[0].id } })) === 2, "충당 계획 품목은 원본 + 보충 2건(이력 보존)")

    // ═══ 시나리오 2: 보충생산에서 다시 불량 → 추가 보충 / 취소 ═══
    const order2 = await newOrder(50)
    const orig2 = await planFor(order2, 50)
    const wA = await mkWo(orig2.id, 50)
    ok((await popRun(wA.ops[0].id, 50)).success && (await popRun(wA.ops[1].id, 44, 6)).success, "2번 수주: 양품 44 / 불량 6")
    const first2 = await rep.requestReplenishmentProduction(order2.id, [{ planItemId: orig2.id, qty: 6, reason: "불량 6 보충" }], h.siteId)
    ok(first2.success, "불량 6 보충생산 요청")
    const supp2 = await prisma.productionPlanItem.findFirstOrThrow({ where: { replenishOfPlanItemId: orig2.id }, include: { plan: true } })
    const wB = await mkWo(supp2.id, 6)
    ok((await popRun(wB.ops[0].id, 6)).success && (await popRun(wB.ops[1].id, 4, 2)).success, "보충 작업: 양품 4 / 불량 2(재실패)")
    let r2 = await row(order2.id)
    ok(Math.abs(r2.fulfillmentRate - 0.96) < 1e-9, "재실패 후 충당률 96% (44 + 4 = 48 / 50)")
    const c2 = await candidates(order2.id)
    const suppRow = c2.find((x) => x.planItemId === supp2.id)
    ok(!!suppRow && suppRow.outstandingQty === 2 && c2.find((x) => x.planItemId === orig2.id)!.outstandingQty === 0, "보충 계획의 재실패 2 만 추가 보충 가능(중복 없음)")
    const again = await rep.requestReplenishmentProduction(order2.id, [{ planItemId: supp2.id, qty: 2, reason: "재보충" }], h.siteId)
    ok(again.success, "보충의 보충(추가 보충생산) 요청 성공")
    const supp3 = await prisma.productionPlanItem.findFirstOrThrow({ where: { replenishOfPlanItemId: supp2.id }, include: { plan: true } })
    await pp.cancelProductionPlan(supp3.planId, "재보충 취소")
    ok((await candidates(order2.id)).find((x) => x.planItemId === supp2.id)!.outstandingQty === 2, "보충생산 계획 취소 → 보충 가능 수량 복구")
    const idemId = `rep-idem-${h.suffix}`.replace(/[^A-Za-z0-9_-]/g, "")
    const i1 = await rep.requestReplenishmentProduction(order2.id, [{ planItemId: supp2.id, qty: 2, reason: "재보충" }], h.siteId, { requestId: idemId })
    const i2 = await rep.requestReplenishmentProduction(order2.id, [{ planItemId: supp2.id, qty: 2, reason: "재보충" }], h.siteId, { requestId: idemId })
    ok(i1.success && i2.success && i2.success && i2.data.replayed && i1.success && i1.data.planNo === i2.data.planNo, "같은 requestId 재시도는 같은 보충 계획을 돌려줌(중복 생성 없음)")
    const conflict = await rep.requestReplenishmentProduction(order2.id, [{ planItemId: supp2.id, qty: 1, reason: "다른 내용" }], h.siteId, { requestId: idemId })
    ok(!conflict.success && conflict.error.includes("다른 내용"), "같은 requestId 에 다른 내용 거부")

    // ═══ 시나리오 3: 여유생산이 먼저 흡수 ═══
    const order3 = await newOrder(100)
    const orig3 = await planFor(order3, 100, { extraQty: 20, extraReason: "불량 대비" })
    const wC = await mkWo(orig3.id, 120)
    ok((await popRun(wC.ops[0].id, 120)).success && (await popRun(wC.ops[1].id, 105, 15)).success, "3번 수주: 계획 120(충당 100 + 여유 20) / 양품 105 / 불량 15")
    ok((await candidates(order3.id)).length === 0, "폐기 15 는 여유 20 이 흡수 → 보충 대상 없음")
    const r3 = await row(order3.id)
    ok(r3.fulfillmentRate === 1 && r3.producedQty === 105, "충당률 100%(여유분으로 회복), 100% 초과 없음")
    const blocked = await rep.requestReplenishmentProduction(order3.id, [{ planItemId: orig3.id, qty: 1, reason: "x" }], h.siteId)
    ok(!blocked.success, "여유로 회복된 수량은 보충생산 불가")

    console.log(`\nreplenishment flow: ${pass} PASS`)
  } finally {
    await cleanupHarness(h).catch(() => undefined)
    await prisma.$disconnect()
  }
}
main().catch((e) => { console.error(e); process.exit(1) })
