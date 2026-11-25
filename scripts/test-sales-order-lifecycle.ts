/**
 * A-13 수주 상태 전이·취소·삭제 보호 테스트 (실제 로컬 PostgreSQL *_test)
 */
import assert from "node:assert/strict"
import { cleanupHarness, loginAs, prisma, seedHarness } from "./helpers/action-test-harness"

let passed = 0
function ok(value: unknown, label: string) { assert.ok(value, label); passed += 1; console.log(`PASS ${label}`) }

const so = require("../src/lib/actions/sales-order.actions") as typeof import("../src/lib/actions/sales-order.actions")
const shipment = require("../src/lib/actions/shipment.actions") as typeof import("../src/lib/actions/shipment.actions")

async function main() {
  const h = await seedHarness("so")
  const tenantId = h.tenantId
  try {
    loginAs(h.users.ADMIN)
    const customer = await prisma.businessPartner.create({ data: { tenantId, code: `C-${h.suffix}`.slice(0, 60), name: "cust", partnerType: "CUSTOMER" } })
    const fg = await prisma.item.create({ data: { tenantId, code: `FG-${h.suffix}`.slice(0, 60), name: "fg", itemType: "FINISHED" } })
    const warehouse = await prisma.warehouse.create({ data: { tenantId, siteId: h.siteId, code: "W1", name: "wh" } })
    const make = async (status: "DRAFT" | "CONFIRMED") => {
      const order = await so.createSalesOrder(tenantId, h.siteId, {
        customerId: customer.id, orderDate: new Date(), deliveryDate: new Date(Date.now() + 86400000), status,
        items: [{ itemId: fg.id, qty: 100 }],
      })
      return prisma.salesOrder.findUniqueOrThrow({ where: { id: order.id }, include: { items: true } })
    }
    const statusOf = async (id: string) => (await prisma.salesOrder.findUniqueOrThrow({ where: { id } })).status

    // 1) 후속 없음: 상태 변경·삭제
    const a = await make("CONFIRMED")
    const toDraft = await so.updateSalesOrder(a.id, { status: "DRAFT" })
    ok(toDraft.success && (await statusOf(a.id)) === "DRAFT", "후속 없는 확정 수주는 작성중으로 되돌릴 수 있음")
    ok((await so.updateSalesOrder(a.id, { status: "CONFIRMED" })).success, "작성중 → 확정")
    const delConfirmed = await so.deleteSalesOrder(a.id)
    ok(delConfirmed.success && (await prisma.salesOrder.count({ where: { id: a.id } })) === 0, "후속·참조 없는 확정 수주 삭제 가능(자동 확정 대응)")

    // 2) 허용되지 않은 전이
    const b = await make("CONFIRMED")
    const bad1 = await so.updateSalesOrder(b.id, { status: "SHIPPED" })
    ok(!bad1.success && bad1.error.includes("직접 변경할 수 없습니다"), `확정 → 출하완료 수동 변경 차단: ${!bad1.success && bad1.error}`)
    const bad2 = await so.updateSalesOrder(b.id, { status: "CLOSED" })
    ok(!bad2.success, "확정 → 종결 수동 변경 차단")
    ok((await statusOf(b.id)) === "CONFIRMED", "차단 시 상태 유지")

    // 3) 생산계획이 있는 수주
    const plan = await prisma.productionPlan.create({
      data: {
        tenantId, siteId: h.siteId, planNo: `PL-${h.suffix}`.slice(0, 60), planType: "DAILY", startDate: new Date(), endDate: new Date(), status: "CONFIRMED",
        items: { create: [{ itemId: fg.id, plannedQty: 100, salesOrderItemId: b.items[0].id }] },
      },
    })
    const cancelBlocked = await so.updateSalesOrder(b.id, { status: "CANCELLED" })
    ok(!cancelBlocked.success && cancelBlocked.error.includes("생산계획 1건"), `생산계획이 있으면 취소 차단: ${!cancelBlocked.success && cancelBlocked.error}`)
    const draftBlocked = await so.updateSalesOrder(b.id, { status: "DRAFT" })
    ok(!draftBlocked.success, "생산계획이 있으면 작성중 되돌리기 차단")
    const delBlocked = await so.deleteSalesOrder(b.id)
    ok(!delBlocked.success && delBlocked.error.includes("연결된"), "생산계획이 있으면 삭제 차단")
    ok((await prisma.salesOrderItem.count({ where: { salesOrderId: b.id } })) === 1, "삭제 차단 시 수주 품목 유지")

    // 출하 등록은 취소·작성중 수주에서 차단, 확정에서는 상태 검사를 통과(재고 부족으로 다른 사유 실패)
    const shipTry = await (async () => { try { await shipment.createShipment(tenantId, { salesOrderId: b.id, plannedDate: new Date(), warehouseId: warehouse.id, items: [{ salesOrderItemId: b.items[0].id, itemId: fg.id, qty: 1 }] }); return "" } catch (e) { return e instanceof Error ? e.message : String(e) } })()
    ok(!/확정된 수주만/.test(shipTry), `확정 수주는 출하 상태 검사를 통과 (${shipTry || "생성됨"})`)

    // 4) 계획 취소 후에는 수주 취소 가능, 삭제는 참조가 남아 계속 차단
    await prisma.productionPlan.update({ where: { id: plan.id }, data: { status: "CANCELLED" } })
    const cancelOk = await so.updateSalesOrder(b.id, { status: "CANCELLED" })
    ok(cancelOk.success && (await statusOf(b.id)) === "CANCELLED", "취소된 계획만 남으면 수주 취소 가능")
    const delRef = await so.deleteSalesOrder(b.id)
    ok(!delRef.success, "취소된 계획 참조가 남아 있으면 삭제 차단(취소 상태 유지)")

    // 5) 종결 상태는 수정·재활성화 불가
    const reopen = await so.updateSalesOrder(b.id, { status: "CONFIRMED" })
    ok(!reopen.success && reopen.error.includes("직접 변경할 수 없습니다"), "취소된 수주 재활성화 차단")
    const editCancelled = await so.updateSalesOrder(b.id, { note: "memo" })
    ok(!editCancelled.success && editCancelled.error.includes("수정할 수 없습니다"), "취소된 수주 내용 수정 차단")
    const shipCancelled = await (async () => { try { await shipment.createShipment(tenantId, { salesOrderId: b.id, plannedDate: new Date(), warehouseId: warehouse.id, items: [{ salesOrderItemId: b.items[0].id, itemId: fg.id, qty: 1 }] }); return "" } catch (e) { return e instanceof Error ? e.message : String(e) } })()
    ok(/확정된 수주만/.test(shipCancelled), "취소된 수주 출하 등록 차단")

    // 6) 생산 실적이 있는 수주
    const c = await make("CONFIRMED")
    await prisma.salesOrderItem.update({ where: { id: c.items[0].id }, data: { producedQty: 5 } })
    const cancelProduced = await so.updateSalesOrder(c.id, { status: "CANCELLED" })
    ok(!cancelProduced.success && cancelProduced.error.includes("실적"), "생산·출하 실적이 있으면 취소 차단")

    // 7) 프로젝트 연결 수주
    const d = await make("CONFIRMED")
    await prisma.projectOrder.create({ data: { tenantId, siteId: h.siteId, code: `PRJ-${h.suffix}`.slice(0, 60), name: "prj", customerId: customer.id, ownerId: h.users.ADMIN.profileId, salesOrderId: d.id } })
    const cancelProject = await so.updateSalesOrder(d.id, { status: "CANCELLED" })
    ok(!cancelProject.success && cancelProject.error.includes("프로젝트"), "프로젝트 수주 연결 시 취소 차단")
    ok(!(await so.deleteSalesOrder(d.id)).success, "프로젝트 수주 연결 시 삭제 차단")

    // 9) R-3: 후속 문서가 없는 확정 수주는 작성중으로 되돌리지 않고 품목(품목·수량·납기)을 직접 수정한다
    const fg2 = await prisma.item.create({ data: { tenantId, code: ('FG2-' + h.suffix).slice(0, 60), name: "fg2", itemType: "FINISHED" } })
    const r3 = await make("CONFIRMED")
    const newDue = new Date(Date.now() + 5 * 86400000)
    const edit1 = await so.updateSalesOrder(r3.id, { deliveryDate: newDue, items: [{ itemId: fg.id, qty: 120, deliveryDate: newDue }, { itemId: fg2.id, qty: 30 }] })
    const r3After = await prisma.salesOrder.findUniqueOrThrow({ where: { id: r3.id }, include: { items: true } })
    ok(edit1.success && r3After.status === "CONFIRMED", "R-3 후속 없는 확정 수주는 작성중 복귀 없이 품목 수정(상태 유지)")
    ok(r3After.items.length === 2 && r3After.items.some((i) => Number(i.qty) === 120) && r3After.items.some((i) => i.itemId === fg2.id && Number(i.qty) === 30), "R-3 품목·수량 변경 반영")
    ok(r3After.deliveryDate.getTime() === newDue.getTime(), "R-3 납기 변경 반영")
    const zeroQty = await so.updateSalesOrder(r3.id, { items: [{ itemId: fg.id, qty: 0 }] })
    ok(!zeroQty.success && zeroQty.error.includes("0보다"), "R-3 수량 0 이하 차단")
    const emptyItems = await so.updateSalesOrder(r3.id, { items: [] })
    ok(!emptyItems.success, "R-3 품목 없는 저장 차단")
    const badItem = await so.updateSalesOrder(r3.id, { items: [{ itemId: "no-such-item", qty: 1 }] })
    ok(!badItem.success, "R-3 없는 품목 차단")
    ok((await prisma.salesOrderItem.count({ where: { salesOrderId: r3.id } })) === 2, "R-3 검증 실패 시 기존 품목 유지(롤백)")
    const listRow = (await so.getSalesOrders(tenantId)).find((o) => o.id === r3.id)!
    ok(listRow.itemsEditable === true, "R-3 목록: 후속 없는 확정 수주는 itemsEditable")
    // 후속 문서(생산계획)가 생기면 기존 제한 유지: 품목 변경은 반영되지 않는다
    await prisma.productionPlan.create({
      data: { tenantId, siteId: h.siteId, planNo: ('PL3-' + h.suffix).slice(0, 60), planType: "DAILY", startDate: new Date(), endDate: new Date(), status: "CONFIRMED",
        items: { create: [{ itemId: fg.id, plannedQty: 120, salesOrderItemId: r3After.items.find((i) => i.itemId === fg.id)!.id }] } },
    })
    await so.updateSalesOrder(r3.id, { items: [{ itemId: fg.id, qty: 999 }] })
    const r3Locked = await prisma.salesOrderItem.findMany({ where: { salesOrderId: r3.id } })
    ok(r3Locked.length === 2 && r3Locked.every((i) => Number(i.qty) !== 999), "R-3 후속 문서가 있으면 품목은 수정되지 않음(기존 제한)")
    const listRow2 = (await so.getSalesOrders(tenantId)).find((o) => o.id === r3.id)!
    ok(listRow2.itemsEditable === false, "R-3 목록: 후속 있는 확정 수주는 itemsEditable=false")
    // 생산중 수주는 품목 수정 불가(범위 확장 없음)
    const r3b = await make("CONFIRMED")
    await prisma.salesOrder.update({ where: { id: r3b.id }, data: { status: "IN_PRODUCTION" } })
    await so.updateSalesOrder(r3b.id, { items: [{ itemId: fg.id, qty: 7 }] })
    ok((await prisma.salesOrderItem.findFirstOrThrow({ where: { salesOrderId: r3b.id } })).qty.toString() === "100", "R-3 생산중 수주 품목은 수정되지 않음")

    // 10) A-20: 수주 납기 변경 → 같은 납기였던 품목 납기만 함께 변경, 따로 정한 품목 납기는 유지
    const due1 = new Date(Date.now() + 10 * 86400000)
    const due2 = new Date(Date.now() + 20 * 86400000)
    const ownDue = new Date(Date.now() + 30 * 86400000)
    const a20 = await so.createSalesOrder(tenantId, h.siteId, { customerId: customer.id, orderDate: new Date(), deliveryDate: due1, status: "CONFIRMED", items: [{ itemId: fg.id, qty: 5, deliveryDate: due1 }, { itemId: fg2.id, qty: 5, deliveryDate: ownDue }] })
    const moved = await so.updateSalesOrder(a20.id, { deliveryDate: due2 })
    const a20Items = await prisma.salesOrderItem.findMany({ where: { salesOrderId: a20.id } })
    ok(moved.success && a20Items.find((i) => i.itemId === fg.id)!.deliveryDate!.getTime() === due2.getTime(), "A-20 수주 납기 변경 시 같은 납기였던 품목 납기도 함께 변경")
    ok(a20Items.find((i) => i.itemId === fg2.id)!.deliveryDate!.getTime() === ownDue.getTime(), "A-20 따로 정한 품목 납기는 유지")

    // 8) 동시 요청: 취소와 삭제
    const e = await make("CONFIRMED")
    const [r1, r2] = await Promise.all([so.updateSalesOrder(e.id, { status: "CANCELLED" }), so.deleteSalesOrder(e.id)])
    ok(r1.success !== undefined && r2.success !== undefined, "동시 취소/삭제가 교착 없이 끝남")
    const exists = await prisma.salesOrder.count({ where: { id: e.id } })
    ok(exists === 0 || (await statusOf(e.id)) === "CANCELLED", "동시 취소/삭제 결과가 일관됨")

    await prisma.projectOrder.deleteMany({ where: { tenantId } })
    await prisma.productionPlanItem.deleteMany({ where: { plan: { tenantId } } })
    await prisma.productionPlan.deleteMany({ where: { tenantId } })
    await prisma.shipmentItem.deleteMany({ where: { shipmentOrder: { tenantId } } })
    await prisma.shipmentOrder.deleteMany({ where: { tenantId } })
    await prisma.salesOrderItem.deleteMany({ where: { salesOrder: { tenantId } } })
    await prisma.salesOrder.deleteMany({ where: { tenantId } })
    await prisma.warehouse.deleteMany({ where: { tenantId } })
    await prisma.businessPartner.deleteMany({ where: { tenantId } })
    await prisma.item.deleteMany({ where: { tenantId } })
    console.log(`\nsales order lifecycle: ${passed} PASS`)
  } finally {
    await cleanupHarness(h)
    await prisma.$disconnect()
  }
}
main().catch((e) => { console.error(e); process.exit(1) })
