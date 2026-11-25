/**
 * 수주·작업지시 엑셀 일괄 등록 (실제 PostgreSQL, 로컬 테스트 DB 전용)
 *
 *   NMES_TEST_DB_CONFIRM=YES_LOCAL_TEST_DB DATABASE_URL=…/nmes_v2_*_test npm run test:excel-import-db
 */
import assert from "node:assert/strict"
import {
  IMPORT_MAX_ROWS,
  cellText,
  checkImportLimits,
  groupByDocumentKey,
  normalizeHeader,
  parseDateCell,
  parseOptionalAmount,
  parsePositiveQty,
} from "../src/lib/excel/import-engine"
import { cleanupHarness, isDenied, loginAs, outcome, prisma, seedHarness } from "./helpers/action-test-harness"

const soImport = require("../src/lib/actions/sales-order-excel.actions") as typeof import("../src/lib/actions/sales-order-excel.actions")
const woImport = require("../src/lib/actions/work-order-excel.actions") as typeof import("../src/lib/actions/work-order-excel.actions")

let pass = 0
async function t(name: string, fn: () => Promise<void>) {
  try { await fn(); pass++; console.log(`PASS ${name}`) } catch (e) { console.error(`FAIL ${name}:`, (e instanceof Error ? e.message : String(e)).split("\n").join(" ")); process.exitCode = 1 }
}
const N = (v: unknown) => Number(v)
type Row = Record<string, unknown>

async function main() {
  // ── 순수 규칙 ──
  await t("U1 셀 해석: 수량·금액·날짜·헤더 정규화·수식 문자열 비실행", async () => {
    assert.equal(parsePositiveQty("12.5"), 12.5)
    assert.equal(parsePositiveQty("1,000"), 1000)
    for (const bad of ["0", "-1", "abc", "1e3", "1.1234567", "", "=1+1", null, undefined]) assert.equal(parsePositiveQty(bad), null, `수량 ${String(bad)}`)
    assert.equal(parseOptionalAmount(""), undefined)
    assert.equal(parseOptionalAmount("0"), 0)
    assert.equal(parseOptionalAmount("x"), null)
    assert.equal(parseDateCell("2026-02-28"), "2026-02-28")
    assert.equal(parseDateCell("2026/2/3"), "2026-02-03")
    assert.equal(parseDateCell("2026-02-30"), null)
    assert.equal(parseDateCell(45000), "2023-03-15") // 엑셀 날짜 일련번호
    assert.equal(parseDateCell("13/01/2026"), null)
    assert.equal(normalizeHeader("문서키 *"), "문서키")
    assert.equal(cellText("=HYPERLINK(\"http://x\")"), "=HYPERLINK(\"http://x\")") // 문자열로만 취급, 실행하지 않는다
    assert.ok(checkImportLimits(new Array(IMPORT_MAX_ROWS + 1).fill({})))
    assert.ok(checkImportLimits("not-array"))
    assert.ok(checkImportLimits([]))
    assert.equal(checkImportLimits([{ a: 1 }]), null)
    const g = groupByDocumentKey([{ 문서키: "A", __rowNum: 3 }, { 문서키: "A", __rowNum: 4 }, { 문서키: "", 품목코드: "x", __rowNum: 5 }, { 문서키: "※ 안내", __rowNum: 6 }, {}])
    assert.equal(g.groups.length, 1)
    assert.deepEqual(g.emptyKeyRows, [5])
  })

  const H = await seedHarness("xi")
  loginAs(H.users.ADMIN)
  const tenantId = H.tenantId
  const customer = await prisma.businessPartner.create({ data: { tenantId, code: "C-001", name: "고객A", partnerType: "CUSTOMER" } })
  await prisma.businessPartner.create({ data: { tenantId, code: "S-001", name: "공급사", partnerType: "SUPPLIER" } })
  const itemA = await prisma.item.create({ data: { tenantId, code: "FG-A", name: "완제품A", itemType: "FINISHED", uom: "EA" } })
  const itemB = await prisma.item.create({ data: { tenantId, code: "FG-B", name: "완제품B", itemType: "FINISHED", uom: "EA" } })
  const itemC = await prisma.item.create({ data: { tenantId, code: "FG-C", name: "BOM 없음", itemType: "FINISHED", uom: "EA" } })
  const itemD = await prisma.item.create({ data: { tenantId, code: "FG-D", name: "라우팅 모호", itemType: "FINISHED", uom: "EA" } })
  const wc = await prisma.workCenter.create({ data: { siteId: H.siteId, code: "WC", name: "wc" } })
  const mkRouting = (code: string) =>
    prisma.routing.create({ data: { tenantId, code, name: code, version: "1", status: "ACTIVE", scope: "COMMON", operations: { create: [10, 20].map((seq) => ({ seq, operationCode: `${code}-${seq}`, name: `공정${seq}`, workCenterId: wc.id, standardTime: 1 })) } } })
  await mkRouting("RT-1") // 공통 라우팅 1개 → 품목 A·B 는 하나로 정해짐
  for (const it of [itemA, itemB, itemD]) await prisma.bOM.create({ data: { tenantId, itemId: it.id, version: "1", isDefault: true, status: "ACTIVE", bomItems: { create: [{ componentItemId: (await prisma.item.create({ data: { tenantId, code: `RM-${it.code}`, name: "원자재", itemType: "RAW_MATERIAL" } })).id, seq: 1, qtyPer: 1 }] } } })

  const R = (docKey: string, over: Row = {}, n = 3): Row => ({
    "문서키 *": docKey, "고객코드 *": "C-001", "수주일 *": "2026-11-01", "납기일 *": "2026-12-01", "품목코드 *": "FG-A", "수량 *": 10, 단가: 100, 비고: "테스트", __rowNum: n, ...over,
  })
  const orderCount = () => prisma.salesOrder.count({ where: { tenantId } })

  await t("S1 정상 파일: 2문서(한 수주에 품목 2개 + 1개) 미리보기 모두 VALID → 등록 시 수주 2건 자동 확정·번호 채번", async () => {
    const rows = [R("DOC-1", {}, 3), R("DOC-1", { "품목코드 *": "FG-B", "수량 *": 5 }, 4), R("DOC-2", { "품목코드 *": "FG-A", "수량 *": 7 }, 5)]
    const p = await soImport.previewSalesOrderImport(rows)
    assert.equal(p.success, true)
    if (!p.success) return
    assert.deepEqual([p.data.summary.total, p.data.summary.valid, p.data.summary.invalid], [2, 2, 0])
    assert.equal(p.data.docs[0].items.length, 2)
    const before = await orderCount()
    const r = await soImport.importSalesOrders({ rows })
    assert.equal(r.success, true, r.success ? "" : r.error)
    if (!r.success) return
    assert.equal(r.data.created, 2, JSON.stringify(r.data.outcomes))
    assert.equal(await orderCount(), before + 2)
    const o1 = await prisma.salesOrder.findFirstOrThrow({ where: { tenantId, orderNo: r.data.outcomes[0].orderNo! }, include: { items: true } })
    assert.equal(o1.status, "CONFIRMED")
    assert.equal(o1.items.length, 2)
    assert.equal(N(o1.items.find((i) => i.itemId === itemB.id)!.qty), 5)
    assert.match(o1.orderNo, /^SO-/)
    assert.ok((await prisma.auditLog.count({ where: { tenantId, entityType: "SalesOrder", entityId: o1.id } })) >= 1)
    const records = await prisma.excelImportRecord.findMany({ where: { tenantId, kind: "SALES_ORDER", documentKey: { in: ["DOC-1", "DOC-2"] } } })
    assert.ok(records.length === 2 && records.every((x) => x.status === "DONE" && !!x.entityNo))
    // 미리보기와 등록 결과 일치(건수)
    assert.equal(r.data.created + r.data.skipped + r.data.failed, p.data.summary.total)
  })
  await t("S2 이미 등록한 파일 재업로드: 문서 중복 생성 없음(DUPLICATE·건너뜀), 같은 키에 다른 내용은 충돌 오류", async () => {
    const rows = [R("DOC-1", {}, 3), R("DOC-1", { "품목코드 *": "FG-B", "수량 *": 5 }, 4), R("DOC-2", { "품목코드 *": "FG-A", "수량 *": 7 }, 5)]
    const before = await orderCount()
    const p = await soImport.previewSalesOrderImport(rows)
    assert.equal(p.success && p.data.summary.duplicate, 2)
    const r = await soImport.importSalesOrders({ rows })
    assert.equal(r.success && r.data.skipped, 2)
    assert.equal(await orderCount(), before)
    const changed = [R("DOC-2", { "수량 *": 99 }, 3)]
    const p2 = await soImport.previewSalesOrderImport(changed)
    assert.equal(p2.success && p2.data.docs[0].status, "INVALID")
    assert.match(p2.success ? p2.data.docs[0].issues[0].message : "", /이미 다른 내용으로 등록/)
  })
  await t("S3 오류 검증: 행 번호·열 이름과 함께 모든 오류 표시, 오류가 있으면 확인 없이는 아무것도 등록하지 않음", async () => {
    const rows: Row[] = [
      R("E-1", { "고객코드 *": "NOPE" }, 3),
      R("E-2", { "품목코드 *": "FG-ZZ" }, 4),
      R("E-3", { "수량 *": 0 }, 5),
      R("E-4", { "수량 *": "열개" }, 6),
      R("E-5", { "수주일 *": "2026-02-30" }, 7),
      R("E-6", { "납기일 *": "2026-10-01" }, 8),
      R("E-7", {}, 9), R("E-7", {}, 10), // 같은 문서에 같은 품목 중복
      R("E-8", {}, 11), R("E-8", { "품목코드 *": "FG-B", "납기일 *": "2027-01-01" }, 12), // 같은 문서의 헤더 값 불일치
      R("", {}, 13), // 문서키 없음
      R("E-10", { "품목코드 *": "=1+1" }, 14), // 수식 문자열은 실행되지 않고 품목 없음 오류
      R("E-11", { 단가: "비싸다" }, 15),
    ]
    const p = await soImport.previewSalesOrderImport(rows)
    assert.equal(p.success, true)
    if (!p.success) return
    const issuesOf = (key: string) => p.data.docs.find((d) => d.documentKey === key)!.issues
    assert.ok(issuesOf("E-1").some((i) => i.rowNum === 3 && i.column === "고객코드"))
    assert.ok(issuesOf("E-2").some((i) => i.rowNum === 4 && i.column === "품목코드"))
    assert.ok(issuesOf("E-3").some((i) => i.column === "수량"))
    assert.ok(issuesOf("E-4").some((i) => i.column === "수량"))
    assert.ok(issuesOf("E-5").some((i) => i.column === "수주일"))
    assert.ok(issuesOf("E-6").some((i) => i.column === "납기일" && /빠를 수 없/.test(i.message)))
    assert.ok(issuesOf("E-7").some((i) => i.rowNum === 10 && /중복/.test(i.message)))
    assert.ok(issuesOf("E-8").some((i) => i.rowNum === 12 && i.column === "납기일"))
    assert.ok(p.data.fileIssues.some((i) => i.rowNum === 13 && i.column === "문서키"))
    assert.ok(issuesOf("E-10").some((i) => i.column === "품목코드"))
    assert.ok(issuesOf("E-11").some((i) => i.column === "단가"))
    assert.equal(p.data.summary.valid, 0)
    const before = await orderCount()
    const r = await soImport.importSalesOrders({ rows })
    assert.equal(r.success, false)
    assert.equal(await orderCount(), before)
    assert.ok(!(r.success ? "" : r.error).match(/prisma|postgres|constraint/i))
  })
  await t("S4 부분 성공은 명시 확인 시에만: 정상 문서만 등록, 오류 문서는 제외·결과에 행 번호", async () => {
    const rows = [R("P-OK", {}, 3), R("P-BAD", { "수량 *": -5 }, 4), R("P-OK2", { "품목코드 *": "FG-B" }, 5)]
    const before = await orderCount()
    assert.equal((await soImport.importSalesOrders({ rows })).success, false)
    assert.equal(await orderCount(), before)
    const r = await soImport.importSalesOrders({ rows, acceptPartial: true })
    assert.equal(r.success, true)
    if (!r.success) return
    assert.deepEqual(r.data.outcomes.map((o) => o.status), ["CREATED", "EXCLUDED", "CREATED"])
    assert.match(r.data.outcomes[1].message ?? "", /4행/)
    assert.equal(await orderCount(), before + 2)
    // 제외된 문서의 선점 기록은 없다 → 수정해서 다시 올릴 수 있다
    assert.equal(await prisma.excelImportRecord.count({ where: { tenantId, kind: "SALES_ORDER", documentKey: "P-BAD" } }), 0)
    const fixed = await soImport.importSalesOrders({ rows: [R("P-BAD", { "수량 *": 5 }, 3)] })
    assert.equal(fixed.success && fixed.data.created, 1)
  })
  await t("S5 동시 업로드: 같은 파일 4건 동시 → 문서마다 정확히 1번만 생성", async () => {
    const rows = [R("C-1", {}, 3), R("C-2", { "품목코드 *": "FG-B" }, 4), R("C-3", {}, 5)]
    const before = await orderCount()
    const results = await Promise.all([1, 2, 3, 4].map(() => soImport.importSalesOrders({ rows })))
    assert.ok(results.every((r) => r.success), JSON.stringify(results.map((r) => (r.success ? r.data.outcomes.map((o) => o.status + (o.message ? ":" + o.message : "")) : r.error))))
    assert.equal(await orderCount(), before + 3)
    assert.equal(await prisma.excelImportRecord.count({ where: { tenantId, kind: "SALES_ORDER", documentKey: { in: ["C-1", "C-2", "C-3"] }, status: "DONE" } }), 3)
  })
  await t("S6 한도·입력 방어: 501행 거부, 배열 아님 거부, 아주 긴 문자열은 잘라서 처리, 권한 없는 사용자 차단", async () => {
    const big = Array.from({ length: IMPORT_MAX_ROWS + 1 }, (_, i) => R(`BIG-${i}`, {}, i + 3))
    const p = await soImport.previewSalesOrderImport(big)
    assert.equal(p.success, false)
    assert.match(p.success ? "" : p.error, /최대 500행/)
    // @ts-expect-error 일부러 잘못된 입력
    assert.equal((await soImport.previewSalesOrderImport("x")).success, false)
    const long = await soImport.previewSalesOrderImport([R("L".repeat(500), { "고객코드 *": "C".repeat(1000) }, 3)])
    assert.equal(long.success, true)
    loginAs(H.users.VIEWER)
    const denied = await outcome(() => soImport.previewSalesOrderImport([R("V-1")]))
    assert.ok(isDenied(denied) || (denied.ok && !denied.value.success))
    const deniedImport = await outcome(() => soImport.importSalesOrders({ rows: [R("V-1")] }))
    assert.ok(isDenied(deniedImport) || (deniedImport.ok && !deniedImport.value.success))
    assert.equal(await prisma.excelImportRecord.count({ where: { tenantId, documentKey: "V-1" } }), 0)
    loginAs(H.users.ADMIN)
  })

  // ── 작업지시 ──
  const W = (docKey: string, over: Row = {}, n = 3): Row => ({ "문서키 *": docKey, "품목코드 *": "FG-A", "수량 *": 20, 납기일: "2026-12-31", __rowNum: n, ...over })
  const woCount = () => prisma.workOrder.count({ where: { tenantId } })
  await t("W1 작업지시 정상 등록: 문서마다 1건, 기본 BOM·단일 라우팅 자동 선택, 공정 생성, 작업지시·제조번호 자동 채번, 작성중 상태", async () => {
    const rows = [W("WO-1", {}, 3), W("WO-2", { "품목코드 *": "FG-B", "수량 *": 8 }, 4)]
    const p = await woImport.previewWorkOrderImport(rows)
    assert.equal(p.success && p.data.summary.valid, 2, p.success ? JSON.stringify(p.data.docs.map((d) => d.issues)) : p.error)
    const before = await woCount()
    const r = await woImport.importWorkOrders({ rows })
    assert.equal(r.success, true, r.success ? "" : r.error)
    if (!r.success) return
    assert.equal(r.data.created, 2, JSON.stringify(r.data.outcomes))
    assert.equal(await woCount(), before + 2)
    const wo = await prisma.workOrder.findFirstOrThrow({ where: { tenantId, orderNo: r.data.outcomes[0].orderNo! }, include: { operations: true } })
    assert.equal(wo.status, "DRAFT")
    assert.equal(N(wo.plannedQty), 20)
    assert.equal(wo.operations.length, 2)
    assert.ok(wo.operations.every((o) => N(o.plannedQty) === 20))
    assert.ok(!!wo.manufacturingNo)
    assert.ok((await prisma.auditLog.count({ where: { tenantId, entityType: "WorkOrder", entityId: wo.id } })) >= 1)
    const rec = await prisma.excelImportRecord.findFirstOrThrow({ where: { tenantId, kind: "WORK_ORDER", documentKey: "WO-1" } })
    assert.equal(rec.entityNo, wo.orderNo)
  })
  await t("W2 정할 수 없는 BOM·라우팅은 추정하지 않고 오류: BOM 없음 / 기본 BOM 있음+라우팅 둘(모호) / 한 키에 여러 행", async () => {
    await mkRouting("RT-2") // 이제 공통 라우팅이 2개 → 기본 라우팅이 없는 품목은 모호
    const rows = [W("WO-3", { "품목코드 *": "FG-C" }, 3), W("WO-4", { "품목코드 *": "FG-D" }, 4), W("WO-5", {}, 5), W("WO-5", {}, 6)]
    const p = await woImport.previewWorkOrderImport(rows)
    assert.equal(p.success, true)
    if (!p.success) return
    const doc = (k: string) => p.data.docs.find((d) => d.documentKey === k)!
    assert.match(doc("WO-3").issues.map((i) => i.message).join(" "), /BOM/)
    assert.match(doc("WO-4").issues.map((i) => i.message).join(" "), /라우팅/)
    assert.ok(doc("WO-5").issues.some((i) => /한 행/.test(i.message)))
    const before = await woCount()
    assert.equal((await woImport.importWorkOrders({ rows })).success, false)
    assert.equal(await woCount(), before)
  })
  await t("W3 재업로드·동시 업로드: 작업지시 중복 생성 없음", async () => {
    await prisma.routing.updateMany({ where: { tenantId, code: "RT-2" }, data: { status: "INACTIVE" } })
    const rows = [W("WO-6", {}, 3), W("WO-7", { "품목코드 *": "FG-B" }, 4)]
    const before = await woCount()
    const results = await Promise.all([1, 2, 3].map(() => woImport.importWorkOrders({ rows })))
    assert.ok(results.every((r) => r.success), JSON.stringify(results.map((r) => (r.success ? r.data.outcomes.map((o) => o.status + (o.message ? ":" + o.message : "")) : r.error))))
    assert.equal(await woCount(), before + 2)
    const again = await woImport.importWorkOrders({ rows })
    assert.equal(again.success && again.data.skipped, 2)
    assert.equal(await woCount(), before + 2)
  })


  await t("W4 P-6: BOM버전·라우팅코드 열로 선택 입력 — 지정한 값 사용, 없는 값은 선택 가능 목록과 함께 오류, 비우면 기본 정책", async () => {
    await prisma.routing.updateMany({ where: { tenantId, code: "RT-2" }, data: { status: "ACTIVE" } }) // 공통 라우팅 2개 → 기본 정책으로는 모호
    const bom2 = await prisma.bOM.create({ data: { tenantId, itemId: itemA.id, version: "2", isDefault: false, status: "ACTIVE", bomItems: { create: [{ componentItemId: (await prisma.item.findFirstOrThrow({ where: { tenantId, code: "RM-FG-A" } })).id, seq: 1, qtyPer: 2 }] } } })
    void bom2
    const rows = [
      W("P6-OK", { "BOM버전": "2", "라우팅코드": "RT-2" }, 3),
      W("P6-NOBOM", { "BOM버전": "9" }, 4),
      W("P6-NORT", { "라우팅코드": "RT-X" }, 5),
      W("P6-AMBIG", {}, 6), // 라우팅 2개·기본 없음 → 모호
    ]
    const p = await woImport.previewWorkOrderImport(rows)
    assert.equal(p.success, true)
    if (!p.success) return
    const doc = (k: string) => p.data.docs.find((d) => d.documentKey === k)!
    assert.equal(doc("P6-OK").status, "VALID")
    assert.equal(doc("P6-OK").bomVersion, "2")
    assert.equal(doc("P6-OK").routingCode, "RT-2")
    assert.ok(doc("P6-NOBOM").issues.some((i) => i.column === "BOM버전" && /선택 가능/.test(i.message)))
    assert.ok(doc("P6-NORT").issues.some((i) => i.column === "라우팅코드" && /선택 가능/.test(i.message)))
    assert.ok(doc("P6-AMBIG").issues.some((i) => /라우팅코드 열/.test(i.message)))
    const r = await woImport.importWorkOrders({ rows: [W("P6-OK", { "BOM버전": "2", "라우팅코드": "RT-2" }, 3)] })
    assert.equal(r.success && r.data.created, 1)
    const wo = await prisma.workOrder.findFirstOrThrow({ where: { tenantId, orderNo: (r.success ? r.data.outcomes[0].orderNo : "")! }, include: { bom: true, routing: true } })
    assert.equal(wo.bom.version, "2")
    assert.equal(wo.routing.code, "RT-2")
    await prisma.routing.updateMany({ where: { tenantId, code: "RT-2" }, data: { status: "INACTIVE" } })
  })
  console.log(`\n${pass} passed`)
  await cleanupHarness(H)
}
main().catch((e) => { console.error(e); process.exitCode = 1 }).finally(() => prisma.$disconnect())
