/**
 * A-12 / C-07 LOT 정·역추적 + 이력 (실제 PostgreSQL, 로컬 테스트 DB 전용)
 *
 *   NMES_TEST_DB_CONFIRM=YES_LOCAL_TEST_DB DATABASE_URL=postgresql://…@127.0.0.1:<port>/<name>_test npm run test:lot-trace-db
 *
 * 시나리오: 원자재 LOT(번호가 제조번호와 비슷한 형태) → 작업지시(제조번호) → 재작업·외주 이력 → 완제품 LOT
 * - 연결은 DB 참조(수불거래·재공-자재·입고)로만 한다. 번호 문자열이 비슷한 무관 LOT 는 연결되지 않는다.
 * - 역추적(완제품 → 원자재), 정추적(원자재 → 완제품), 제조번호 추적의 재작업·외주 이력, 시작/완료 시각.
 */
import assert from "node:assert/strict"
import { cleanupHarness, loginAs, prisma, seedHarness } from "./helpers/action-test-harness"
import { buildLotTraceability } from "../src/lib/lot-traceability"

const mt = require("../src/lib/actions/manufacturing-traceability.actions") as typeof import("../src/lib/actions/manufacturing-traceability.actions")

let pass = 0
async function t(name: string, fn: () => Promise<void>) {
  try {
    await fn()
    pass++
    console.log(`PASS ${name}`)
  } catch (e) {
    console.error(`FAIL ${name}:`, e instanceof Error ? e.message : e)
    process.exitCode = 1
  }
}

async function main() {
  const H = await seedHarness("lt")
  loginAs(H.users.OWNER)
  const tenantId = H.tenantId
  const siteId = H.siteId
  const wc = await prisma.workCenter.create({ data: { siteId, code: "WC", name: "WC", kind: "ASSEMBLY" } })
  const wh = await prisma.warehouse.create({ data: { tenantId, siteId, code: "FG", name: "FG" } })
  const loc = await prisma.location.create({ data: { warehouseId: wh.id, code: "L1", name: "L1" } })
  const fgItem = await prisma.item.create({ data: { tenantId, code: "FG-T", name: "FG-T", itemType: "FINISHED", uom: "EA", isLotTracked: true } })
  const rawItem = await prisma.item.create({ data: { tenantId, code: "RM-T", name: "RM-T", itemType: "RAW_MATERIAL", uom: "KG", isLotTracked: true } })
  const routing = await prisma.routing.create({ data: { tenantId, code: "RT", name: "RT", version: "1", status: "ACTIVE", scope: "COMMON" } })
  const rops = await Promise.all([10, 20].map((seq) => prisma.routingOperation.create({ data: { routingId: routing.id, seq, operationCode: `OP${seq}`, name: `공정${seq}`, workCenterId: wc.id, standardTime: 1 } })))
  const bom = await prisma.bOM.create({ data: { tenantId, itemId: fgItem.id, version: "1", status: "ACTIVE" } })

  const mfgNo = "20261125-A-001"
  // 제조번호와 같은 형태의 원자재 LOT 번호 — 번호 문자열 유사성으로 연결되면 안 된다
  const rawLot = await prisma.lot.create({ data: { tenantId, itemId: rawItem.id, lotNo: "RM-20261125-A-001" } })
  const decoyLot = await prisma.lot.create({ data: { tenantId, itemId: rawItem.id, lotNo: `RM-${mfgNo}-DECOY` } })
  const fgLot = await prisma.lot.create({ data: { tenantId, itemId: fgItem.id, lotNo: `FG-${mfgNo}` } })
  const tx = await prisma.inventoryTransaction.create({ data: { tenantId, itemId: rawItem.id, lotId: rawLot.id, fromLocationId: wh.id, txNo: "TX-LT-1", txType: "ISSUE", qty: 10 } })

  const wo = await prisma.workOrder.create({ data: { tenantId, siteId, itemId: fgItem.id, bomId: bom.id, routingId: routing.id, orderNo: "WO-LT-1", plannedQty: 100, status: "COMPLETED", manufacturingNo: mfgNo } })
  const op10 = await prisma.workOrderOperation.create({ data: { workOrderId: wo.id, routingOperationId: rops[0].id, seq: 10, plannedQty: 100, completedQty: 100, status: "COMPLETED", startedAt: new Date("2026-11-20T00:00:00Z") } })
  const op20 = await prisma.workOrderOperation.create({ data: { workOrderId: wo.id, routingOperationId: rops[1].id, seq: 20, plannedQty: 100, completedQty: 93, status: "COMPLETED" } })
  await prisma.productionResult.create({ data: { workOrderOperationId: op10.id, goodQty: 100, defectQty: 0, startedAt: new Date("2026-11-20T00:00:00Z"), endedAt: new Date("2026-11-20T02:00:00Z") } })
  await prisma.productionResult.create({ data: { workOrderOperationId: op20.id, goodQty: 85, defectQty: 5, reworkQty: 10, startedAt: new Date("2026-11-21T00:00:00Z"), endedAt: new Date("2026-11-21T03:00:00Z") } })
  const wml = await prisma.workOrderMaterialLot.create({ data: { tenantId, workOrderId: wo.id, manufacturingNo: mfgNo, materialItemId: rawItem.id, materialLotNo: rawLot.lotNo, qty: 10, unit: "KG", inventoryTransactionId: tx.id } })
  const root = await prisma.wipUnit.create({ data: { tenantId, siteId, workOrderId: wo.id, workOrderOperationId: op20.id, itemId: fgItem.id, qty: 93, status: "COMPLETED", manufacturingNo: mfgNo, lotId: fgLot.id } })
  const child = await prisma.wipUnit.create({ data: { tenantId, siteId, workOrderId: wo.id, workOrderOperationId: op20.id, itemId: fgItem.id, qty: 10, status: "COMPLETED", parentWipUnitId: root.id, manufacturingNo: mfgNo } })
  await prisma.wipUnitMaterialLot.create({ data: { tenantId, wipUnitId: root.id, workOrderMaterialLotId: wml.id, materialItemId: rawItem.id, materialLotId: rawLot.id, materialLotNo: rawLot.lotNo, qty: 10, unit: "KG" } })
  await prisma.wipMovement.createMany({
    data: [
      { tenantId, wipUnitId: root.id, relatedWipUnitId: child.id, movementType: "REWORK", qty: 10 },
      { tenantId, wipUnitId: root.id, relatedWipUnitId: child.id, movementType: "MERGE", qty: 8, sourceType: "ReworkCompletion" },
      { tenantId, wipUnitId: root.id, relatedWipUnitId: child.id, movementType: "SCRAP", qty: 2, sourceType: "ReworkCompletion" },
      { tenantId, wipUnitId: root.id, movementType: "OUTSOURCED", qty: 93, sourceType: "PurchaseOrderItem" },
      { tenantId, wipUnitId: root.id, movementType: "RETURNED", qty: 93, sourceType: "PurchaseOrderItem" },
    ],
  })
  await prisma.finishedGoodsReceipt.create({ data: { tenantId, siteId, workOrderId: wo.id, itemId: fgItem.id, lotId: fgLot.id, warehouseId: wh.id, locationId: loc.id, receiptQty: 93 } })

  await t("T1 역추적: 완제품 LOT → 원자재 LOT (수불거래 참조)", async () => {
    const r = await buildLotTraceability(prisma, tenantId, fgLot.id)
    assert.equal(r.producedByWorkOrders[0]?.orderNo, "WO-LT-1")
    assert.equal(r.inputMaterialLots.length, 1)
    assert.equal(r.inputMaterialLots[0].lot.id, rawLot.id)
    assert.equal(r.inputMaterialLots[0].resolvedBy, "INVENTORY_TRANSACTION")
  })
  await t("T2 번호 형태가 비슷한 무관 LOT 는 연결되지 않는다", async () => {
    const back = await buildLotTraceability(prisma, tenantId, fgLot.id)
    assert.ok(!back.inputMaterialLots.some((m) => m.lot.id === decoyLot.id))
    const fwd = await buildLotTraceability(prisma, tenantId, decoyLot.id)
    assert.equal(fwd.producedLots.length, 0)
    assert.equal(fwd.consumedInWorkOrders.length, 0)
  })
  await t("T3 정추적: 원자재 LOT → 작업지시 → 완제품 LOT", async () => {
    const r = await buildLotTraceability(prisma, tenantId, rawLot.id)
    assert.equal(r.consumedInWorkOrders[0]?.workOrder.manufacturingNo, mfgNo)
    assert.ok(r.producedLots.some((p) => p.lot.id === fgLot.id))
  })
  await t("T4 제조번호 추적: 재작업·외주 이력, 시작·완료 시각, 원자재 LOT", async () => {
    const r = await mt.getManufacturingTraceability(mfgNo, tenantId)
    assert.ok(r)
    const types = new Set(r!.wipMovements.map((m) => m.movementType))
    for (const m of ["REWORK", "MERGE", "SCRAP", "OUTSOURCED", "RETURNED"]) assert.ok(types.has(m), `이력 ${m} 누락`)
    assert.equal(r!.workOrder?.startedAt, "2026-11-20T00:00:00.000Z")
    assert.equal(r!.workOrder?.completedAt, "2026-11-21T03:00:00.000Z")
    assert.equal(r!.materialLots[0]?.lotNo, rawLot.lotNo)
    assert.equal(r!.finishedGoodsReceipts.length, 1)
    assert.equal(r!.productionResults.length, 2)
  })
  await t("T5 없는 제조번호는 null, 같은 번호 형태라도 다른 작업지시와 섞이지 않는다", async () => {
    const r = await mt.getManufacturingTraceability("20261125-A-00", tenantId)
    assert.ok(r === null || (r.workOrder === null && r.wipMovements.length === 0 && r.materialLots.length === 0 && r.finishedGoodsReceipts.length === 0))
  })

  console.log(`\n${pass} passed`)
  await cleanupHarness(H)
}

main()
  .catch((e) => {
    console.error(e)
    process.exitCode = 1
  })
  .finally(() => prisma.$disconnect())
