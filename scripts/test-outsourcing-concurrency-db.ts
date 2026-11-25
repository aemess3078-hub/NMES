/**
 * A-30 외주 동시 처리 검증 (실제 PostgreSQL, 로컬 테스트 DB 전용)
 *
 *   NMES_TEST_DB_CONFIRM=YES_LOCAL_TEST_DB DATABASE_URL=postgresql://…@127.0.0.1:<port>/<name>_test npm run test:outsourcing-concurrency-db
 *
 * 같은 재공을 동시에 여러 번 외주출고 / 입고 / 검사해도 한 번만 처리되고 수량이 늘지 않아야 한다.
 *  C1 동일 재공 동시 외주출고(같은 발주·다른 발주 섞어서 8건): 1건만 성공, 발주 품목·수량·이동 이력 각 1건
 *  C2 같은 발주 품목에 다른 재공 2건 동시 출고(60+40): 먼저 처리된 재공 수량으로 정해진 발주 수량을 넘는 출고는 막힌다
 *  C2b 다른 재공 2건을 서로 다른 발주로 동시 출고: 둘 다 성공
 *  C3 동일 재공 동시 외주입고 6건: 1건만 성공, 입고 이력 1건
 *  C4 동일 재공 동시 검사 6건(합격 전량): 1건만 성공, 후속 공정 재공 수량 = 합격 수량(이중 반영 없음)
 */
import assert from "node:assert/strict"
import { cleanupHarness, loginAs, prisma, seedHarness } from "./helpers/action-test-harness"

const os = require("../src/lib/actions/outsourcing.actions") as typeof import("../src/lib/actions/outsourcing.actions")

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
const N = (v: unknown) => Number(v)
async function settle<T>(fns: Array<() => Promise<T>>) {
  const results = await Promise.allSettled(fns.map((f) => f()))
  const errs = results.filter((r) => r.status === "rejected").map((r) => String((r as PromiseRejectedResult).reason?.message ?? (r as PromiseRejectedResult).reason))
  if (process.env.OC_DEBUG) console.log("  rejected:", Array.from(new Set(errs)))
  return { ok: results.filter((r) => r.status === "fulfilled").length, fail: errs.length }
}

async function main() {
  const H = await seedHarness("oc")
  loginAs(H.users.OWNER)
  const tenantId = H.tenantId
  const siteId = H.siteId
  const wc = await prisma.workCenter.create({ data: { siteId, code: "WC", name: "WC", kind: "ASSEMBLY" } })
  const supplier = await prisma.businessPartner.create({ data: { tenantId, code: "SUP", name: "외주처A", partnerType: "SUPPLIER" } })
  const item = await prisma.item.create({ data: { tenantId, code: "FG-C", name: "FG-C", itemType: "FINISHED", uom: "EA", isLotTracked: true } })
  let seq = 0
  async function mkWo(planned: number) {
    seq++
    const routing = await prisma.routing.create({ data: { tenantId, code: `RT${seq}`, name: "RT", version: "1", status: "ACTIVE", scope: "COMMON" } })
    const bom = await prisma.bOM.create({ data: { tenantId, itemId: item.id, version: `v${seq}`, status: "ACTIVE" } })
    const wo = await prisma.workOrder.create({ data: { tenantId, siteId, itemId: item.id, bomId: bom.id, routingId: routing.id, orderNo: `WO-C${seq}`, plannedQty: planned, status: "RELEASED", manufacturingNo: `MFG-C${seq}` } })
    const rops = await Promise.all([10, 20, 30].map((s) => prisma.routingOperation.create({ data: { routingId: routing.id, seq: s, operationCode: `OP${seq}-${s}`, name: s === 20 ? "외주공정" : `공정${s}`, workCenterId: wc.id, standardTime: 1 } })))
    const ops = await Promise.all(rops.map((r) => prisma.workOrderOperation.create({ data: { workOrderId: wo.id, routingOperationId: r.id, seq: r.seq, plannedQty: planned } })))
    await prisma.workOrderOperation.update({ where: { id: ops[0].id }, data: { status: "COMPLETED", completedQty: planned } })
    const mkRoot = async (qty: number) => {
      const root = await prisma.wipUnit.create({ data: { tenantId, siteId, workOrderId: wo.id, workOrderOperationId: ops[1].id, itemId: item.id, qty, status: "WAITING", manufacturingNo: wo.manufacturingNo, currentWorkCenterId: wc.id } })
      await prisma.wipMovement.create({ data: { tenantId, wipUnitId: root.id, movementType: "CREATED", qty } })
      return root
    }
    return { wo, ops, mkRoot }
  }
  const newPo = async () => (await os.createOutsourcingOrder({ supplierId: supplier.id, outsourcingProcessName: "외주공정" })) as { id: string }
  const movCount = (wipUnitId: string, movementType: string) => prisma.wipMovement.count({ where: { wipUnitId, movementType: movementType as never } })

  // C1: 동일 재공 동시 외주출고
  const c1 = await mkWo(100)
  const root1 = await c1.mkRoot(100)
  const poA = await newPo()
  const poB = await newPo()
  await t("C1 동일 재공 동시 외주출고 8건: 1건만 성공, 중복 발주 품목·이동 이력 없음", async () => {
    const r = await settle(Array.from({ length: 8 }, (_, i) => () => os.issueWipUnitToOutsourcing({ wipUnitId: root1.id, outsourcingOrderId: i % 2 === 0 ? poA.id : poB.id })))
    assert.equal(r.ok, 1, `성공 ${r.ok}건(기대 1)`)
    const w = await prisma.wipUnit.findUniqueOrThrow({ where: { id: root1.id } })
    assert.equal(w.status, "OUTSOURCED")
    assert.equal(N(w.qty), 100)
    assert.equal(await movCount(root1.id, "OUTSOURCED"), 1)
    const items = await prisma.purchaseOrderItem.findMany({ where: { workOrderOperationId: c1.ops[1].id } })
    assert.equal(items.length, 1, `발주 품목 ${items.length}건(기대 1)`)
    assert.equal(N(items[0].qty), 100)
  })

  // C2: 서로 다른 재공 동시 외주출고
  //  - (기존 방식: 발주 품목 없이 등록된 외주발주) 한 발주 품목의 수량은 처음 출고한 재공 수량으로 정해진다. D-1 이후 새 발주는 수량을 직접 입력한다(아래 D1-*). 같은 발주 품목에 다른 재공을 더 출고해 합계가 넘으면 막는다(초과출고 차단).
  const c2 = await mkWo(100)
  const rootX = await c2.mkRoot(60)
  const rootY = await c2.mkRoot(40)
  const poC = await newPo()
  await t("C2 같은 발주 품목에 서로 다른 재공 2건 동시 출고: 발주 수량 초과분은 1건만 통과(초과출고 차단), 출고 합계 ≤ 발주 수량", async () => {
    const r = await settle([() => os.issueWipUnitToOutsourcing({ wipUnitId: rootX.id, outsourcingOrderId: poC.id }), () => os.issueWipUnitToOutsourcing({ wipUnitId: rootY.id, outsourcingOrderId: poC.id })])
    assert.equal(r.ok, 1, `성공 ${r.ok}건(기대 1: 먼저 처리된 재공 수량으로 정해진 발주 수량을 넘는 출고는 차단)`)
    const items = await prisma.purchaseOrderItem.findMany({ where: { workOrderOperationId: c2.ops[1].id } })
    assert.equal(items.length, 1)
    const issued = await prisma.wipMovement.aggregate({ where: { tenantId, movementType: "OUTSOURCED", sourceType: "PurchaseOrderItem", sourceId: items[0].id }, _sum: { qty: true } })
    assert.ok(N(issued._sum.qty) <= N(items[0].qty) + 1e-6, "출고 합계가 발주 수량을 넘음")
    assert.equal((await prisma.wipUnit.count({ where: { workOrderId: c2.wo.id, status: "OUTSOURCED" } })), 1)
  })
  const c2b = await mkWo(100)
  const rootP = await c2b.mkRoot(60)
  const rootQ = await c2b.mkRoot(40)
  const poD = await newPo()
  const poE = await newPo()
  await t("C2b 서로 다른 재공 2건을 서로 다른 발주로 동시 출고: 둘 다 성공, 발주 수량 = 재공 수량, 공정 진행중", async () => {
    const r = await settle([() => os.issueWipUnitToOutsourcing({ wipUnitId: rootP.id, outsourcingOrderId: poD.id }), () => os.issueWipUnitToOutsourcing({ wipUnitId: rootQ.id, outsourcingOrderId: poE.id })])
    assert.equal(r.ok, 2, `성공 ${r.ok}건(기대 2)`)
    const items = await prisma.purchaseOrderItem.findMany({ where: { workOrderOperationId: c2b.ops[1].id }, orderBy: { qty: "desc" } })
    assert.deepEqual(items.map((i) => N(i.qty)), [60, 40])
    assert.equal((await prisma.workOrderOperation.findUniqueOrThrow({ where: { id: c2b.ops[1].id } })).status, "IN_PROGRESS")
    assert.equal(await movCount(rootP.id, "OUTSOURCED"), 1)
    assert.equal(await movCount(rootQ.id, "OUTSOURCED"), 1)
  })

  // ═══ D-1: 발주 등록 시 품목별 발주수량을 직접 입력 — 실제 출고수량과 분리 ═══
  const mkPoWithItem = async (operationId: string, qty: number) => {
    const po = (await os.createOutsourcingOrder({ supplierId: supplier.id, outsourcingProcessName: "외주공정", items: [{ workOrderOperationId: operationId, qty }] })) as { id: string }
    return po
  }
  const c3d = await mkWo(200)
  // 발주 등록 시점에는 재공이 없어도 된다(등록 뒤에 재공 생성)
  const poD1 = await mkPoWithItem(c3d.ops[1].id, 100)
  const rootA = await c3d.mkRoot(60)
  const rootB = await c3d.mkRoot(40)
  const rootC = await c3d.mkRoot(30)
  await t("D1-1 발주 등록: 재공 없이도 발주수량 100 품목 생성, 기존 방식 발주(품목 없음)도 계속 허용", async () => {
    const item = await prisma.purchaseOrderItem.findFirstOrThrow({ where: { purchaseOrderId: poD1.id } })
    assert.equal(N(item.qty), 100)
    assert.equal(item.workOrderOperationId, c3d.ops[1].id)
    const legacy = await newPo()
    assert.equal(await prisma.purchaseOrderItem.count({ where: { purchaseOrderId: legacy.id } }), 0)
  })
  await t("D1-2 발주수량 100 에 재공 60 + 40 동시 출고: 둘 다 정상 처리, 발주수량은 100 유지", async () => {
    const r = await settle([() => os.issueWipUnitToOutsourcing({ wipUnitId: rootA.id, outsourcingOrderId: poD1.id }), () => os.issueWipUnitToOutsourcing({ wipUnitId: rootB.id, outsourcingOrderId: poD1.id })])
    assert.equal(r.ok, 2, `성공 ${r.ok}건(기대 2)`)
    const item = await prisma.purchaseOrderItem.findFirstOrThrow({ where: { purchaseOrderId: poD1.id } })
    assert.equal(N(item.qty), 100)
    const issued = await prisma.wipMovement.aggregate({ where: { tenantId, movementType: "OUTSOURCED", sourceType: "PurchaseOrderItem", sourceId: item.id }, _sum: { qty: true } })
    assert.equal(N(issued._sum.qty), 100)
    assert.equal(await prisma.purchaseOrderItem.count({ where: { purchaseOrderId: poD1.id } }), 1)
  })
  await t("D1-3 발주수량 초과 출고 차단(추가 30)", async () => {
    const r = await settle([() => os.issueWipUnitToOutsourcing({ wipUnitId: rootC.id, outsourcingOrderId: poD1.id })])
    assert.equal(r.ok, 0)
    assert.equal((await prisma.wipUnit.findUniqueOrThrow({ where: { id: rootC.id } })).status, "WAITING")
  })
  await t("D1-4 부분입고: 60 만 입고하면 발주 부분입고·미입고 40, 같은 재공 재입고(초과입고)는 차단", async () => {
    await os.receiveWipUnitFromOutsourcing({ wipUnitId: rootA.id })
    const item = await prisma.purchaseOrderItem.findFirstOrThrow({ where: { purchaseOrderId: poD1.id } })
    assert.equal(N(item.receivedQty), 60)
    assert.equal(await prisma.purchaseOrder.findUniqueOrThrow({ where: { id: poD1.id } }).then((p) => p.status), "PARTIAL_RECEIVED")
    const again = await settle([() => os.receiveWipUnitFromOutsourcing({ wipUnitId: rootA.id })])
    assert.equal(again.ok, 0)
    const data = await os.getOutsourcingData({ scope: "all" })
    const row = data.orders.find((o) => o.id === poD1.id)!
    assert.deepEqual([row.totalQty, row.totalIssuedQty, row.unissuedQty, row.totalReceivedQty, row.unreceivedQty], [100, 100, 0, 60, 40])
  })
  const c4d = await mkWo(200)
  const poD2 = await mkPoWithItem(c4d.ops[1].id, 100)
  const rootP2 = await c4d.mkRoot(60)
  const rootQ2 = await c4d.mkRoot(50)
  await t("D1-5 발주수량 100 에 60 + 50(합 110) 동시 출고: 1건만 처리, 출고 합계 ≤ 100", async () => {
    const r = await settle([() => os.issueWipUnitToOutsourcing({ wipUnitId: rootP2.id, outsourcingOrderId: poD2.id }), () => os.issueWipUnitToOutsourcing({ wipUnitId: rootQ2.id, outsourcingOrderId: poD2.id })])
    assert.equal(r.ok, 1, `성공 ${r.ok}건(기대 1)`)
    const item = await prisma.purchaseOrderItem.findFirstOrThrow({ where: { purchaseOrderId: poD2.id } })
    const issued = await prisma.wipMovement.aggregate({ where: { tenantId, movementType: "OUTSOURCED", sourceType: "PurchaseOrderItem", sourceId: item.id }, _sum: { qty: true } })
    assert.ok(N(issued._sum.qty) <= 100)
  })
  await t("D1-6 발주 등록 검증: 수량 0·중복 공정·완료된 공정·없는 공정 차단", async () => {
    const bad = async (items: Array<{ workOrderOperationId: string; qty: number }>) => settle([() => os.createOutsourcingOrder({ supplierId: supplier.id, outsourcingProcessName: "x", items })])
    assert.equal((await bad([{ workOrderOperationId: c3d.ops[1].id, qty: 0 }])).ok, 0)
    assert.equal((await bad([{ workOrderOperationId: c3d.ops[1].id, qty: 1 }, { workOrderOperationId: c3d.ops[1].id, qty: 1 }])).ok, 0)
    assert.equal((await bad([{ workOrderOperationId: c3d.ops[0].id, qty: 1 }])).ok, 0)
    assert.equal((await bad([{ workOrderOperationId: "no-such-op", qty: 1 }])).ok, 0)
  })

  // C3: 동일 재공 동시 외주입고
  await t("C3 동일 재공 동시 외주입고 6건: 1건만 성공, 입고 이력 1건", async () => {
    const r = await settle(Array.from({ length: 6 }, () => () => os.receiveWipUnitFromOutsourcing({ wipUnitId: root1.id })))
    assert.equal(r.ok, 1, `성공 ${r.ok}건(기대 1)`)
    assert.equal(await movCount(root1.id, "RETURNED"), 1)
    assert.equal((await prisma.wipUnit.findUniqueOrThrow({ where: { id: root1.id } })).status, "RECEIVED")
  })

  // C4: 동일 재공 동시 검사
  await t("C4 동일 재공 동시 검사 6건(합격 전량): 1건만 성공, 후속 공정 수량 이중 반영 없음", async () => {
    const r = await settle(Array.from({ length: 6 }, () => () => os.inspectOutsourcedWipUnit({ wipUnitId: root1.id, acceptedQty: 100, defectQty: 0, reworkQty: 0 })))
    assert.equal(r.ok, 1, `성공 ${r.ok}건(기대 1)`)
    const roots = await prisma.wipUnit.findMany({ where: { workOrderId: c1.wo.id, parentWipUnitId: null, status: { notIn: ["SCRAPPED"] } } })
    assert.equal(roots.reduce((s, w) => s + N(w.qty), 0), 100, "후속 재공 수량 합계가 100 을 넘으면 안 됨")
    const op = await prisma.workOrderOperation.findUniqueOrThrow({ where: { id: c1.ops[1].id } })
    assert.equal(N(op.completedQty), 100)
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
