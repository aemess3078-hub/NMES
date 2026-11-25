/**
 * Phase 4 브라우저 검증용 데이터 준비 (로컬 *_test DB 전용, 합성 데이터).
 *  - 같은 사업장의 두 번째 창고, 입고일이 다른 원자재 LOT 여러 개(FIFO 제안 확인용)
 *  - LOT 미관리 완제품에 일반 재고 + LOT 재고가 섞인 상태(자동 배정 출하 확인용)
 *  - 자재출고 대기(RELEASED) 작업지시 1건, 출하할 수주 1건
 *
 *   NMES_TEST_DB_CONFIRM=YES_LOCAL_TEST_DB DATABASE_URL=…/nmes_v2_ui_test JWT_SECRET=… npx ts-node scripts/p4-ui-setup.ts
 */
import { prisma, setRawToken } from "./helpers/action-test-harness"

const { signAuthToken } = require("../src/lib/jwt") as typeof import("../src/lib/jwt")
const so = require("../src/lib/actions/sales-order.actions") as typeof import("../src/lib/actions/sales-order.actions")
const wo = require("../src/lib/actions/work-order.actions") as typeof import("../src/lib/actions/work-order.actions")

const TENANT = "tenant-ui-test"
const day = (n: number) => new Date(Date.now() - n * 86400000)

async function main() {
  const cred = await prisma.userCredential.findFirstOrThrow({ where: { tenantId: TENANT, loginId: "test" } })
  const profile = await prisma.profile.findUniqueOrThrow({ where: { id: cred.profileId } })
  setRawToken(signAuthToken({ profileId: profile.id, tenantId: TENANT, loginId: "test", name: profile.name, role: "OWNER", mustChangePw: false }))
  const site = await prisma.site.findFirstOrThrow({ where: { tenantId: TENANT, code: "S1" } })
  const wh1 = await prisma.warehouse.findFirstOrThrow({ where: { tenantId: TENANT, siteId: site.id }, orderBy: { code: "asc" } })
  const wh2 = (await prisma.warehouse.findFirst({ where: { tenantId: TENANT, code: "WH2" } })) ?? (await prisma.warehouse.create({ data: { tenantId: TENANT, siteId: site.id, code: "WH2", name: "제2창고" } }))
  const rm = await prisma.item.findFirstOrThrow({ where: { tenantId: TENANT, code: "RM-A" } })
  const fg = await prisma.item.findFirstOrThrow({ where: { tenantId: TENANT, code: "FG-A" } })
  await prisma.item.update({ where: { id: fg.id }, data: { isLotTracked: false } })

  const mkLot = async (itemId: string, lotNo: string, qty: number, inboundDaysAgo: number) => {
    const lot = (await prisma.lot.findFirst({ where: { tenantId: TENANT, lotNo } })) ?? (await prisma.lot.create({ data: { tenantId: TENANT, itemId, lotNo } }))
    const bal = await prisma.inventoryBalance.findFirst({ where: { tenantId: TENANT, itemId, lotId: lot.id, warehouseId: wh1.id } })
    if (bal) await prisma.inventoryBalance.update({ where: { id: bal.id }, data: { qtyOnHand: qty, qtyAvailable: qty } })
    else await prisma.inventoryBalance.create({ data: { tenantId: TENANT, siteId: site.id, itemId, lotId: lot.id, warehouseId: wh1.id, qtyOnHand: qty, qtyAvailable: qty } })
    await prisma.inventoryTransaction.create({ data: { tenantId: TENANT, itemId, lotId: lot.id, toLocationId: wh1.id, txNo: `RCP-P4-${lotNo}-${Date.now()}`, txType: "RECEIPT", qty, txAt: day(inboundDaysAgo) } })
    return lot
  }
  await mkLot(rm.id, "LOT-P4-A", 40, 30)
  await mkLot(rm.id, "LOT-P4-B", 60, 20)
  await mkLot(rm.id, "LOT-P4-C", 90, 10)
  // 비LOT 완제품: 일반 재고 25(가장 오래됨) + LOT 재고 2개
  const general = await prisma.inventoryBalance.findFirst({ where: { tenantId: TENANT, itemId: fg.id, lotId: null, warehouseId: wh1.id } })
  if (general) await prisma.inventoryBalance.update({ where: { id: general.id }, data: { qtyOnHand: 25, qtyAvailable: 25 } })
  else await prisma.inventoryBalance.create({ data: { tenantId: TENANT, siteId: site.id, itemId: fg.id, lotId: null, warehouseId: wh1.id, qtyOnHand: 25, qtyAvailable: 25 } })
  await prisma.inventoryTransaction.create({ data: { tenantId: TENANT, itemId: fg.id, toLocationId: wh1.id, txNo: `RCP-P4-GEN-${Date.now()}`, txType: "RECEIPT", qty: 25, txAt: day(60) } })
  await mkLot(fg.id, "FG-P4-L1", 20, 15)
  await mkLot(fg.id, "FG-P4-L2", 30, 5)

  // 자재출고 대기 작업지시
  const bom = await prisma.bOM.findFirstOrThrow({ where: { tenantId: TENANT, itemId: fg.id }, include: { bomItems: true } })
  const routing = await prisma.routing.findFirstOrThrow({ where: { tenantId: TENANT, code: "RT-A" }, include: { operations: { orderBy: { seq: "asc" } } } })
  await wo.createWorkOrder({
    siteId: site.id, itemId: fg.id, bomId: bom.id, routingId: routing.id, orderNo: "AUTO", plannedQty: 100, status: "DRAFT", productionPlanItemId: null,
    operations: routing.operations.map((o) => ({ routingOperationId: o.id, seq: o.seq, plannedQty: 100 })),
  } as never, TENANT)
  const created = await prisma.workOrder.findFirstOrThrow({ where: { tenantId: TENANT, status: "DRAFT", itemId: fg.id }, orderBy: { createdAt: "desc" } })
  await wo.releaseWorkOrder(created.id)

  // 출하할 수주
  const customer = await prisma.businessPartner.findFirstOrThrow({ where: { tenantId: TENANT, partnerType: "CUSTOMER" } })
  const order = await so.createSalesOrder(TENANT, site.id, { customerId: customer.id, orderDate: new Date(), deliveryDate: new Date(Date.now() + 14 * 86400000), status: "CONFIRMED", items: [{ itemId: fg.id, qty: 60 }] })
  console.log("P4_SETUP", JSON.stringify({ workOrder: created.orderNo, salesOrder: order.orderNo, warehouses: [wh1.name, wh2.name] }))
}
main().then(() => prisma.$disconnect()).catch((e) => { console.error("P4_SETUP_FAILED", e instanceof Error ? e.message : e); process.exit(1) })
