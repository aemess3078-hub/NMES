/**
 * 재고현황·자재재고현황 서버 검색·페이지네이션 실제 PostgreSQL 검증 (로컬 테스트 DB 전용)
 *
 *   NMES_TEST_DB_CONFIRM=YES_LOCAL_TEST_DB DATABASE_URL=postgresql://…@127.0.0.1:<port>/<name>_test npm run test:stock-search-db
 */
import assert from "node:assert/strict"
import { cleanupHarness, prisma, seedHarness } from "./helpers/action-test-harness"

const q = require("../src/lib/inventory/stock-query.server") as typeof import("../src/lib/inventory/stock-query.server")
const params = require("../src/lib/inventory/stock-search-params") as typeof import("../src/lib/inventory/stock-search-params")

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
  const H = await seedHarness("ss")
  const H2 = await seedHarness("st") // 다른 테넌트(격리 확인)
  const tenantId = H.tenantId
  const site2 = await prisma.site.create({ data: { tenantId, code: "S2", name: "제2공장" } })
  const whA = await prisma.warehouse.create({ data: { tenantId, siteId: H.siteId, code: "WA", name: "A창고" } })
  const whB = await prisma.warehouse.create({ data: { tenantId, siteId: site2.id, code: "WB", name: "B창고" } })
  const mk = (code: string, name: string, over: Record<string, unknown> = {}) =>
    prisma.item.create({ data: { tenantId, code, name, itemType: "RAW_MATERIAL", uom: "EA", ...over } as never })
  const bal = (itemId: string, warehouseId: string, qty: number, lotId: string | null = null, hold = 0) =>
    prisma.inventoryBalance.create({ data: { tenantId, siteId: warehouseId === whB.id ? site2.id : H.siteId, itemId, warehouseId, lotId, qtyOnHand: qty, qtyAvailable: qty - hold, qtyHold: hold } })
  const mkLot = (itemId: string, lotNo: string) => prisma.lot.create({ data: { tenantId, itemId, lotNo, status: "ACTIVE" } })

  const steel = await mk("RM-STEEL", "강판 SPCC", { spec: "1.2T x 1219", isLotTracked: true })
  const pct = await mk("RM-PCT", "100% 순도 원료")
  const und = await mk("RM-UND", "a_b 부품")
  const bs = await mk("RM-BS", "경로\\표기 부품")
  const quote = await mk("RM-Q", "O'Brien '; DROP TABLE x; -- 부품")
  const fg = await mk("FG-1", "완제품1", { itemType: "FINISHED" })
  const semiPo = await mk("SM-PO", "구매반제품", { itemType: "SEMI_FINISHED" })
  const semiOwn = await mk("SM-OWN", "자체반제품", { itemType: "SEMI_FINISHED" })
  const zero = await mk("RM-ZERO", "재고0품목")
  const lotS1 = await mkLot(steel.id, "COIL-0001")
  const lotS2 = await mkLot(steel.id, "COIL-0002")
  await bal(steel.id, whA.id, 100, lotS1.id)
  await bal(steel.id, whB.id, 50, lotS2.id, 5)
  await bal(steel.id, whA.id, 7, null) // LOT 관리 품목의 LOT 미지정 재고
  await bal(pct.id, whA.id, 10)
  await bal(und.id, whA.id, 20)
  await bal(bs.id, whA.id, 30)
  await bal(quote.id, whA.id, 40)
  await bal(fg.id, whA.id, 5)
  await bal(semiPo.id, whA.id, 6)
  await bal(semiOwn.id, whA.id, 8)
  await bal(zero.id, whA.id, 0)
  await prisma.inventoryTransaction.create({ data: { tenantId, itemId: semiPo.id, toLocationId: whA.id, txNo: "RCV-SS-1", txType: "RECEIPT", qty: 6, refType: "PURCHASE_ORDER" } })
  const codes = (r: { groups: Array<{ itemCode: string }> }) => r.groups.map((g) => g.itemCode)

  await t("S1 기본 조회: 재고 0 품목은 숨김, 합계는 품목별 행 합과 일치, LOT 미지정 재고 집계", async () => {
    const r = await q.queryStockPage(tenantId, { scope: "ALL" })
    assert.ok(!codes(r).includes("RM-ZERO"))
    const steelG = r.groups.find((g) => g.itemCode === "RM-STEEL")!
    assert.equal(steelG.totalQtyOnHand, 157)
    assert.equal(steelG.totalQtyAvailable, 152)
    assert.equal(steelG.totalQtyHold, 5)
    assert.equal(steelG.lotCount, 2)
    assert.equal(steelG.warehouseCount, 2)
    assert.equal(steelG.hasUnlottedStock, true)
    assert.equal(steelG.balances.length, 3)
    assert.equal(r.totals.unlottedOnHand, 7)
    assert.equal(r.totals.unlottedLines, 1)
    assert.equal(r.totals.onHand, 157 + 10 + 20 + 30 + 40 + 5 + 6 + 8)
    const inc = await q.queryStockPage(tenantId, { scope: "ALL", includeZero: true })
    assert.ok(codes(inc).includes("RM-ZERO"))
  })

  await t("S2 특수문자 검색은 문자 그대로(% _ \\ ' 와일드카드·SQL 주입 없음)", async () => {
    assert.deepEqual(codes(await q.queryStockPage(tenantId, { scope: "ALL", q: "%" })), ["RM-PCT"])
    assert.deepEqual(codes(await q.queryStockPage(tenantId, { scope: "ALL", q: "_" })), ["RM-UND"])
    assert.deepEqual(codes(await q.queryStockPage(tenantId, { scope: "ALL", q: "\\" })), ["RM-BS"])
    assert.deepEqual(codes(await q.queryStockPage(tenantId, { scope: "ALL", q: "'; DROP TABLE x; --" })), ["RM-Q"])
    assert.equal((await q.queryStockPage(tenantId, { scope: "ALL", q: "zzz-없음" })).total, 0)
    assert.ok((await prisma.item.count({ where: { tenantId } })) >= 9, "테이블이 그대로 있다")
  })

  await t("S3 검색 대상: 품목코드·품목명·규격·LOT번호·창고명, 대소문자 무시, 공백은 AND", async () => {
    assert.deepEqual(codes(await q.queryStockPage(tenantId, { scope: "ALL", q: "rm-steel" })), ["RM-STEEL"])
    assert.deepEqual(codes(await q.queryStockPage(tenantId, { scope: "ALL", q: "1219" })), ["RM-STEEL"])
    assert.deepEqual(codes(await q.queryStockPage(tenantId, { scope: "ALL", q: "COIL-0002" })), ["RM-STEEL"])
    assert.deepEqual(codes(await q.queryStockPage(tenantId, { scope: "ALL", q: "B창고" })), ["RM-STEEL"])
    assert.deepEqual(codes(await q.queryStockPage(tenantId, { scope: "ALL", q: "강판 coil-0001" })), ["RM-STEEL"])
    assert.equal((await q.queryStockPage(tenantId, { scope: "ALL", q: "강판 순도" })).total, 0)
  })

  await t("S4 사이트·창고 필터는 행 단위로 적용되고 그룹 합계도 그 행만으로 다시 계산", async () => {
    const onlyB = await q.queryStockPage(tenantId, { scope: "ALL", siteId: site2.id })
    assert.deepEqual(codes(onlyB), ["RM-STEEL"])
    assert.equal(onlyB.groups[0].totalQtyOnHand, 50)
    assert.equal(onlyB.groups[0].balances.length, 1)
    const wh = await q.queryStockPage(tenantId, { scope: "ALL", warehouseId: whA.id, q: "COIL" })
    assert.equal(wh.groups[0].totalQtyOnHand, 107)
    assert.equal(wh.totals.onHand, 107)
    // 필터를 통과한 행에만 검색이 적용된다: B창고만 보면서 COIL-0001(A창고) 을 찾으면 결과 없음
    assert.equal((await q.queryStockPage(tenantId, { scope: "ALL", siteId: site2.id, q: "COIL-0001" })).total, 0)
    assert.deepEqual(codes(await q.queryStockPage(tenantId, { scope: "ALL", itemTypes: ["FINISHED"] })), ["FG-1"])
  })

  await t("S5 자재재고 범위: 원자재·소모품 + 구매입고된 반제품만(완제품·자체 반제품 제외)", async () => {
    const r = await q.queryStockPage(tenantId, { scope: "MATERIAL" })
    const c = codes(r)
    assert.ok(c.includes("RM-STEEL") && c.includes("SM-PO"))
    assert.ok(!c.includes("FG-1") && !c.includes("SM-OWN"))
    const steelG = r.groups.find((g) => g.itemCode === "RM-STEEL")!
    assert.ok(steelG.balances.some((b) => b.lastReceiptAt === null)) // 최근 입고/출고 일자 필드가 채워진다(없으면 null)
  })

  await t("S6 정렬: 현재고 많은 순, 품목명 순, 동률은 품목코드 순", async () => {
    const r = await q.queryStockPage(tenantId, { scope: "ALL", sort: "onHand", dir: "desc" })
    assert.equal(r.groups[0].itemCode, "RM-STEEL")
    const vals = r.groups.map((g) => g.totalQtyOnHand)
    assert.deepEqual(vals, [...vals].sort((a, b) => b - a))
    const byName = await q.queryStockPage(tenantId, { scope: "ALL", sort: "name" })
    assert.equal(byName.total, r.total)
    assert.deepEqual(new Set(codes(byName)), new Set(codes(r)))
    const avail = await q.queryStockPage(tenantId, { scope: "ALL", sort: "available", dir: "desc" })
    const av = avail.groups.map((g) => g.totalQtyAvailable)
    assert.deepEqual(av, [...av].sort((a, b) => b - a))
  })

  await t("S7 다른 테넌트의 재고는 보이지 않는다", async () => {
    const other = await q.queryStockPage(H2.tenantId, { scope: "ALL" })
    assert.equal(other.total, 0)
    assert.equal((await q.queryStockPage(tenantId, { scope: "ALL", q: "RM-STEEL" })).total, 1)
  })

  await t("S8 URL 쿼리 해석: 잘못된 값은 기본값으로, 페이지는 1 이상", async () => {
    const s = params.parseStockSearchParams({ q: "abc", site: "x", wh: "y", zero: "1", types: "RAW_MATERIAL,FINISHED", sort: "evil", dir: "desc", page: "-3" })
    assert.deepEqual([s.q, s.siteId, s.warehouseId, s.includeZero, s.itemTypes, s.sort, s.dir, s.page], ["abc", "x", "y", true, ["RAW_MATERIAL", "FINISHED"], "code", "desc", 1])
    const d = params.parseStockSearchParams({})
    assert.deepEqual([d.q, d.siteId, d.includeZero, d.page, d.sort], ["", "all", false, 1, "code"])
  })

  // ── 대용량: 품목 5,000 × 잔고 2행 = 10,000 라인 ──
  await t("S9 대용량 10,000 라인: 페이지 분할(중복·누락 없음), 전체 합계 = 페이지 합계의 합, 응답 시간", async () => {
    const N = 5000
    const items = Array.from({ length: N }, (_, i) => ({ tenantId, code: `BULK-${String(i).padStart(5, "0")}`, name: `대량품목 ${i}`, itemType: "RAW_MATERIAL" as const, uom: "EA" as const }))
    await prisma.item.createMany({ data: items })
    const created = await prisma.item.findMany({ where: { tenantId, code: { startsWith: "BULK-" } }, select: { id: true, code: true } })
    const rows = created.flatMap((it, i) => [
      { tenantId, siteId: H.siteId, itemId: it.id, warehouseId: whA.id, qtyOnHand: (i % 9) + 1, qtyAvailable: (i % 9) + 1, qtyHold: 0 },
      { tenantId, siteId: site2.id, itemId: it.id, warehouseId: whB.id, qtyOnHand: 2, qtyAvailable: 2, qtyHold: 0 },
    ])
    await prisma.inventoryBalance.createMany({ data: rows })
    // 방금 대량 적재한 테이블은 통계가 없어 계획이 달라진다. 운영 DB 는 autovacuum 이 하는 일을 테스트에서는 직접 한다.
    await prisma.$executeRawUnsafe('ANALYZE "InventoryBalance"')
    await prisma.$executeRawUnsafe('ANALYZE "Item"')
    const started = Date.now()
    const first = await q.queryStockPage(tenantId, { scope: "ALL", q: "BULK", pageSize: 100, page: 1 })
    const elapsed = Date.now() - started
    console.log(`   · 10,000 라인 검색(첫 페이지 100) ${elapsed}ms, 전체 ${first.total}종`)
    assert.equal(first.total, N)
    assert.equal(first.totalPages, 50)
    assert.equal(first.groups.length, 100)
    assert.ok(elapsed < 3000, `응답이 너무 느립니다: ${elapsed}ms`)
    const seen = new Set<string>()
    let sum = 0
    for (let page = 1; page <= first.totalPages; page++) {
      const r = await q.queryStockPage(tenantId, { scope: "ALL", q: "BULK", pageSize: 100, page })
      for (const g of r.groups) {
        assert.ok(!seen.has(g.itemCode), `중복: ${g.itemCode}`)
        seen.add(g.itemCode)
        sum += g.totalQtyOnHand
        assert.equal(g.balances.length, 2)
      }
    }
    assert.equal(seen.size, N)
    assert.equal(sum, first.totals.onHand, "페이지 합의 총합 = 전체 합계")
    assert.equal(first.pageTotals.items, 100)
    const last = await q.queryStockPage(tenantId, { scope: "ALL", q: "BULK", pageSize: 100, page: 999 })
    assert.equal(last.page, 50)
  })

  await t("S10 전체 엑셀: 상한 이내는 전체를 주고(페이지 구분 없음), 상한을 넘으면 잘라 주지 않고 거부", async () => {
    const ok = await q.exportStockGroups(tenantId, { scope: "ALL", q: "BULK" })
    assert.ok(ok.ok && ok.groupsCount === 5000 && ok.lines === 10000, JSON.stringify(ok.ok ? { g: ok.groupsCount } : ok))
    // 상한(20,000라인) 초과: 잔고를 더 넣는다(품목당 세 번째 창고 행)
    const whC = await prisma.warehouse.create({ data: { tenantId, siteId: H.siteId, code: "WC", name: "C창고" } })
    const items = await prisma.item.findMany({ where: { tenantId, code: { startsWith: "BULK-" } }, select: { id: true } })
    await prisma.inventoryBalance.createMany({ data: items.map((it) => ({ tenantId, siteId: H.siteId, itemId: it.id, warehouseId: whC.id, qtyOnHand: 1, qtyAvailable: 1, qtyHold: 0 })) })
    const wh4 = await prisma.warehouse.create({ data: { tenantId, siteId: H.siteId, code: "WD", name: "D창고" } })
    await prisma.inventoryBalance.createMany({ data: items.map((it) => ({ tenantId, siteId: H.siteId, itemId: it.id, warehouseId: wh4.id, qtyOnHand: 1, qtyAvailable: 1, qtyHold: 0 })) })
    const over = await q.exportStockGroups(tenantId, { scope: "ALL", q: "BULK" })
    assert.equal(over.ok, true) // 5,000 × 4 = 20,000 = 상한 이하
    const extra = await prisma.warehouse.create({ data: { tenantId, siteId: H.siteId, code: "WE", name: "E창고" } })
    await prisma.inventoryBalance.createMany({ data: items.slice(0, 5).map((it) => ({ tenantId, siteId: H.siteId, itemId: it.id, warehouseId: extra.id, qtyOnHand: 1, qtyAvailable: 1, qtyHold: 0 })) })
    const refused = await q.exportStockGroups(tenantId, { scope: "ALL", q: "BULK" })
    assert.equal(refused.ok, false)
    assert.ok(!refused.ok && refused.lines > refused.max)
    // 범위를 좁히면 다시 가능
    const narrowed = await q.exportStockGroups(tenantId, { scope: "ALL", q: "BULK-0000" })
    assert.ok(narrowed.ok)
  })

  console.log(`\n${pass} passed`)
  await cleanupHarness(H).catch(() => undefined)
  await cleanupHarness(H2).catch(() => undefined)
}

main()
  .catch((e) => {
    console.error(e)
    process.exitCode = 1
  })
  .finally(() => prisma.$disconnect())
