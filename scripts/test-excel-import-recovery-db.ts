/**
 * 엑셀 일괄 등록 장애·복구 (실제 PostgreSQL, 로컬 테스트 DB 전용)
 *
 *   NMES_TEST_DB_CONFIRM=YES_LOCAL_TEST_DB DATABASE_URL=…/nmes_v2_*_test npm run test:excel-import-recovery-db
 *
 * "서버가 죽었다"는 상황은 프로세스를 죽이는 대신 그 순간의 DB 상태를 직접 만들어 재현한다:
 *  - 선점만 되고 문서가 없는 상태(선점 직후·등록 전 중단)
 *  - 문서는 만들어졌는데 완료 기록이 CLAIMED 로 남은 상태(성공 직후 중단·완료 기록 유실)
 *  - 정상 응답을 받지 못해 같은 파일을 다시 올리는 상태
 */
import assert from "node:assert/strict"
import { cleanupHarness, loginAs, prisma, seedHarness } from "./helpers/action-test-harness"

// 하네스가 경로 별칭(@/)을 등록한 뒤에 불러온다
const { IMPORT_CLAIM_STALE_MS, isOutcomeUncertain, runImportDocument } = require("../src/lib/excel/import-runner.server") as typeof import("../src/lib/excel/import-runner.server")

const soImport = require("../src/lib/actions/sales-order-excel.actions") as typeof import("../src/lib/actions/sales-order-excel.actions")
const so = require("../src/lib/actions/sales-order.actions") as typeof import("../src/lib/actions/sales-order.actions")

let pass = 0
async function t(name: string, fn: () => Promise<void>) {
  try { await fn(); pass++; console.log(`PASS ${name}`) } catch (e) { console.error(`FAIL ${name}:`, (e instanceof Error ? e.message : String(e)).split("\n").join(" ")); process.exitCode = 1 }
}
type Row = Record<string, unknown>

async function main() {
  const H = await seedHarness("rc")
  loginAs(H.users.ADMIN)
  const tenantId = H.tenantId
  await prisma.businessPartner.create({ data: { tenantId, code: "C-1", name: "고객", partnerType: "CUSTOMER" } })
  const item = await prisma.item.create({ data: { tenantId, code: "FG-1", name: "완제품", itemType: "FINISHED", uom: "EA" } })
  const R = (key: string, qty = 10, n = 3): Row => ({ "문서키 *": key, "고객코드 *": "C-1", "수주일 *": "2026-11-01", "납기일 *": "2026-12-01", "품목코드 *": "FG-1", "수량 *": qty, __rowNum: n })
  const orderCount = () => prisma.salesOrder.count({ where: { tenantId } })
  const record = (key: string) => prisma.excelImportRecord.findUnique({ where: { tenantId_kind_documentKey: { tenantId, kind: "SALES_ORDER", documentKey: key } } })
  const makeStale = (key: string) => prisma.$executeRawUnsafe(`UPDATE "ExcelImportRecord" SET "updatedAt" = (now() at time zone 'utc') - interval '${Math.ceil(IMPORT_CLAIM_STALE_MS / 60000) + 1} minutes' WHERE "tenantId" = $1 AND "documentKey" = $2`, tenantId, key)
  const hashOf = async (rows: Row[]) => {
    const p = await soImport.previewSalesOrderImport(rows)
    assert.ok(p.success)
    return p.success ? p.data : null
  }
  void hashOf

  await t("R1 오류 분류: 연결 끊김·시간 초과는 '결과 불확실', 업무 규칙 오류는 '확실한 실패'", async () => {
    assert.equal(isOutcomeUncertain(Object.assign(new Error("x"), { code: "P1001" })), true)
    assert.equal(isOutcomeUncertain(new Error("Connection terminated unexpectedly")), true)
    assert.equal(isOutcomeUncertain(new Error("Transaction timed out")), true)
    assert.equal(isOutcomeUncertain(new Error("재고가 부족합니다.")), false)
    assert.equal(isOutcomeUncertain(new Error("연결된 문서가 없습니다 timeout")), false) // 한글 업무 메시지는 업무 오류
  })

  await t("R2 선점 직후 서버 중단(문서 없음): 새 CLAIMED 는 '처리 중'으로 건너뜀, 오래되면 복구해 정확히 1건 생성", async () => {
    const rows = [R("RC-1")]
    // 선점만 하고 죽은 상태를 만든다(같은 내용 해시를 쓰려면 먼저 한 번 미리보기로 해시와 같은 선점을 만든다)
    const first = await soImport.importSalesOrders({ rows })
    assert.equal(first.success && first.data.created, 1)
    const before = await orderCount()
    // 이 문서를 "선점만 된 상태"로 되돌린다: 주문·감사 연결을 지우지 않고 대신 새 문서키로 같은 상황을 만든다
    const rows2 = [R("RC-2")]
    const hash = (await prisma.excelImportRecord.findFirstOrThrow({ where: { tenantId, documentKey: "RC-1" } })).contentHash
    await prisma.excelImportRecord.create({ data: { tenantId, kind: "SALES_ORDER", documentKey: "RC-2", contentHash: hash, status: "CLAIMED", createdById: H.users.ADMIN.profileId } })
    const fresh = await soImport.importSalesOrders({ rows: rows2 })
    assert.equal(fresh.success && fresh.data.skipped, 1)
    assert.equal(await orderCount(), before)
    await makeStale("RC-2")
    const recovered = await soImport.importSalesOrders({ rows: rows2 })
    assert.equal(recovered.success && recovered.data.created, 1, JSON.stringify(recovered))
    assert.equal(await orderCount(), before + 1)
    assert.equal((await record("RC-2"))!.status, "DONE")
  })

  await t("R3 문서는 생성됐는데 완료 기록이 CLAIMED 로 남은 상태(성공 직후 중단): 감사로그 연결로 확인해 기록만 DONE, 중복 생성 없음", async () => {
    const rows = [R("RC-3", 7)]
    const imported = await soImport.importSalesOrders({ rows })
    assert.equal(imported.success && imported.data.created, 1)
    const rec = (await record("RC-3"))!
    const before = await orderCount()
    // 완료 기록 유실을 재현: 기록을 CLAIMED·오래됨으로 되돌린다(문서와 감사로그는 그대로)
    await prisma.excelImportRecord.update({ where: { id: rec.id }, data: { status: "CLAIMED", entityId: null, entityNo: null } })
    await makeStale("RC-3")
    const again = await soImport.importSalesOrders({ rows })
    assert.equal(again.success && again.data.created, 1)
    assert.equal(await orderCount(), before, "복구 중 문서가 중복 생성됨")
    const after = (await record("RC-3"))!
    assert.equal(after.status, "DONE")
    assert.equal(after.entityNo, rec.entityNo ?? after.entityNo)
    assert.ok(after.entityId)
    assert.ok(again.success && /이미 등록/.test(again.data.outcomes[0].message ?? ""))
  })

  await t("R4 업무 문서 생성은 되지만 완료 기록을 쓸 수 없으면 같은 트랜잭션이 통째로 롤백(문서 없음)", async () => {
    const before = await orderCount()
    const customer = await prisma.businessPartner.findFirstOrThrow({ where: { tenantId, code: "C-1" } })
    const site = await prisma.site.findFirstOrThrow({ where: { tenantId } })
    const input = { customerId: customer.id, orderDate: new Date(), deliveryDate: new Date(Date.now() + 86400000), status: "CONFIRMED" as const, items: [{ itemId: item.id, qty: 1 }] }
    await assert.rejects(() => so.createSalesOrder(tenantId, site.id, input, { importRecordId: "no-such-record" }))
    assert.equal(await orderCount(), before)
    // 다른 사용자가 선점한 기록으로는 완료 처리할 수 없다
    const foreign = await prisma.excelImportRecord.create({ data: { tenantId, kind: "SALES_ORDER", documentKey: "FOREIGN", contentHash: "x", status: "CLAIMED", createdById: H.users.OWNER.profileId } })
    await assert.rejects(() => so.createSalesOrder(tenantId, site.id, input, { importRecordId: foreign.id }))
    assert.equal(await orderCount(), before)
    assert.equal((await prisma.excelImportRecord.findUniqueOrThrow({ where: { id: foreign.id } })).status, "CLAIMED")
  })

  await t("R5 정상 응답 유실 후 같은 파일 재업로드: 중복 생성 없음, 이미 등록으로 표시", async () => {
    const rows = [R("RC-5", 3)]
    const a = await soImport.importSalesOrders({ rows })
    assert.equal(a.success && a.data.created, 1)
    const before = await orderCount()
    const b = await soImport.importSalesOrders({ rows })
    assert.equal(b.success && b.data.skipped, 1)
    assert.equal(await orderCount(), before)
  })

  await t("R6 여러 사용자의 동시 업로드: 같은 파일을 두 계정이 동시에 올려도 문서당 1건", async () => {
    const rows = [R("RC-6A", 4, 3), R("RC-6B", 5, 4)]
    const before = await orderCount()
    const runs = await Promise.all([H.users.ADMIN, H.users.MANAGER, H.users.OWNER, H.users.ADMIN].map(async (u) => { loginAs(u); return soImport.importSalesOrders({ rows }) }))
    loginAs(H.users.ADMIN)
    assert.ok(runs.every((r) => r.success || /권한/.test(r.error)))
    assert.equal(await orderCount(), before + 2)
  })

  await t("R7 오래된 CLAIMED 에 대한 동시 복구: 한 요청만 복구를 맡아 문서 1건만 생성", async () => {
    const rows = [R("RC-7", 6)]
    const first = await soImport.importSalesOrders({ rows })
    assert.equal(first.success && first.data.created, 1)
    const hash = (await record("RC-7"))!.contentHash
    await prisma.excelImportRecord.create({ data: { tenantId, kind: "SALES_ORDER", documentKey: "RC-7B", contentHash: hash, status: "CLAIMED", createdById: H.users.ADMIN.profileId } })
    await makeStale("RC-7B")
    const rowsB = [R("RC-7B", 6)]
    const before = await orderCount()
    const results = await Promise.all([1, 2, 3, 4].map(() => soImport.importSalesOrders({ rows: rowsB })))
    assert.ok(results.every((r) => r.success))
    assert.equal(await orderCount(), before + 1)
  })

  await t("R8 같은 문서키에 다른 내용(오래된 CLAIMED 포함)은 충돌 — 선점 기록을 지우지 않는다", async () => {
    await prisma.excelImportRecord.create({ data: { tenantId, kind: "SALES_ORDER", documentKey: "RC-8", contentHash: "other-content", status: "CLAIMED", createdById: H.users.ADMIN.profileId } })
    await makeStale("RC-8")
    const p = await soImport.previewSalesOrderImport([R("RC-8", 9)])
    assert.equal(p.success && p.data.docs[0].status, "INVALID")
    const r = await soImport.importSalesOrders({ rows: [R("RC-8", 9)], acceptPartial: true })
    assert.equal(r.success && r.data.created, 0)
    assert.ok(await record("RC-8"), "선점 기록이 삭제됨")
  })

  await t("R9 실행기 단위: 업무 규칙 오류는 선점 해제(재시도 가능), 결과 불확실 오류는 CLAIMED 유지(삭제 금지)", async () => {
    const actor = { profileId: H.users.ADMIN.profileId, name: "t" }
    const certain = await runImportDocument({ tenantId, kind: "TEST", documentKey: "U-1", contentHash: "h", actor, strategy: "IDEMPOTENT_RERUN", execute: async () => { throw new Error("업무 규칙 위반입니다.") } })
    assert.equal(certain.status, "FAILED")
    assert.equal(await prisma.excelImportRecord.count({ where: { tenantId, kind: "TEST", documentKey: "U-1" } }), 0)
    const uncertain = await runImportDocument({ tenantId, kind: "TEST", documentKey: "U-2", contentHash: "h", actor, strategy: "IDEMPOTENT_RERUN", execute: async () => { throw Object.assign(new Error("db down"), { code: "P1001" }) } })
    assert.equal(uncertain.status, "FAILED")
    assert.equal((await prisma.excelImportRecord.findFirstOrThrow({ where: { tenantId, kind: "TEST", documentKey: "U-2" } })).status, "CLAIMED")
    // 불확실로 남은 기록은 오래되면 같은 요청 ID 로 다시 실행해 완료한다(멱등 전략)
    await makeStale("U-2")
    const calls: string[] = []
    const resumed = await runImportDocument({ tenantId, kind: "TEST", documentKey: "U-2", contentHash: "h", actor, strategy: "IDEMPOTENT_RERUN", execute: async (id) => { calls.push(id); return { entityNo: "N-1" } } })
    assert.equal(resumed.status, "RECOVERED")
    assert.equal(calls.length, 1)
    assert.equal((await prisma.excelImportRecord.findFirstOrThrow({ where: { tenantId, kind: "TEST", documentKey: "U-2" } })).status, "DONE")
  })

  console.log(`\n${pass} passed`)
  await cleanupHarness(H)
}
main().catch((e) => { console.error(e); process.exitCode = 1 }).finally(() => prisma.$disconnect())
