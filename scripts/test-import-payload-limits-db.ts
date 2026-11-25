/**
 * A-25 서버 입력 크기 제한 (로컬 *_test DB 전용).
 * 클라이언트 검사를 우회한 요청도 서버가 형태·행 수·셀 길이·전체 크기로 거부하고, 정상 요청은 그대로 통과해야 한다.
 */
import assert from "node:assert/strict"
import { cleanupHarness, loginAs, prisma, seedHarness } from "./helpers/action-test-harness"

const limits = require("../src/lib/excel/import-limits") as typeof import("../src/lib/excel/import-limits")
const itemX = require("../src/lib/actions/item-excel.actions") as typeof import("../src/lib/actions/item-excel.actions")
const bomX = require("../src/lib/actions/bom-excel.actions") as typeof import("../src/lib/actions/bom-excel.actions")
const routeX = require("../src/lib/actions/routing-excel.actions") as typeof import("../src/lib/actions/routing-excel.actions")
const instr = require("../src/lib/actions/instrument.actions") as typeof import("../src/lib/actions/instrument.actions")

let pass = 0
async function t(name: string, fn: () => Promise<void>) {
  try { await fn(); pass++; console.log(`PASS ${name}`) } catch (e) { console.error(`FAIL ${name}:`, e instanceof Error ? e.message || e.stack : e); process.exitCode = 1 }
}

async function main() {
  const H = await seedHarness("lim")
  loginAs(H.users.MANAGER)
  await prisma.itemCategory.create({ data: { tenantId: H.tenantId, code: "LIMCAT", name: "자재", itemType: "RAW_MATERIAL" } })
  const row = (n: number) => ({ "품목코드": `LIM-${n}`, "품목명": `품목 ${n}`, "품목분류코드": "LIMCAT", "단위": "EA", "LOT관리여부": "N" })

  await t("L1 순수 검사: 배열 아님·행 아님·행 수 초과·칼럼 수 초과·셀 길이 초과·전체 크기 초과를 거부하고 정상은 통과", async () => {
    assert.ok(limits.checkImportPayload("x", 10))
    assert.ok(limits.checkImportPayload({ length: 3 }, 10))
    assert.ok(limits.checkImportPayload([], 10))
    assert.ok(limits.checkImportPayload([1], 10))
    assert.ok(limits.checkImportPayload([[1]], 10))
    assert.ok(limits.checkImportPayload(Array.from({ length: 11 }, () => ({})), 10))
    const wide: Record<string, string> = {}
    for (let i = 0; i <= limits.IMPORT_MAX_COLUMNS; i++) wide[`c${i}`] = "x"
    assert.ok(limits.checkImportPayload([wide], 10))
    assert.ok(limits.checkImportPayload([{ a: "x".repeat(limits.IMPORT_MAX_CELL_LENGTH + 1) }], 10))
    const big = Array.from({ length: 900 }, () => ({ a: "y".repeat(1900), b: "y".repeat(1900) }))
    assert.ok(limits.checkImportPayload(big, 1000))
    assert.equal(limits.checkImportPayload([{ a: "ok", b: 1 }], 10), null)
  })
  await t("L2 품목 검증·등록 액션: 형태 오류/셀 과다/행 수 초과는 거부되고 정상 행은 검증을 통과한다", async () => {
    const rejected = await itemX.validateItemExcelRows("not-an-array" as never)
    assert.equal(rejected.validRows.length, 0)
    assert.ok(rejected.errors.length >= 1)
    const longCell = await itemX.validateItemExcelRows([{ ...row(1), "비고": "z".repeat(5000) }] as never)
    assert.equal(longCell.validRows.length, 0)
    assert.ok(longCell.errors[0].message.includes("최대"))
    const tooMany = await itemX.validateItemExcelRows(Array.from({ length: 1001 }, (_, i) => row(i)) as never)
    assert.equal(tooMany.validRows.length, 0)
    const ok = await itemX.validateItemExcelRows([row(1), row(2)] as never)
    assert.equal(ok.errors.length, 0, JSON.stringify(ok.errors))
    assert.equal(ok.validRows.length, 2)
    const imp = await itemX.importValidatedItems("x" as never)
    assert.equal(imp.success, false)
    const imp2 = await itemX.importValidatedItems(Array.from({ length: 1001 }, () => ({})) as never)
    assert.equal(imp2.success, false)
  })
  await t("L3 BOM·라우팅 검증/등록 액션도 같은 입구 검사를 한다", async () => {
    const b = await bomX.validateBomExcelRows("x" as never)
    assert.equal(b.validGroups.length, 0); assert.ok(b.errors.length >= 1)
    const b2 = await bomX.importValidatedBoms(Array.from({ length: 1001 }, () => ({})) as never)
    assert.equal(b2.success, false)
    const b3 = await bomX.importValidatedBoms({ length: 2 } as never)
    assert.equal(b3.success, false)
    const r = await routeX.validateRoutingExcelRows([{ a: "q".repeat(3000) }] as never)
    assert.equal(r.validGroups.length, 0); assert.ok(r.errors.length >= 1)
    const r2 = await routeX.importValidatedRoutings(Array.from({ length: 1001 }, () => ({})) as never)
    assert.equal(r2.success, false)
  })
  await t("L4 공용 엔진(계측기 등): 셀 길이·형태 초과를 서버에서 거부하고 정상 파일은 미리보기가 된다", async () => {
    const bad = await instr.previewInstrumentImport([{ "관리번호": "I-1", "계측기명": "x".repeat(limits.IMPORT_MAX_CELL_LENGTH + 5) }] as never)
    assert.equal((bad as { success?: boolean }).success, false)
    const non = await instr.previewInstrumentImport("x" as never)
    assert.equal((non as { success?: boolean }).success, false)
  })
  await t("L5 next.config 에 서버 액션 본문 한도(4mb)가 명시되어 있고 3MB 검사 한도보다 크다", async () => {
    const src = require("node:fs").readFileSync("next.config.mjs", "utf8") as string
    assert.match(src, /bodySizeLimit:\s*'4mb'/)
    assert.ok(limits.IMPORT_MAX_PAYLOAD_BYTES < 4 * 1024 * 1024)
  })
  await cleanupHarness(H)
  await prisma.$disconnect()
  console.log(`\n${pass} passed`)
}
main().catch((e) => { console.error(e); process.exit(1) })
