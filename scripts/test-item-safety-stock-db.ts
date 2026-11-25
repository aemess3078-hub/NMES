/**
 * D-06 안전재고를 품목 마스터(등록·수정)와 품목 엑셀(등록)에서 관리한다 (로컬 *_test DB 전용).
 */
import assert from "node:assert/strict"
import { cleanupHarness, loginAs, prisma, seedHarness } from "./helpers/action-test-harness"

const itemA = require("../src/lib/actions/item.actions") as typeof import("../src/lib/actions/item.actions")
const itemX = require("../src/lib/actions/item-excel.actions") as typeof import("../src/lib/actions/item-excel.actions")
const sup = require("../src/lib/actions/item-supplier.actions") as typeof import("../src/lib/actions/item-supplier.actions")

let pass = 0
async function t(name: string, fn: () => Promise<void>) {
  try { await fn(); pass++; console.log(`PASS ${name}`) } catch (e) { console.error(`FAIL ${name}:`, e instanceof Error ? e.message || e.stack : e); process.exitCode = 1 }
}

async function main() {
  const H = await seedHarness("ss")
  loginAs(H.users.MANAGER)
  const cat = await prisma.itemCategory.create({ data: { tenantId: H.tenantId, code: "SSCAT", name: "자재", itemType: "RAW_MATERIAL" } })
  const form = (code: string, extra: Record<string, unknown> = {}) => ({
    code, name: `품목 ${code}`, categoryId: cat.id, itemGroupId: null, uom: "EA", spec: null, isLotTracked: false, isSerialTracked: false,
    lotNumberingType: "DEFAULT", lotPrefix: null, manualLotPolicy: "ALLOWED", status: "ACTIVE", defaultWarehouseId: null, ...extra,
  }) as never
  const stock = async (id: string) => String((await prisma.item.findUniqueOrThrow({ where: { id } })).safetyStock)

  await t("S1 품목 등록 화면 경로: 안전재고 입력값이 저장되고 감사로그에 남는다(미입력은 0)", async () => {
    const a = await itemA.createItem(form("SS-1", { safetyStock: "12.5" }))
    assert.equal(Number(await stock(a.id)), 12.5)
    const b = await itemA.createItem(form("SS-2"))
    assert.equal(Number(await stock(b.id)), 0)
    const log = await prisma.auditLog.findFirst({ where: { tenantId: H.tenantId, entityType: "Item", entityId: a.id, action: "CREATE" } })
    assert.equal(Number((log?.afterData as { safetyStock?: string })?.safetyStock), 12.5)
  })
  await t("S2 수정: 값 변경·빈 값은 기존 값 유지·감사로그 전후 값", async () => {
    const a = await prisma.item.findFirstOrThrow({ where: { tenantId: H.tenantId, code: "SS-1" } })
    await itemA.updateItem(a.id, form("SS-1", { safetyStock: "30" }))
    assert.equal(Number(await stock(a.id)), 30)
    await itemA.updateItem(a.id, form("SS-1", { safetyStock: "" }))
    assert.equal(Number(await stock(a.id)), 30)
    const log = await prisma.auditLog.findFirst({ where: { tenantId: H.tenantId, entityType: "Item", entityId: a.id, action: "UPDATE" }, orderBy: { actedAt: "asc" } })
    assert.equal(Number((log?.beforeData as { safetyStock?: string })?.safetyStock), 12.5)
    assert.equal(Number((log?.afterData as { safetyStock?: string })?.safetyStock), 30)
  })
  await t("S3 음수·문자·소수 7자리는 거부된다(등록/수정 모두)", async () => {
    await assert.rejects(() => itemA.createItem(form("SS-3", { safetyStock: "-1" })), /INVALID_SAFETY_STOCK/)
    await assert.rejects(() => itemA.createItem(form("SS-3", { safetyStock: "abc" })), /INVALID_SAFETY_STOCK/)
    await assert.rejects(() => itemA.createItem(form("SS-3", { safetyStock: "1.1234567" })), /INVALID_SAFETY_STOCK/)
    assert.equal(await prisma.item.count({ where: { tenantId: H.tenantId, code: "SS-3" } }), 0)
    const a = await prisma.item.findFirstOrThrow({ where: { tenantId: H.tenantId, code: "SS-1" } })
    await assert.rejects(() => itemA.updateItem(a.id, form("SS-1", { safetyStock: "-5" })), /INVALID_SAFETY_STOCK/)
    assert.equal(Number(await stock(a.id)), 30)
  })
  await t("S4 품목 엑셀: 안전재고 열 검증(정상·빈칸·음수·문자)과 등록 반영", async () => {
    const base = (code: string, safe: unknown) => ({ "품목코드": code, "품목명": `엑셀 ${code}`, "품목분류코드": "SSCAT", "단위": "EA", "LOT관리여부": "N", "안전재고": safe })
    const bad = await itemX.validateItemExcelRows([base("XL-1", "-3"), base("XL-2", "abc")] as never)
    assert.equal(bad.validRows.length, 0)
    assert.equal(bad.errors.filter((e) => e.column === "안전재고").length, 2)
    const ok = await itemX.validateItemExcelRows([base("XL-1", "1,250.5"), base("XL-2", ""), base("XL-3", 7)] as never)
    assert.equal(ok.errors.length, 0, JSON.stringify(ok.errors))
    const r = await itemX.importValidatedItems(ok.validRows)
    assert.equal(r.success, true)
    const rows = await prisma.item.findMany({ where: { tenantId: H.tenantId, code: { startsWith: "XL-" } }, orderBy: { code: "asc" } })
    assert.deepEqual(rows.map((x) => Number(x.safetyStock)), [1250.5, 0, 7])
    // 클라이언트가 조작한 음수 값은 서버 재검증에서 거부
    const forged = await itemX.importValidatedItems([{ ...ok.validRows[0], code: "XL-9", safetyStock: "-1" }] as never)
    assert.equal(forged.success, false)
  })
  await t("S5 엑셀 열이 없는 기존 양식(안전재고 칸 없음)도 그대로 등록되고, MRP 화면의 별도 저장(setItemSafetyStock)과 값이 일치한다", async () => {
    const legacy = await itemX.validateItemExcelRows([{ "품목코드": "LG-1", "품목명": "예전 양식", "품목분류코드": "SSCAT", "단위": "EA", "LOT관리여부": "N" }] as never)
    assert.equal(legacy.errors.length, 0)
    assert.equal((await itemX.importValidatedItems(legacy.validRows)).success, true)
    const it = await prisma.item.findFirstOrThrow({ where: { tenantId: H.tenantId, code: "LG-1" } })
    assert.equal(Number(await stock(it.id)), 0)
    const res = await sup.setItemSafetyStock(it.id, 44)
    assert.equal(res.success, true)
    assert.equal(Number(await stock(it.id)), 44)
  })
  await cleanupHarness(H)
  await prisma.$disconnect()
  console.log(`\n${pass} passed`)
}
main().catch((e) => { console.error(e); process.exit(1) })
