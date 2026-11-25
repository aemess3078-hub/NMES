/**
 * 자재입고 엑셀: 일부 줄만 입고된 뒤 "수정한 파일"을 같은 문서키로 다시 올릴 때의 중복 입고 방지 (로컬 *_test DB 전용).
 *
 * 중간 줄 실패는 createReceivingInspection 을 테스트 안에서만 감싸 재현한다(코드 수정 없음).
 */
import assert from "node:assert/strict"
import { cleanupHarness, loginAs, prisma, seedHarness } from "./helpers/action-test-harness"

const recv = require("../src/lib/actions/receiving.actions") as typeof import("../src/lib/actions/receiving.actions")
const rx = require("../src/lib/actions/receiving-excel.actions") as typeof import("../src/lib/actions/receiving-excel.actions")

let pass = 0
async function t(name: string, fn: () => Promise<void>) {
  try { await fn(); pass++; console.log(`PASS ${name}`) } catch (e) { console.error(`FAIL ${name}:`, e instanceof Error ? e.message || e.stack : e); process.exitCode = 1 }
}

const original = recv.createReceivingInspection
let failLot: string | null = null
;(recv as { createReceivingInspection: typeof original }).createReceivingInspection = (async (data: Parameters<typeof original>[0]) => {
  if (failLot && data.lotNo === failLot) return { success: false, code: "VALIDATION", message: "모의 실패(다른 사용자가 먼저 처리)" } as Awaited<ReturnType<typeof original>>
  return original(data)
}) as typeof original

async function main() {
  const H = await seedHarness("rr")
  const tenantId = H.tenantId
  loginAs(H.users.MANAGER)
  const supplier = await prisma.businessPartner.create({ data: { tenantId, code: "SUP", name: "공급사", partnerType: "SUPPLIER" } })
  await prisma.warehouse.create({ data: { tenantId, siteId: H.siteId, code: "WH1", name: "창고" } })
  const items = await Promise.all(["A", "B", "C"].map((c) => prisma.item.create({ data: { tenantId, code: `RR-${c}`, name: `자재${c}`, itemType: "RAW_MATERIAL", uom: "EA", isLotTracked: true } })))
  let seq = 0
  const newPo = () => prisma.purchaseOrder.create({
    data: { tenantId, siteId: H.siteId, supplierId: supplier.id, orderNo: `PO-RR${++seq}`, orderDate: new Date(), expectedDate: new Date(), status: "ORDERED", items: { create: items.map((i) => ({ itemId: i.id, qty: 100, unitPrice: 10 })) } },
    include: { items: true },
  })
  const row = (key: string, po: string, code: string, qty: number, lot: string, n: number) => ({ "문서키 *": key, "발주번호 *": po, "품목코드 *": code, "입고수량 *": qty, "창고코드 *": "WH1", "LOT번호": lot, __rowNum: n })
  const received = async (poId: string) => Object.fromEntries((await prisma.purchaseOrderItem.findMany({ where: { purchaseOrderId: poId }, include: { item: true } })).map((p) => [p.item.code, Number(p.receivedQty)]))
  const lotCount = (lot: string) => prisma.lot.count({ where: { tenantId, lotNo: lot } })

  await t("R1 일부 줄 실패 후 '실패한 줄만 고친' 파일을 같은 문서키로 재등록 → 먼저 입고된 줄은 다시 입고되지 않고, 고친 줄만 처리된다", async () => {
    const po = await newPo()
    const first = [row("DOC-1", po.orderNo, "RR-A", 10, "RR1-A", 2), row("DOC-1", po.orderNo, "RR-B", 10, "RR1-B", 3), row("DOC-1", po.orderNo, "RR-C", 10, "RR1-C", 4)]
    failLot = "RR1-C"
    const r1 = await rx.importReceipts({ rows: first })
    assert.ok(r1.success)
    if (r1.success) { assert.equal(r1.data.failed, 1, JSON.stringify(r1.data.outcomes)); assert.match(r1.data.outcomes[0].message ?? "", /이미 입고|앞의 줄/) }
    assert.deepEqual(await received(po.id), { "RR-A": 10, "RR-B": 10, "RR-C": 0 })
    failLot = null
    // 실패한 C 줄만 고쳐서(수량 10 → 7, LOT 변경) 다시 올린다. A, B 는 그대로.
    const fixed = [row("DOC-1", po.orderNo, "RR-A", 10, "RR1-A", 2), row("DOC-1", po.orderNo, "RR-B", 10, "RR1-B", 3), row("DOC-1", po.orderNo, "RR-C", 7, "RR1-C2", 4)]
    const pv = await rx.previewReceiptImport(fixed)
    assert.ok(pv.success && pv.data.docs[0].status === "VALID", JSON.stringify(pv.success ? pv.data.docs[0].issues : pv))
    const r2 = await rx.importReceipts({ rows: fixed })
    assert.ok(r2.success && r2.data.created === 1, JSON.stringify(r2))
    assert.deepEqual(await received(po.id), { "RR-A": 10, "RR-B": 10, "RR-C": 7 })
    assert.equal(await lotCount("RR1-A"), 1)
    assert.equal(await prisma.receivingRequest.count({ where: { tenantId, purchaseOrderItem: { purchaseOrderId: po.id } } }), 3)
  })

  await t("R2 이미 입고된 줄까지 수정한 파일(수량·LOT 변경)은 문서 전체가 오류로 막히고 아무 줄도 처리되지 않는다(중복 입고 없음)", async () => {
    const po = await newPo()
    const first = [row("DOC-2", po.orderNo, "RR-A", 10, "RR2-A", 2), row("DOC-2", po.orderNo, "RR-B", 10, "RR2-B", 3), row("DOC-2", po.orderNo, "RR-C", 10, "RR2-C", 4)]
    failLot = "RR2-C"
    await rx.importReceipts({ rows: first })
    failLot = null
    assert.deepEqual(await received(po.id), { "RR-A": 10, "RR-B": 10, "RR-C": 0 })
    const editedProcessed = [row("DOC-2", po.orderNo, "RR-A", 12, "RR2-A", 2), row("DOC-2", po.orderNo, "RR-B", 10, "RR2-B", 3), row("DOC-2", po.orderNo, "RR-C", 7, "RR2-C2", 4)]
    const pv = await rx.previewReceiptImport(editedProcessed)
    assert.ok(pv.success)
    if (pv.success) {
      assert.equal(pv.data.docs[0].status, "INVALID")
      assert.match(pv.data.docs[0].issues.map((i) => i.message).join(" "), /이미 입고된 줄/)
    }
    const r = await rx.importReceipts({ rows: editedProcessed, acceptPartial: true })
    assert.ok(r.success)
    if (r.success) assert.equal(r.data.created, 0)
    assert.deepEqual(await received(po.id), { "RR-A": 10, "RR-B": 10, "RR-C": 0 })
    assert.equal(await lotCount("RR2-A"), 1)
    // LOT 만 바꾼 경우도 막는다
    const lotChanged = [row("DOC-2", po.orderNo, "RR-A", 10, "RR2-A-NEW", 2), row("DOC-2", po.orderNo, "RR-B", 10, "RR2-B", 3), row("DOC-2", po.orderNo, "RR-C", 7, "RR2-C3", 4)]
    const pv2 = await rx.previewReceiptImport(lotChanged)
    assert.ok(pv2.success && pv2.data.docs[0].status === "INVALID")
  })

  await t("R3 같은 파일(수정 없음) 재업로드는 남은 줄만 이어서 처리한다", async () => {
    const po = await newPo()
    const file = [row("DOC-3", po.orderNo, "RR-A", 5, "RR3-A", 2), row("DOC-3", po.orderNo, "RR-B", 5, "RR3-B", 3), row("DOC-3", po.orderNo, "RR-C", 5, "RR3-C", 4)]
    failLot = "RR3-C"
    await rx.importReceipts({ rows: file })
    failLot = null
    assert.deepEqual(await received(po.id), { "RR-A": 5, "RR-B": 5, "RR-C": 0 })
    const again = await rx.importReceipts({ rows: file })
    assert.ok(again.success && again.data.created === 1, JSON.stringify(again))
    assert.deepEqual(await received(po.id), { "RR-A": 5, "RR-B": 5, "RR-C": 5 })
  })

  await t("R4 모두 처리된 파일을 다시 올리면 '이미 등록'으로 건너뛰고, 수정해서 올리면 오류(중복 입고 없음)", async () => {
    const po = await newPo()
    const file = [row("DOC-4", po.orderNo, "RR-A", 3, "RR4-A", 2), row("DOC-4", po.orderNo, "RR-B", 4, "RR4-B", 3)]
    const first = await rx.importReceipts({ rows: file })
    assert.ok(first.success && first.data.created === 1)
    const again = await rx.importReceipts({ rows: file })
    assert.ok(again.success && again.data.created === 0 && again.data.skipped === 1, JSON.stringify(again))
    assert.deepEqual(await received(po.id), { "RR-A": 3, "RR-B": 4, "RR-C": 0 })
    const edited = [row("DOC-4", po.orderNo, "RR-A", 9, "RR4-A", 2), row("DOC-4", po.orderNo, "RR-B", 4, "RR4-B", 3)]
    const e = await rx.importReceipts({ rows: edited, acceptPartial: true })
    assert.ok(e.success && e.data.created === 0)
    assert.deepEqual(await received(po.id), { "RR-A": 3, "RR-B": 4, "RR-C": 0 })
  })

  await t("R5 새 문서키는 새 입고(의도된 추가 입고)이며 기존 입고와 섞이지 않는다", async () => {
    const po = await newPo()
    const a = await rx.importReceipts({ rows: [row("DOC-5A", po.orderNo, "RR-A", 6, "RR5-A1", 2)] })
    assert.ok(a.success && a.data.created === 1)
    const b = await rx.importReceipts({ rows: [row("DOC-5B", po.orderNo, "RR-A", 6, "RR5-A2", 2)] })
    assert.ok(b.success && b.data.created === 1)
    assert.equal((await received(po.id))["RR-A"], 12)
  })

  ;(recv as { createReceivingInspection: typeof original }).createReceivingInspection = original
  await cleanupHarness(H)
  await prisma.$disconnect()
  console.log(`\n${pass} passed`)
}
main().catch((e) => { console.error(e); process.exit(1) })
