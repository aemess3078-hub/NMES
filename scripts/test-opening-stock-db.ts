/**
 * 기초재고 엑셀 등록(D-14/H-09) 실제 PostgreSQL 검증 (로컬 테스트 DB 전용)
 *
 *   NMES_TEST_DB_CONFIRM=YES_LOCAL_TEST_DB DATABASE_URL=postgresql://…@127.0.0.1:<port>/<name>_test npm run test:opening-stock-db
 */
import assert from "node:assert/strict"
import { cleanupHarness, loginAs, prisma, seedHarness } from "./helpers/action-test-harness"

const ox = require("../src/lib/actions/opening-stock-excel.actions") as typeof import("../src/lib/actions/opening-stock-excel.actions")
const { IMPORT_CLAIM_STALE_MS } = require("../src/lib/excel/import-runner.server") as typeof import("../src/lib/excel/import-runner.server")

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
type Row = Record<string, unknown>

async function main() {
  const H = await seedHarness("os")
  const tenantId = H.tenantId
  loginAs(H.users.DEVELOPER)
  const wh = await prisma.warehouse.create({ data: { tenantId, siteId: H.siteId, code: "WH1", name: "창고1" } })
  const wh2 = await prisma.warehouse.create({ data: { tenantId, siteId: H.siteId, code: "WH2", name: "창고2" } })
  const mk = (code: string, over: Record<string, unknown> = {}) => prisma.item.create({ data: { tenantId, code, name: code, itemType: "FINISHED", uom: "EA", ...over } as never })
  const fgA = await mk("FG-A")
  const fgL = await mk("FG-L", { isLotTracked: true })
  const rm = await mk("RM-1", { itemType: "RAW_MATERIAL" })
  const O = (key: string, code: string, qty: number, n: number, over: Row = {}): Row => ({ "문서키 *": key, "품목코드 *": code, "창고코드 *": "WH1", "수량 *": qty, __rowNum: n, ...over })
  const bal = (itemId: string, warehouseId = wh.id) => prisma.inventoryBalance.findMany({ where: { tenantId, itemId, warehouseId } })
  const txs = (itemId: string) => prisma.inventoryTransaction.findMany({ where: { tenantId, itemId } })
  const makeStale = (key: string) =>
    prisma.$executeRawUnsafe(
      `UPDATE "ExcelImportRecord" SET "updatedAt" = (now() at time zone 'utc') - interval '${Math.ceil(IMPORT_CLAIM_STALE_MS / 60000) + 1} minutes' WHERE "tenantId" = $1 AND "documentKey" = $2`,
      tenantId,
      key,
    )

  await t("O1 권한: 개발자·소유자만 가능, 관리자 이하는 미리보기·등록 모두 거부(재고 변화 없음)", async () => {
    const rows = [O("OP-AUTH", "FG-A", 10, 3)]
    for (const key of ["ADMIN", "MANAGER", "OPERATOR", "VIEWER"] as const) {
      loginAs(H.users[key])
      const p = await ox.previewOpeningStockImport(rows)
      assert.equal(p.success, false, `${key} preview`)
      const r = await ox.importOpeningStock({ rows })
      assert.equal(r.success, false, `${key} import`)
    }
    assert.equal((await bal(fgA.id)).length, 0)
    assert.equal(await prisma.excelImportRecord.count({ where: { tenantId, kind: "OPENING_STOCK" } }), 0)
    loginAs(H.users.OWNER)
    const ok = await ox.previewOpeningStockImport(rows)
    assert.equal(ok.success, true)
    loginAs(H.users.DEVELOPER)
  })

  await t("O2 정상 등록: 잔고·입고 거래(OPENING_STOCK)·LOT·감사로그·완료 기록, 가짜 작업지시/생산실적 없음", async () => {
    const woBefore = await prisma.workOrder.count({ where: { tenantId } })
    const prBefore = await prisma.productionResult.count({ where: { workOrderOperation: { workOrder: { tenantId } } } })
    const rows = [O("OP-1", "FG-A", 120, 3), O("OP-1", "FG-L", 40, 4, { LOT번호: "OPEN-LOT-1" })]
    const p = await ox.previewOpeningStockImport(rows)
    assert.ok(p.success && p.data.docs[0].status === "VALID", JSON.stringify(p))
    const r = await ox.importOpeningStock({ rows })
    assert.ok(r.success && r.data.created === 1, JSON.stringify(r))
    const a = await bal(fgA.id)
    assert.equal(a.length, 1)
    assert.equal(Number(a[0].qtyOnHand), 120)
    assert.equal(Number(a[0].qtyAvailable), 120)
    const tx = await txs(fgA.id)
    assert.equal(tx.length, 1)
    assert.equal(tx[0].txType, "RECEIPT")
    assert.equal(tx[0].refType, "OPENING_STOCK")
    assert.match(tx[0].txNo, /^OPEN-\d{8}-\d{4}$/)
    const lot = await prisma.lot.findFirstOrThrow({ where: { tenantId, lotNo: "OPEN-LOT-1" } })
    assert.equal(lot.itemId, fgL.id)
    assert.equal(Number((await bal(fgL.id))[0].qtyOnHand), 40)
    const rec = await prisma.excelImportRecord.findFirstOrThrow({ where: { tenantId, kind: "OPENING_STOCK", documentKey: "OP-1" } })
    assert.equal(rec.status, "DONE")
    assert.equal(await prisma.auditLog.count({ where: { tenantId, entityType: "OpeningStock", afterData: { path: ["importRecordId"], equals: rec.id } } }), 1)
    assert.equal(await prisma.workOrder.count({ where: { tenantId } }), woBefore)
    assert.equal(await prisma.productionResult.count({ where: { workOrderOperation: { workOrder: { tenantId } } } }), prBefore)
  })

  await t("O3 재업로드는 건너뜀, 같은 문서키에 다른 내용은 거부", async () => {
    const rows = [O("OP-1", "FG-A", 120, 3), O("OP-1", "FG-L", 40, 4, { LOT번호: "OPEN-LOT-1" })]
    const again = await ox.importOpeningStock({ rows })
    assert.ok(again.success && again.data.created === 0 && again.data.skipped === 1, JSON.stringify(again))
    assert.equal((await txs(fgA.id)).length, 1)
    const changed = await ox.previewOpeningStockImport([O("OP-1", "FG-A", 999, 3)])
    assert.ok(changed.success && changed.data.docs[0].status === "INVALID" && changed.data.docs[0].issues.some((i) => /다른 내용/.test(i.message)), JSON.stringify(changed))
  })

  await t("O4 재등록 방지: 이미 기초재고가 있는 품목·창고는 새 문서키로도 등록 불가, 잔고 덮어쓰기 없음", async () => {
    const rows = [O("OP-RE", "FG-A", 500, 3)]
    const p = await ox.previewOpeningStockImport(rows)
    assert.ok(p.success && p.data.docs[0].status === "INVALID" && p.data.docs[0].issues.some((i) => /이미 재고 거래/.test(i.message)), JSON.stringify(p))
    assert.equal((await ox.importOpeningStock({ rows })).success, false)
    assert.equal(Number((await bal(fgA.id))[0].qtyOnHand), 120)
    assert.equal((await txs(fgA.id)).length, 1)
    // 다른 창고는 별도 등록 가능
    const other = await ox.importOpeningStock({ rows: [O("OP-WH2", "FG-A", 5, 3, { "창고코드 *": "WH2" })] })
    assert.ok(other.success && other.data.created === 1, JSON.stringify(other))
    assert.equal(Number((await bal(fgA.id, wh2.id))[0].qtyOnHand), 5)
  })

  await t("O5 이미 업무 재고 거래(입고 등)가 있는 품목은 등록 불가", async () => {
    await prisma.inventoryBalance.create({ data: { tenantId, siteId: H.siteId, itemId: rm.id, warehouseId: wh.id, qtyOnHand: 7, qtyAvailable: 7 } })
    await prisma.inventoryTransaction.create({ data: { tenantId, itemId: rm.id, toLocationId: wh.id, txNo: "RCV-T-1", txType: "RECEIPT", qty: 7, refType: "PURCHASE_ORDER" } })
    const p = await ox.previewOpeningStockImport([O("OP-RM", "RM-1", 3, 3)])
    assert.ok(p.success && p.data.docs[0].status === "INVALID", JSON.stringify(p))
  })

  await t("O6 검증 오류와 부분 등록 동의: LOT 규칙·중복·없는 품목/창고·수량, 동의 없으면 전부 보류", async () => {
    const g1 = await mk("FG-G1")
    const g2 = await mk("FG-G2")
    const p = await ox.previewOpeningStockImport([
      O("E1", "FG-L", 1, 3),
      O("E2", "FG-A", 1, 4, { LOT번호: "X", "창고코드 *": "WH2" }),
      O("E3", "FG-G1", 1, 5, { 수량: "", "수량 *": 0 }),
      O("E4", "NOPE", 1, 6),
      O("E5", "FG-G1", 1, 7, { "창고코드 *": "NOWH" }),
      O("E6", "FG-L", 1, 8, { LOT번호: "OPEN-LOT-1", "창고코드 *": "WH2" }),
      O("E7", "FG-G2", 1, 9), O("E7", "FG-G2", 2, 10),
    ])
    assert.ok(p.success)
    if (!p.success) return
    assert.ok(p.data.docs.every((d) => d.status === "INVALID"), JSON.stringify(p.data.docs.map((d) => [d.documentKey, d.status, d.issues.map((i) => i.message)])))
    const rows = [O("OK-1", "FG-G1", 11, 3), O("BAD-1", "FG-G2", 0, 4)]
    assert.equal((await ox.importOpeningStock({ rows })).success, false)
    assert.equal((await bal(g1.id)).length, 0)
    const part = await ox.importOpeningStock({ rows, acceptPartial: true })
    assert.ok(part.success && part.data.created === 1, JSON.stringify(part))
    assert.equal(Number((await bal(g1.id))[0].qtyOnHand), 11)
    assert.equal((await bal(g2.id)).length, 0)
  })

  await t("O7 문서 중간 실패: 문서 전체 롤백(앞 줄 잔고·LOT도 없음), 선점 해제, 문제 해결 후 같은 파일 재업로드로 1회만 등록", async () => {
    const h1 = await mk("FG-H1")
    const h2 = await mk("FG-H2", { isLotTracked: true })
    const rows = [O("OP-FAIL", "FG-H1", 5, 3), O("OP-FAIL", "FG-H2", 77, 4, { LOT번호: "FAIL-LOT" })]
    await prisma.$executeRawUnsafe('CREATE OR REPLACE FUNCTION nmes_test_fail_os() RETURNS trigger AS $fn$ BEGIN RAISE EXCEPTION $m$simulated failure os$m$; END; $fn$ LANGUAGE plpgsql')
    await prisma.$executeRawUnsafe('CREATE TRIGGER nmes_test_fail_os_trg BEFORE INSERT ON "InventoryTransaction" FOR EACH ROW WHEN (NEW.qty = 77) EXECUTE FUNCTION nmes_test_fail_os()')
    let first
    try {
      first = await ox.importOpeningStock({ rows })
    } finally {
      await prisma.$executeRawUnsafe('DROP TRIGGER IF EXISTS nmes_test_fail_os_trg ON "InventoryTransaction"')
      await prisma.$executeRawUnsafe('DROP FUNCTION IF EXISTS nmes_test_fail_os()')
    }
    assert.ok(first.success && first.data.failed === 1 && first.data.created === 0, JSON.stringify(first))
    assert.equal((await bal(h1.id)).length, 0, "앞 줄 잔고도 롤백")
    assert.equal(await prisma.lot.count({ where: { tenantId, lotNo: "FAIL-LOT" } }), 0)
    assert.equal(await prisma.excelImportRecord.count({ where: { tenantId, documentKey: "OP-FAIL" } }), 0, "선점 해제")
    const second = await ox.importOpeningStock({ rows })
    assert.ok(second.success && second.data.created === 1, JSON.stringify(second))
    assert.equal((await txs(h1.id)).length, 1)
    assert.equal((await txs(h2.id)).length, 1)
  })

  await t("O8 동시 업로드: 같은 문서는 한 번만, 같은 품목·창고를 노리는 서로 다른 문서도 한쪽만", async () => {
    const c1 = await mk("FG-C1")
    const same = [O("OP-CC", "FG-C1", 9, 3)]
    const r1 = await Promise.all([ox.importOpeningStock({ rows: same }), ox.importOpeningStock({ rows: same }), ox.importOpeningStock({ rows: same })])
    assert.equal((await txs(c1.id)).length, 1, JSON.stringify(r1))
    const c2 = await mk("FG-C2")
    const r2 = await Promise.all([ox.importOpeningStock({ rows: [O("OP-D1", "FG-C2", 4, 3)] }), ox.importOpeningStock({ rows: [O("OP-D2", "FG-C2", 6, 3)] })])
    const txc2 = await txs(c2.id)
    assert.equal(txc2.length, 1, JSON.stringify(r2))
    assert.equal(Number((await bal(c2.id))[0].qtyOnHand), Number(txc2[0].qty))
  })

  await t("O9 중단 복구: 선점만 되고 등록이 없는 오래된 CLAIMED — 재업로드가 이어서 등록", async () => {
    const s1 = await mk("FG-S1")
    const rows = [O("OP-STALE", "FG-S1", 3, 3)]
    const p = await ox.previewOpeningStockImport(rows)
    assert.ok(p.success)
    const doc = p.success ? p.data.docs[0] : null
    assert.ok(doc)
    // 선점 기록만 있는 상태를 만든다(내용 해시는 미리보기 문서와 같아야 하므로 한 번 등록 후 되돌린다)
    assert.ok((await ox.importOpeningStock({ rows })).success)
    await prisma.$transaction([
      prisma.inventoryTransaction.deleteMany({ where: { tenantId, itemId: s1.id } }),
      prisma.inventoryBalance.deleteMany({ where: { tenantId, itemId: s1.id } }),
      prisma.auditLog.deleteMany({ where: { tenantId, entityType: "OpeningStock", afterData: { path: ["documentKey"], equals: "OP-STALE" } } }),
      prisma.excelImportRecord.updateMany({ where: { tenantId, documentKey: "OP-STALE" }, data: { status: "CLAIMED", entityId: null, entityNo: null } }),
    ])
    await makeStale("OP-STALE")
    const r = await ox.importOpeningStock({ rows })
    assert.ok(r.success && r.data.created === 1, JSON.stringify(r))
    assert.equal((await txs(s1.id)).length, 1)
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
