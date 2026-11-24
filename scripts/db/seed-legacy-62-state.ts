/**
 * 업그레이드 검증용 레거시 데이터 시드 (로컬 테스트 DB 전용, 62개 마이그레이션 상태의 DB 대상).
 *
 * 62개 마이그레이션만 적용된 DB 에는 ProductionPlanItem 의 보충생산 컬럼이 없다. Prisma 클라이언트(63 기준)의 create 는
 * 모든 컬럼을 되돌려 받으려 하므로 생산계획 품목만 raw INSERT 로 넣는다(레거시 컬럼만 지정).
 * 시나리오: 수주생산·재고생산·미분류(생산유형 NULL) 계획 품목, 작업지시, LOT, 제조번호가 있는 재공.
 *
 *   NMES_TEST_DB_CONFIRM=YES_LOCAL_TEST_DB DATABASE_URL=postgresql://…/nmes_v2_up_test npx ts-node scripts/db/seed-legacy-62-state.ts
 */
import { prisma, seedHarness } from "../helpers/action-test-harness"

async function main() {
  const H = await seedHarness("legacy")
  const tenantId = H.tenantId
  const siteId = H.siteId
  const item = await prisma.item.create({ data: { tenantId, code: "LG-FG", name: "레거시 완제품", itemType: "FINISHED", uom: "EA", isLotTracked: true } })
  const customer = await prisma.businessPartner.create({ data: { tenantId, code: "LG-C", name: "레거시 고객", partnerType: "CUSTOMER" } })
  const so = await prisma.salesOrder.create({
    data: { tenantId, siteId, customerId: customer.id, orderNo: "SO-LEGACY-001", orderDate: new Date(), deliveryDate: new Date(Date.now() + 86400000), status: "CONFIRMED", items: { create: [{ itemId: item.id, qty: 100 }] } },
    include: { items: true },
  })
  const plan = await prisma.productionPlan.create({ data: { tenantId, siteId, planNo: "PL-LEGACY-001", planType: "DAILY", startDate: new Date(), endDate: new Date(), status: "CONFIRMED" } })
  const ins = async (id: string, kind: string | null, allocated: number | null, soItemId: string | null, extra: string | null) => {
    // (planId, itemId) 는 유일하므로 행마다 품목을 따로 둔다
    const own = id === "legacy-ppi-order" ? item : await prisma.item.create({ data: { tenantId, code: `LG-${id}`, name: id, itemType: "FINISHED", uom: "EA" } })
    return prisma.$executeRawUnsafe(
      `INSERT INTO "ProductionPlanItem" ("id","planId","itemId","plannedQty","salesOrderItemId","productionKind","allocatedQty","extraReason") VALUES ($1,$2,$3,100,$4,$5::"ProductionKind",$6,$7)`,
      id, plan.id, own.id, soItemId, kind, allocated, extra,
    )
  }
  await ins("legacy-ppi-order", "ORDER", 100, so.items[0].id, null)
  await ins("legacy-ppi-stock", "STOCK", null, null, null)
  await ins("legacy-ppi-null", null, null, so.items[0].id, null) // R-2: 생산유형 미분류 레거시 행 — 그대로 보존되어야 한다
  const lot = await prisma.lot.create({ data: { tenantId, itemId: item.id, lotNo: "LG-LOT-001" } })
  console.log(JSON.stringify({ tenantId, planId: plan.id, lotId: lot.id }))
}
main().then(() => prisma.$disconnect()).catch((e) => { console.error(e); process.exit(1) })
