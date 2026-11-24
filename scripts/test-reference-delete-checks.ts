/**
 * A-26: RESTRICT FK 삭제 사전검증 (실제 로컬 PostgreSQL *_test)
 * 참조가 있는 품목 삭제는 FK 오류(P2003)가 아니라 사유가 담긴 결과로 거부되고, 참조 없는 품목은 삭제된다.
 */
import assert from "node:assert/strict"
import { cleanupHarness, loginAs, prisma, seedHarness } from "./helpers/action-test-harness"

let passed = 0
function ok(value: unknown, label: string) { assert.ok(value, label); passed += 1; console.log(`PASS ${label}`) }

async function main() {
  const h = await seedHarness("p1ref")
  const items = require("../src/lib/actions/item.actions") as typeof import("../src/lib/actions/item.actions")
  try {
    const free = await prisma.item.create({ data: { tenantId: h.tenantId, code: "FREE", name: "free", itemType: "RAW_MATERIAL" } })
    const used = await prisma.item.create({ data: { tenantId: h.tenantId, code: "USED", name: "used", itemType: "RAW_MATERIAL" } })
    const warehouse = await prisma.warehouse.create({ data: { tenantId: h.tenantId, siteId: h.siteId, code: "W", name: "W" } })
    const supplier = await prisma.businessPartner.create({ data: { tenantId: h.tenantId, code: "S", name: "S", partnerType: "SUPPLIER" } })
    await prisma.purchaseOrder.create({
      data: { tenantId: h.tenantId, siteId: h.siteId, supplierId: supplier.id, orderNo: "REF-PO-1", orderDate: new Date(), expectedDate: new Date(), status: "ORDERED", items: { create: [{ itemId: used.id, qty: 1, unitPrice: 1 }] } },
    })
    await prisma.inventoryTransaction.create({ data: { tenantId: h.tenantId, itemId: used.id, toLocationId: warehouse.id, txNo: "REF-TX-1", txType: "RECEIPT", qty: 1 } })

    loginAs(h.users.OWNER)
    const blocked = await items.deleteItem(used.id)
    ok(!blocked.success && blocked.inUse === true && !!blocked.detail, "참조(발주·입출고)가 있는 품목: 삭제 거부 + 사유 반환")
    ok(!blocked.success && !/prisma|foreign key|P2003|constraint/i.test(blocked.error), "거부 메시지에 내부 오류(FK/Prisma) 문구가 없다")
    ok((await prisma.item.count({ where: { id: used.id } })) === 1, "거부된 품목은 그대로 존재")

    const deleted = await items.deleteItem(free.id)
    ok(deleted.success === true && (await prisma.item.count({ where: { id: free.id } })) === 0, "참조 없는 품목은 삭제된다")
    ok((await prisma.auditLog.count({ where: { tenantId: h.tenantId, entityType: "Item", entityId: free.id, action: "DELETE" } })) === 1, "삭제 감사로그 기록")

    const missing = await items.deleteItem("no-such-item")
    ok(!missing.success, "없는 품목은 안전하게 거부")

    loginAs(h.users.VIEWER)
    const denied = await items.deleteItem(used.id)
    ok(!denied.success && /권한/.test(denied.error), "VIEWER: 삭제 권한 없음(결과로 반환)")

    console.log(`\nreference delete checks: ${passed} PASS`)
  } finally {
    const t = h.tenantId
    for (const op of [
      () => prisma.inventoryTransaction.deleteMany({ where: { tenantId: t } }),
      () => prisma.purchaseOrderItem.deleteMany({ where: { purchaseOrder: { tenantId: t } } }),
      () => prisma.purchaseOrder.deleteMany({ where: { tenantId: t } }),
      () => prisma.item.deleteMany({ where: { tenantId: t } }),
      () => prisma.warehouse.deleteMany({ where: { tenantId: t } }),
      () => prisma.businessPartner.deleteMany({ where: { tenantId: t } }),
    ]) await op().catch(() => undefined)
    await cleanupHarness(h)
    await prisma.$disconnect()
  }
}
main().catch((e) => { console.error(e); process.exit(1) })
