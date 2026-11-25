/**
 * D-08 구매발주 미납 잔량 종결 검증 (로컬 테스트 DB 전용)
 *
 *   NMES_TEST_DB_CONFIRM=YES_LOCAL_TEST_DB DATABASE_URL=postgresql://…@127.0.0.1:<port>/<name>_test npm run test:po-close-db
 */
import assert from "node:assert/strict"
import { cleanupHarness, loginAs, prisma, seedHarness } from "./helpers/action-test-harness"

const close = require("../src/lib/actions/purchase-order-close.actions") as typeof import("../src/lib/actions/purchase-order-close.actions")
const recv = require("../src/lib/actions/receiving.actions") as typeof import("../src/lib/actions/receiving.actions")
const rx = require("../src/lib/actions/receiving-excel.actions") as typeof import("../src/lib/actions/receiving-excel.actions")

let pass = 0
async function t(name: string, fn: () => Promise<void>) {
  try {
    await fn()
    pass++
    console.log(`PASS ${name}`)
  } catch (e) {
    console.error(`FAIL ${name}:`, e instanceof Error ? e.message || e.stack : e)
    process.exitCode = 1
  }
}

async function main() {
  const H = await seedHarness("pc")
  const tenantId = H.tenantId
  loginAs(H.users.MANAGER)
  const supplier = await prisma.businessPartner.create({ data: { tenantId, code: "SUP", name: "공급사", partnerType: "SUPPLIER" } })
  const wh = await prisma.warehouse.create({ data: { tenantId, siteId: H.siteId, code: "WH1", name: "창고" } })
  const item = await prisma.item.create({ data: { tenantId, code: "RM-C", name: "자재", itemType: "RAW_MATERIAL", uom: "EA" } })
  const item2 = await prisma.item.create({ data: { tenantId, code: "RM-D", name: "자재2", itemType: "RAW_MATERIAL", uom: "EA" } })
  let seq = 0
  const newPo = (status: "DRAFT" | "ORDERED" | "PARTIAL_RECEIVED" | "RECEIVED" | "CANCELLED" | "CLOSED", orderNo?: string, note?: string, qty2?: number) =>
    prisma.purchaseOrder.create({
      data: { tenantId, siteId: H.siteId, supplierId: supplier.id, orderNo: orderNo ?? `PO-C${++seq}`, orderDate: new Date(), expectedDate: new Date(), status, note, items: { create: [{ itemId: item.id, qty: 100, unitPrice: 12.5 }, ...(qty2 ? [{ itemId: item2.id, qty: qty2, unitPrice: 7 }] : [])] } },
      include: { items: true },
    })
  let rid = 0
  const receive = (po: { id: string; items: Array<{ id: string; itemId: string }> }, qty: number, itemId = item.id) =>
    recv.createReceivingInspection({
      requestId: `pc-req-${Date.now()}-${++rid}-xxxxxxxx`, purchaseOrderItemId: po.items.find((i) => i.itemId === itemId)!.id, purchaseOrderId: po.id, warehouseId: wh.id, siteId: H.siteId,
      receivedQty: String(qty), acceptedQty: String(qty), rejectedQty: "0", result: "PASS",
    })
  const reload = (id: string) => prisma.purchaseOrder.findUniqueOrThrow({ where: { id }, include: { items: { orderBy: { itemId: "asc" } } } })

  await t("C1 발주 100 / 입고 90 → 종결: 종결수량 10, 상태 CLOSED, 발주수량·입고수량·단가 불변, 사유·처리자·시각·감사로그 기록", async () => {
    const po = await newPo("ORDERED")
    assert.equal((await receive(po, 90)).success, true)
    const r = await close.closePurchaseOrderRemainder({ purchaseOrderId: po.id, reason: "공급사 납품 종료" })
    assert.ok(r.success, JSON.stringify(r))
    const after = await reload(po.id)
    assert.equal(after.status, "CLOSED")
    assert.equal(Number(after.items[0].qty), 100)
    assert.equal(Number(after.items[0].receivedQty), 90)
    assert.equal(Number(after.items[0].closedQty), 10)
    assert.equal(Number(after.items[0].unitPrice), 12.5)
    assert.equal(after.closeReason, "공급사 납품 종료")
    assert.ok(after.closedAt && after.closedByName)
    assert.equal(await prisma.receivingInspection.count({ where: { purchaseOrderItemId: po.items[0].id } }), 1, "입고 이력 보존")
    const audit = await prisma.auditLog.findFirst({ where: { tenantId, entityType: "PurchaseOrder", entityId: po.id, action: "UPDATE" } })
    assert.equal((audit?.afterData as { status?: string } | null)?.status, "CLOSED")
  })

  await t("C2 종결 후 입고 차단: 화면 입고 액션·엑셀 입고 모두 거부, 재고 변화 없음", async () => {
    const po = await newPo("PARTIAL_RECEIVED")
    await receive(po, 20)
    assert.ok((await close.closePurchaseOrderRemainder({ purchaseOrderId: po.id, reason: "종결" })).success)
    const before = await prisma.inventoryBalance.aggregate({ where: { tenantId, itemId: item.id }, _sum: { qtyOnHand: true } })
    const res = await receive(po, 5)
    assert.equal(res.success, false)
    const pv = await rx.previewReceiptImport([{ "문서키 *": "CL-1", "발주번호 *": po.orderNo, "품목코드 *": "RM-C", "입고수량 *": 5, "창고코드 *": "WH1", __rowNum: 3 }])
    assert.ok(pv.success && pv.data.docs[0].status === "INVALID", JSON.stringify(pv))
    const after = await prisma.inventoryBalance.aggregate({ where: { tenantId, itemId: item.id }, _sum: { qtyOnHand: true } })
    assert.equal(Number(after._sum.qtyOnHand), Number(before._sum.qtyOnHand))
  })

  await t("C3 종결할 수 없는 경우: 작성중·입고완료·취소·이미 종결·잔량 없음·외주발주·사유 없음·권한 부족", async () => {
    const draft = await newPo("DRAFT")
    const done = await newPo("RECEIVED")
    const cancelled = await newPo("CANCELLED")
    const closed = await newPo("CLOSED")
    const os = await newPo("ORDERED", "OS-20261201-001")
    const full = await newPo("ORDERED")
    await receive(full, 100) // 전량 입고 → 상태 RECEIVED
    for (const p of [draft, done, cancelled, closed, os, full]) {
      const r = await close.closePurchaseOrderRemainder({ purchaseOrderId: p.id, reason: "x" })
      assert.equal(r.success, false, p.orderNo)
    }
    const ok = await newPo("ORDERED")
    assert.equal((await close.closePurchaseOrderRemainder({ purchaseOrderId: ok.id, reason: "  " })).success, false, "사유 필수")
    loginAs(H.users.OPERATOR)
    assert.equal((await close.closePurchaseOrderRemainder({ purchaseOrderId: ok.id, reason: "x" })).success, false, "OPERATOR 거부")
    loginAs(H.users.VIEWER)
    assert.equal((await close.closePurchaseOrderRemainder({ purchaseOrderId: ok.id, reason: "x" })).success, false, "VIEWER 거부")
    loginAs(H.users.MANAGER)
    assert.equal((await reload(ok.id)).status, "ORDERED", "거부된 요청은 아무것도 바꾸지 않음")
    // 외주발주 입고·검사 업무는 이 기능과 무관하게 그대로: 외주발주 상태 변화 없음
    assert.equal((await reload(os.id)).status, "ORDERED")
  })

  await t("C4 여러 품목 발주: 품목별 잔량만 각각 종결, 같은 요청 재전송은 거부(이중 종결 없음)", async () => {
    const po = await newPo("ORDERED", undefined, undefined, 50)
    await receive(po, 30, item.id)
    await receive(po, 50, item2.id)
    const r = await close.closePurchaseOrderRemainder({ purchaseOrderId: po.id, reason: "일부 종결" })
    assert.ok(r.success, JSON.stringify(r))
    const after = await reload(po.id)
    const byItem = Object.fromEntries(after.items.map((i) => [i.itemId, Number(i.closedQty)]))
    assert.equal(byItem[item.id], 70)
    assert.equal(byItem[item2.id], 0)
    assert.equal((await close.closePurchaseOrderRemainder({ purchaseOrderId: po.id, reason: "again" })).success, false)
    assert.equal(Number((await reload(po.id)).items.find((i) => i.itemId === item.id)!.closedQty), 70)
  })

  await t("C5 입고와 종결 동시 실행: 합계 불변식(입고+종결 ≤ 발주), 종결이 먼저면 입고 거부·입고가 먼저면 그 입고분 반영", async () => {
    for (let round = 0; round < 6; round++) {
      const po = await newPo("PARTIAL_RECEIVED")
      await receive(po, 10)
      const [rc, cl] = await Promise.all([receive(po, 40), close.closePurchaseOrderRemainder({ purchaseOrderId: po.id, reason: `race-${round}` })])
      const after = await reload(po.id)
      const it = after.items[0]
      const received = Number(it.receivedQty)
      const closed = Number(it.closedQty)
      assert.ok(received + closed <= 100 + 1e-9, `round ${round}: ${received}+${closed}`)
      if (cl.success) {
        assert.equal(after.status, "CLOSED")
        assert.equal(received + closed, 100, `종결되면 잔량이 정확히 0: ${received}+${closed}`)
        assert.equal(received, rc.success ? 50 : 10, "입고가 성공했다면 종결수량에서 그 입고분이 빠져 있다")
      } else {
        assert.ok(rc.success)
      }
      assert.equal(await prisma.receivingInspection.count({ where: { purchaseOrderItemId: it.id } }), rc.success ? 2 : 1)
    }
  })

  console.log(`\n${pass} passed`)
  await cleanupHarness(H).catch(() => undefined)
}

main()
  .catch((e) => {
    console.error(e)
    process.exitCode = 1
  })
  .finally(() => prisma.$disconnect())
