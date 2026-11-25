/**
 * Phase 3 통합 시나리오 (로컬 *_test DB 전용, 브라우저 검증 보조).
 * 수주 100(확정) → 생산계획 100 → 작업지시 → 자재출고 → POP(양품 85 / 재작업 10 / 불량 5)
 *  → 재작업 종결(양품 8 / 폐기 2) → 부족 7 → 보충생산 7 → 보충 작업지시·자재출고 → 양품 7 → 완제품 입고 → 출하.
 * 실제 서버 액션을 호출하고 단계별 수량을 JSON 으로 출력한다.
 *
 *   NMES_TEST_DB_CONFIRM=YES_LOCAL_TEST_DB DATABASE_URL=…/nmes_v2_ui_test npx ts-node scripts/p3-integration-scenario.ts <수주번호>
 */
import { prisma, setRawToken } from "./helpers/action-test-harness"

const { signAuthToken } = require("../src/lib/jwt") as typeof import("../src/lib/jwt")
const so = require("../src/lib/actions/sales-order.actions") as typeof import("../src/lib/actions/sales-order.actions")
const wo = require("../src/lib/actions/work-order.actions") as typeof import("../src/lib/actions/work-order.actions")
const mi = require("../src/lib/actions/material-issue.actions") as typeof import("../src/lib/actions/material-issue.actions")
const pop = require("../src/lib/actions/pop.actions") as typeof import("../src/lib/actions/pop.actions")
const pr = require("../src/lib/actions/process-progress.actions") as typeof import("../src/lib/actions/process-progress.actions")
const rep = require("../src/lib/actions/replenishment.actions") as typeof import("../src/lib/actions/replenishment.actions")
const fg = require("../src/lib/actions/finished-goods.actions") as typeof import("../src/lib/actions/finished-goods.actions")
const sh = require("../src/lib/actions/shipment.actions") as typeof import("../src/lib/actions/shipment.actions")
const progress = require("../src/lib/sales-order-progress.server") as typeof import("../src/lib/sales-order-progress.server")

const TENANT = "tenant-ui-test"
const N = (v: unknown) => Number(v)
const log: Record<string, unknown> = {}
function must<T extends { ok?: boolean; success?: boolean; error?: string }>(r: T, label: string): T {
  const good = r.ok ?? r.success
  if (!good) throw new Error(`${label}: ${r.error}`)
  return r
}

async function main() {
  const orderNo = process.argv[2]
  const resume = process.argv[3] === "AFTER" ? { wo1: process.argv[4], wo2: process.argv[5] } : null
  if (!orderNo) throw new Error("수주번호 인자가 필요합니다")
  const owner = await prisma.userCredential.findFirstOrThrow({ where: { tenantId: TENANT, loginId: "test" } })
  const profile = await prisma.profile.findUniqueOrThrow({ where: { id: owner.profileId } })
  setRawToken(signAuthToken({ profileId: profile.id, tenantId: TENANT, loginId: "test", name: profile.name, role: "OWNER", mustChangePw: false }))

  const site = await prisma.site.findFirstOrThrow({ where: { tenantId: TENANT, code: "S1" } })
  const fgItem0 = await prisma.item.findFirstOrThrow({ where: { tenantId: TENANT, code: "FG-A" } })
  let orderRow = orderNo === "NEW" ? null : await prisma.salesOrder.findFirstOrThrow({ where: { tenantId: TENANT, orderNo }, include: { items: true } })
  if (!orderRow) {
    const cust = await prisma.businessPartner.findFirstOrThrow({ where: { tenantId: TENANT, partnerType: "CUSTOMER" } })
    const created = await so.createSalesOrder(TENANT, site.id, { customerId: cust.id, orderDate: new Date(), deliveryDate: new Date(Date.now() + 30 * 86400000), status: "CONFIRMED", items: [{ itemId: fgItem0.id, qty: 100 }] })
    orderRow = await prisma.salesOrder.findUniqueOrThrow({ where: { id: created.id }, include: { items: true } })
  }
  const order = orderRow
  const fgItem = await prisma.item.findFirstOrThrow({ where: { tenantId: TENANT, code: "FG-A" } })
  const bom = await prisma.bOM.findFirstOrThrow({ where: { tenantId: TENANT, itemId: fgItem.id }, include: { bomItems: true } })
  const routing = await prisma.routing.findFirstOrThrow({ where: { tenantId: TENANT, code: "RT-A" }, include: { operations: { orderBy: { seq: "asc" } } } })
  const wh = await prisma.warehouse.findFirstOrThrow({ where: { tenantId: TENANT, siteId: site.id } })
  let defectCode = await prisma.defectCode.findFirst({ where: { tenantId: TENANT } })
  if (!defectCode) defectCode = await prisma.defectCode.create({ data: { tenantId: TENANT, code: "D1", name: "외관불량", defectCategory: "VISUAL" } })
  if (resume) { await shipAndSummarize(order.id, order.items[0].id, fgItem.id, wh.id, [resume.wo1, resume.wo2]); console.log("SCENARIO_RESULT " + JSON.stringify(log)); return }
  log.order = { orderNo: order.orderNo, qty: N(order.items[0].qty), status: order.status }

  // 1) 생산 요청 → 계획 100
  must(await so.requestProductionFromSalesOrder(order.id, [{ salesOrderItemId: order.items[0].id, itemId: fgItem.id, qty: 100 }], TENANT, site.id), "생산요청")
  const planItem = await prisma.productionPlanItem.findFirstOrThrow({ where: { salesOrderItemId: order.items[0].id, replenishOfPlanItemId: null }, orderBy: { id: "asc" } })
  log.plan = { plannedQty: N(planItem.plannedQty), allocatedQty: N(planItem.allocatedQty) }

  // 2) 작업지시(공정 포함) 생성·릴리스 + 자재출고
  async function makeAndIssue(planItemId: string, qty: number) {
    const orderNoWo = await wo.generateOrderNo(TENANT)
    const mfg = await wo.generateManufacturingNo(TENANT, fgItem.id)
    const created = await wo.createWorkOrder({
      siteId: site.id, itemId: fgItem.id, bomId: bom.id, routingId: routing.id, orderNo: orderNoWo, manufacturingNo: mfg, plannedQty: qty, status: "DRAFT",
      productionPlanItemId: planItemId, operations: routing.operations.map((o) => ({ routingOperationId: o.id, seq: o.seq, plannedQty: qty })),
    } as never, TENANT)
    const woRow = await prisma.workOrder.findFirstOrThrow({ where: { tenantId: TENANT, orderNo: orderNoWo } })
    void created
    must(await wo.releaseWorkOrder(woRow.id), "릴리스")
    // BOM 소요량 만큼 자재출고 (재고가 모자라면 시나리오용으로 채움)
    const items: Array<{ itemId: string; issueQty: number; warehouseId: string; lotId?: string | null }> = []
    for (const b of bom.bomItems) {
      const need = Math.ceil(N(b.qtyPer) * qty * (1 + N(b.scrapRate)))
      const bal = await prisma.inventoryBalance.findFirst({ where: { tenantId: TENANT, itemId: b.componentItemId, warehouseId: wh.id, lotId: null } })
      const lotItem = await prisma.item.findUniqueOrThrow({ where: { id: b.componentItemId } })
      if (lotItem.isLotTracked) {
        const lot = await prisma.lot.findFirstOrThrow({ where: { tenantId: TENANT, itemId: b.componentItemId, status: "ACTIVE" } })
        const lb = await prisma.inventoryBalance.findFirstOrThrow({ where: { tenantId: TENANT, itemId: b.componentItemId, lotId: lot.id, warehouseId: wh.id } })
        if (N(lb.qtyAvailable) < need) await prisma.inventoryBalance.update({ where: { id: lb.id }, data: { qtyOnHand: need + 50, qtyAvailable: need + 50 } })
        items.push({ itemId: b.componentItemId, issueQty: need, warehouseId: wh.id, lotId: lot.id })
      } else {
        if (bal && N(bal.qtyAvailable) < need) await prisma.inventoryBalance.update({ where: { id: bal.id }, data: { qtyOnHand: need + 50, qtyAvailable: need + 50 } })
        items.push({ itemId: b.componentItemId, issueQty: need, warehouseId: wh.id })
      }
    }
    must(await mi.issueMaterialsForWorkOrder({ workOrderId: woRow.id, siteId: site.id, warehouseId: wh.id, items } as never, TENANT), "자재출고")
    return prisma.workOrder.findUniqueOrThrow({ where: { id: woRow.id }, include: { operations: { orderBy: { seq: "asc" } } } })
  }
  const w1 = await makeAndIssue(planItem.id, 100)
  log.workOrder1 = { orderNo: w1.orderNo, manufacturingNo: w1.manufacturingNo, plannedQty: N(w1.plannedQty) }

  // 3) POP: 1공정 100, 2공정 양품 85 / 불량 5 / 재작업 10
  const run = async (opId: string, good: number, defect = 0, rework = 0) => {
    must(await pop.startOperation(opId), "작업시작")
    return must(await pop.submitProductionResult({ workOrderOperationId: opId, goodQty: good, defectQty: defect, reworkQty: rework, defectDetails: defect > 0 ? [{ defectCodeId: defectCode!.id, qty: defect }] : [] } as never), "실적등록")
  }
  await run(w1.operations[0].id, 100)
  await run(w1.operations[1].id, 85, 5, 10)
  const reworkUnit = await prisma.wipUnit.findFirstOrThrow({ where: { workOrderId: w1.id, status: "REWORK" } })
  log.afterPop = { reworkUnitQty: N(reworkUnit.qty), scrapped: (await prisma.wipUnit.aggregate({ where: { workOrderId: w1.id, status: "SCRAPPED" }, _sum: { qty: true } }))._sum.qty }

  // 4) 재작업 종결: 양품 8 / 폐기 2
  must(await pr.completeRework({ reworkWipUnitId: reworkUnit.id, mergedQty: 8, scrapQty: 2 }), "재작업종결")
  const progressNow = async () => (await progress.getSalesOrderProgressForTenant({ salesOrderId: order.id, tenantId: TENANT, permissions: {} as never }))
  log.afterRework = { finalGoodRootQty: (await prisma.wipUnit.aggregate({ where: { workOrderId: w1.id, parentWipUnitId: null, status: "COMPLETED" }, _sum: { qty: true } }))._sum.qty }

  // 5) 부족 계산 → 보충생산 7
  const cand = await rep.getReplenishmentCandidates(order.id)
  log.candidates = cand.success ? cand.data : cand
  const first = cand.success ? cand.data[0] : null
  if (!first) throw new Error("보충 후보 없음")
  const shortage = N((first as { shortageQty?: number }).shortageQty ?? (first as { outstandingQty?: number }).outstandingQty)
  must(await rep.requestReplenishmentProduction(order.id, [{ planItemId: planItem.id, qty: shortage, reason: "재작업 후 폐기로 부족한 수량 보충" }], site.id), "보충요청")
  const supp = await prisma.productionPlanItem.findFirstOrThrow({ where: { replenishOfPlanItemId: planItem.id } })
  log.replenishment = { shortageRequested: shortage, plannedQty: N(supp.plannedQty), allocatedQty: N(supp.allocatedQty), kind: supp.productionKind, reason: supp.replenishReason }

  // 6) 보충 작업지시·자재출고·POP 양품 → 완제품 입고
  const w2 = await makeAndIssue(supp.id, shortage)
  await run(w2.operations[0].id, shortage)
  await run(w2.operations[1].id, shortage)
  log.workOrder2 = { orderNo: w2.orderNo, manufacturingNo: w2.manufacturingNo, plannedQty: N(w2.plannedQty) }

  const rec = async (w: { id: string }, qty: number) =>
    must(await fg.createFinishedGoodsReceiptAction({ workOrderId: w.id, itemId: fgItem.id, siteId: site.id, warehouseId: wh.id, receiptQty: qty } as never), "완제품입고")
  const pend1 = (await (require("../src/lib/actions/finished-goods.internal") as typeof import("../src/lib/actions/finished-goods.internal")).getWorkOrdersForReceipt(TENANT)).find((r) => r.id === w1.id)
  const r1 = await rec(w1, pend1 ? N(pend1.pendingQty) : 93)
  const r2 = await rec(w2, shortage)
  log.receipts = { wo1: { qty: pend1 ? N(pend1.pendingQty) : 93, lotNo: r1.lotNo }, wo2: { qty: shortage, lotNo: r2.lotNo } }

  // 7) 출하 — 완제품 LOT(제조번호 기반)별로 선택해 출하
  await shipAndSummarize(order.id, order.items[0].id, fgItem.id, wh.id, [w1.id, w2.id])
}
async function shipAndSummarize(orderId: string, salesOrderItemId: string, itemId: string, warehouseId: string, woIds: string[]) {
  const p = await progress.getSalesOrderProgressForTenant({ salesOrderId: orderId, tenantId: TENANT, permissions: {} as never })
  log.progress = p ? p.items.map((i) => ({ orderedQty: i.orderedQty, producedQty: i.producedQty, fulfillmentRate: i.fulfillmentRate })) : null
  const receipts = await prisma.finishedGoodsReceipt.findMany({ where: { workOrderId: { in: woIds } }, include: { lot: true } })
  await sh.createShipment(TENANT, { salesOrderId: orderId, plannedDate: new Date(), warehouseId, items: receipts.map((r) => ({ salesOrderItemId, itemId, qty: N(r.receiptQty), lotId: r.lotId ?? undefined })) } as never)
  const shipment = await prisma.shipmentOrder.findFirstOrThrow({ where: { tenantId: TENANT, salesOrderId: orderId }, orderBy: { createdAt: "desc" } })
  log.shipment = { id: shipment.id, shipmentNo: shipment.shipmentNo, lots: receipts.map((r) => ({ lotNo: r.lot?.lotNo, qty: N(r.receiptQty) })) }
  await sh.confirmShipment(shipment.id)
  // 8) DB 최종 수치
  log.final = {
    salesOrder: await prisma.salesOrder.findUniqueOrThrow({ where: { id: orderId }, select: { status: true } }),
    item: await prisma.salesOrderItem.findFirstOrThrow({ where: { salesOrderId: orderId }, select: { qty: true, producedQty: true, shippedQty: true } }),
    wipScrapped: (await prisma.wipUnit.aggregate({ where: { workOrderId: { in: woIds }, status: "SCRAPPED" }, _sum: { qty: true } }))._sum.qty,
    fgReceiptTotal: (await prisma.finishedGoodsReceipt.aggregate({ where: { workOrderId: { in: woIds } }, _sum: { receiptQty: true } }))._sum.receiptQty,
  }
  console.log("SCENARIO_RESULT " + JSON.stringify(log))
}
main().then(() => prisma.$disconnect()).catch((e) => { console.error("SCENARIO_FAILED", e instanceof Error ? e.message : e, "\n", JSON.stringify(log)); process.exit(1) })
