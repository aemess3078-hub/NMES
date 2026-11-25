/**
 * 외주출고 엑셀 일괄 등록(D-13) 실제 PostgreSQL 검증 (로컬 테스트 DB 전용)
 *
 *   NMES_TEST_DB_CONFIRM=YES_LOCAL_TEST_DB DATABASE_URL=postgresql://…@127.0.0.1:<port>/<name>_test npm run test:outsourcing-excel-db
 *
 * 개별 외주출고와 같은 코드(outsourcing-issue.server)를 쓰는지, 문서 단위 전체 롤백·부분등록 동의·중복·경쟁·중단 복구를 확인한다.
 */
import assert from "node:assert/strict"
import { cleanupHarness, loginAs, prisma, seedHarness } from "./helpers/action-test-harness"

const x = require("../src/lib/actions/outsourcing-excel.actions") as typeof import("../src/lib/actions/outsourcing-excel.actions")
const os = require("../src/lib/actions/outsourcing.actions") as typeof import("../src/lib/actions/outsourcing.actions")
const { IMPORT_CLAIM_STALE_MS } = require("../src/lib/excel/import-runner.server") as typeof import("../src/lib/excel/import-runner.server")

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
type Row = Record<string, unknown>

async function main() {
  const H = await seedHarness("ox")
  loginAs(H.users.OWNER)
  const tenantId = H.tenantId
  const wc = await prisma.workCenter.create({ data: { siteId: H.siteId, code: "WC", name: "WC", kind: "ASSEMBLY" } })
  const supplier = await prisma.businessPartner.create({ data: { tenantId, code: "SUP", name: "외주처A", partnerType: "SUPPLIER" } })
  const mainItem = await prisma.item.create({ data: { tenantId, code: "FG-1", name: "FG-1", itemType: "FINISHED", uom: "EA" } })
  let seq = 0
  const itemSeq: Record<string, Awaited<ReturnType<typeof prisma.item.create>>> = {}
  async function itemOf(code: string) {
    return (itemSeq[code] ??= await prisma.item.create({ data: { tenantId, code, name: code, itemType: "FINISHED", uom: "EA" } }))
  }
  async function mkWip(qty: number, mfg: string, itemCode = "FG-1") {
    const item = itemCode === "FG-1" ? mainItem : await itemOf(itemCode)
    const n = ++seq
    const routing = await prisma.routing.create({ data: { tenantId, code: `RT${n}`, name: "RT", version: "1", status: "ACTIVE", scope: "COMMON" } })
    const bom = await prisma.bOM.create({ data: { tenantId, itemId: item.id, version: `v${n}`, status: "ACTIVE" } })
    const wo = await prisma.workOrder.create({ data: { tenantId, siteId: H.siteId, itemId: item.id, bomId: bom.id, routingId: routing.id, orderNo: `WO-X${n}`, plannedQty: qty, status: "RELEASED", manufacturingNo: mfg } })
    const r = await prisma.routingOperation.create({ data: { routingId: routing.id, seq: 10, operationCode: `OPX${n}`, name: "외주공정", workCenterId: wc.id, standardTime: 1 } })
    const op = await prisma.workOrderOperation.create({ data: { workOrderId: wo.id, routingOperationId: r.id, seq: 10, plannedQty: qty } })
    const wip = await prisma.wipUnit.create({ data: { tenantId, siteId: H.siteId, workOrderId: wo.id, workOrderOperationId: op.id, itemId: item.id, qty, status: "WAITING", manufacturingNo: mfg, currentWorkCenterId: wc.id } })
    return { wo, op, wip }
  }
  const newPo = async () => (await os.createOutsourcingOrder({ supplierId: supplier.id, outsourcingProcessName: "외주공정" })) as { id: string; orderNo: string }
  const R = (key: string, orderNo: string, mfg: string, qty: number, n: number, over: Row = {}): Row => ({ "문서키 *": key, "외주발주번호 *": orderNo, "제조번호 *": mfg, "출고수량 *": qty, __rowNum: n, ...over })
  const moves = (wipId: string) => prisma.wipMovement.count({ where: { tenantId, wipUnitId: wipId, movementType: "OUTSOURCED" } })
  const status = async (wipId: string) => (await prisma.wipUnit.findUniqueOrThrow({ where: { id: wipId } })).status as string
  const imp = (rows: Row[], acceptPartial = false) => x.importOutsourceIssues({ rows, acceptPartial })
  const makeStale = (key: string) =>
    prisma.$executeRawUnsafe(
      `UPDATE "ExcelImportRecord" SET "updatedAt" = (now() at time zone 'utc') - interval '${Math.ceil(IMPORT_CLAIM_STALE_MS / 60000) + 1} minutes' WHERE "tenantId" = $1 AND "documentKey" = $2`,
      tenantId,
      key,
    )

  await t("E1 한 문서에 재공 2건: 한 번에 출고, 재공 OUTSOURCED·이동이력·감사로그(importRecordId)·완료기록", async () => {
    const po = await newPo()
    const a = await mkWip(100, "MX-1A")
    const b = await mkWip(50, "MX-1B", "FG-2")
    const rows = [R("D1", po.orderNo, "MX-1A", 100, 3), R("D1", po.orderNo, "MX-1B", 50, 4)]
    const p = await x.previewOutsourceIssueImport(rows)
    assert.ok(p.success && p.data.docs[0].status === "VALID" && p.data.docs[0].lines.length === 2, JSON.stringify(p))
    const r = await imp(rows)
    assert.ok(r.success && r.data.created === 1, JSON.stringify(r))
    assert.equal(await status(a.wip.id), "OUTSOURCED")
    assert.equal(await status(b.wip.id), "OUTSOURCED")
    assert.equal(await moves(a.wip.id), 1)
    assert.equal(await moves(b.wip.id), 1)
    const rec = await prisma.excelImportRecord.findFirstOrThrow({ where: { tenantId, kind: "OUTSOURCE_ISSUE", documentKey: "D1" } })
    assert.equal(rec.status, "DONE")
    const logs = await prisma.auditLog.count({ where: { tenantId, entityType: "WipMovement", afterData: { path: ["importRecordId"], equals: rec.id } } })
    assert.equal(logs, 2)
    assert.equal(await prisma.purchaseOrderItem.count({ where: { purchaseOrderId: po.id } }), 2)
  })

  await t("E2 같은 파일 재업로드: 중복 등록 없이 건너뜀(이동이력 1건 유지)", async () => {
    const po = await newPo()
    const a = await mkWip(10, "MX-2A")
    const rows = [R("D2", po.orderNo, "MX-2A", 10, 3)]
    assert.ok((await imp(rows)).success)
    const again = await imp(rows)
    assert.ok(again.success && again.data.created === 0 && again.data.skipped === 1, JSON.stringify(again))
    assert.equal(await moves(a.wip.id), 1)
  })

  await t("E3 검증 오류(수량 불일치·재공 없음·발주 없음): 미리보기 INVALID, 동의 없으면 아무것도 등록 안 됨", async () => {
    const po = await newPo()
    const a = await mkWip(10, "MX-3A")
    const b = await mkWip(10, "MX-3B")
    const rows = [R("D3", po.orderNo, "MX-3A", 10, 3), R("D3", po.orderNo, "MX-3B", 7, 4)]
    const p = await x.previewOutsourceIssueImport(rows)
    assert.ok(p.success && p.data.docs[0].status === "INVALID" && p.data.docs[0].issues.some((i) => i.column === "출고수량" && i.rowNum === 4), JSON.stringify(p))
    const r = await imp(rows)
    assert.equal(r.success, false)
    assert.equal(await status(a.wip.id), "WAITING")
    assert.equal(await status(b.wip.id), "WAITING")
    const p2 = await x.previewOutsourceIssueImport([R("D3b", po.orderNo, "NOPE", 1, 3), R("D3c", "OS-NOPE", "MX-3A", 10, 4)])
    assert.ok(p2.success && p2.data.docs.every((d) => d.status === "INVALID"), JSON.stringify(p2))
  })

  await t("E4 부분 등록 동의: 정상 문서만 등록, 오류 문서는 제외", async () => {
    const po = await newPo()
    const a = await mkWip(10, "MX-4A")
    const b = await mkWip(10, "MX-4B")
    const rows = [R("D4a", po.orderNo, "MX-4A", 10, 3), R("D4b", po.orderNo, "MX-4B", 99, 4)]
    const r = await imp(rows, true)
    assert.ok(r.success && r.data.created === 1 && r.data.outcomes.find((o) => o.documentKey === "D4b")?.status === "EXCLUDED", JSON.stringify(r))
    assert.equal(await status(a.wip.id), "OUTSOURCED")
    assert.equal(await status(b.wip.id), "WAITING")
  })

  await t("E5 같은 재공을 두 문서가 쓰면 두 번째 문서는 오류(경쟁 방지)", async () => {
    const po = await newPo()
    await mkWip(10, "MX-5A")
    const p = await x.previewOutsourceIssueImport([R("D5a", po.orderNo, "MX-5A", 10, 3), R("D5b", po.orderNo, "MX-5A", 10, 4)])
    assert.ok(p.success && p.data.docs[0].status === "VALID" && p.data.docs[1].status === "INVALID", JSON.stringify(p))
  })

  await t("E6 미리보기 후 상태가 바뀐 경우(공정 완료): 문서 전체 롤백, 앞 줄도 출고되지 않음, 선점 해제", async () => {
    const po = await newPo()
    const a = await mkWip(10, "MX-6A")
    const b = await mkWip(10, "MX-6B", "FG-2")
    const rows = [R("D6", po.orderNo, "MX-6A", 10, 3), R("D6", po.orderNo, "MX-6B", 10, 4)]
    const p = await x.previewOutsourceIssueImport(rows)
    assert.ok(p.success && p.data.docs[0].status === "VALID")
    await prisma.workOrderOperation.update({ where: { id: b.op.id }, data: { status: "COMPLETED" } })
    const r = await imp(rows)
    assert.ok(r.success && r.data.failed === 1 && r.data.created === 0, JSON.stringify(r))
    assert.equal(await status(a.wip.id), "WAITING")
    assert.equal(await moves(a.wip.id), 0)
    assert.equal(await moves(b.wip.id), 0)
    assert.equal(await prisma.excelImportRecord.count({ where: { tenantId, documentKey: "D6" } }), 0)
    assert.equal(await prisma.purchaseOrderItem.count({ where: { purchaseOrderId: po.id } }), 0)
  })

  await t("E6b 같은 외주발주에 같은 품목·다른 공정 재공을 섞으면 미리보기에서 오류(실행 중 실패하지 않음)", async () => {
    const po = await newPo()
    await mkWip(10, "MX-6C")
    await mkWip(10, "MX-6D")
    const p = await x.previewOutsourceIssueImport([R("D6b", po.orderNo, "MX-6C", 10, 3), R("D6b", po.orderNo, "MX-6D", 10, 4)])
    assert.ok(p.success && p.data.docs[0].status === "INVALID" && p.data.docs[0].issues.some((i) => i.rowNum === 4 && /다른 공정/.test(i.message)), JSON.stringify(p))
  })

  await t("E7 같은 문서 동시 업로드: 한 요청만 등록, 이동이력 중복 없음", async () => {
    const po = await newPo()
    const a = await mkWip(10, "MX-7A")
    const b = await mkWip(20, "MX-7B", "FG-2")
    const rows = [R("D7", po.orderNo, "MX-7A", 10, 3), R("D7", po.orderNo, "MX-7B", 20, 4)]
    const results = await Promise.all([imp(rows), imp(rows), imp(rows)])
    const created = results.reduce((s, r) => s + (r.success ? r.data.created : 0), 0)
    assert.equal(created, 1, JSON.stringify(results))
    assert.equal(await moves(a.wip.id), 1)
    assert.equal(await moves(b.wip.id), 1)
    assert.equal(await prisma.excelImportRecord.count({ where: { tenantId, documentKey: "D7", status: "DONE" } }), 1)
  })

  await t("E8 중단 복구: 출고는 끝났는데 완료기록이 오래된 CLAIMED 로 남은 경우 — 재업로드가 중복 출고 없이 연결", async () => {
    const po = await newPo()
    const a = await mkWip(10, "MX-8A")
    const rows = [R("D8", po.orderNo, "MX-8A", 10, 3)]
    assert.ok((await imp(rows)).success)
    await prisma.excelImportRecord.updateMany({ where: { tenantId, documentKey: "D8" }, data: { status: "CLAIMED", entityId: null, entityNo: null } })
    await makeStale("D8")
    // 재공이 이미 출고되어 미리보기는 오류가 되므로, 복구 경로(문서 존재 확인)는 부분 등록 동의 경로로 확인한다
    const rr = await imp(rows, true)
    assert.ok(rr.success, JSON.stringify(rr))
    assert.equal(await moves(a.wip.id), 1, "중복 출고 없음")
    const rec = await prisma.excelImportRecord.findFirstOrThrow({ where: { tenantId, documentKey: "D8" } })
    assert.equal(rec.status, "DONE")
  })

  await t("E9 중단 복구: 선점만 되고 출고가 없는 오래된 CLAIMED — 재업로드가 이어서 등록", async () => {
    const po = await newPo()
    const a = await mkWip(10, "MX-9A")
    const rows = [R("D9", po.orderNo, "MX-9A", 10, 3)]
    assert.ok((await imp(rows)).success)
    // 중단 이전 상태(출고 전 + CLAIMED)로 되돌린다
    await prisma.$transaction([
      prisma.wipMovement.deleteMany({ where: { tenantId, wipUnitId: a.wip.id, movementType: "OUTSOURCED" } }),
      prisma.wipUnit.update({ where: { id: a.wip.id }, data: { status: "WAITING", outsourcingPartnerId: null } }),
      prisma.auditLog.deleteMany({ where: { tenantId, entityType: "WipMovement", entityId: a.wip.id } }),
      prisma.excelImportRecord.updateMany({ where: { tenantId, documentKey: "D9" }, data: { status: "CLAIMED", entityId: null, entityNo: null } }),
    ])
    await makeStale("D9")
    const rr = await imp(rows)
    assert.ok(rr.success && rr.data.created === 1, JSON.stringify(rr))
    assert.equal(await status(a.wip.id), "OUTSOURCED")
    assert.equal(await moves(a.wip.id), 1)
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
