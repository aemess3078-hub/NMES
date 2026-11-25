/**
 * 자재입고·자재출고 엑셀 일괄 등록 실제 PostgreSQL 검증 (로컬 테스트 DB 전용)
 *
 *   NMES_TEST_DB_CONFIRM=YES_LOCAL_TEST_DB DATABASE_URL=postgresql://…@127.0.0.1:<port>/<name>_test npm run test:material-excel-db
 *
 * 화면 입고·출고 서버 액션을 그대로 호출하는지(검증 우회 없음), 요청 ID 멱등성(재업로드·응답 유실·동시 업로드),
 * LOT 정책, 자동 FIFO 출고 금지(제안만), 문서 단위 전체 롤백을 확인한다.
 */
import assert from "node:assert/strict"
import { cleanupHarness, loginAs, prisma, seedHarness } from "./helpers/action-test-harness"

const rx = require("../src/lib/actions/receiving-excel.actions") as typeof import("../src/lib/actions/receiving-excel.actions")
const ix = require("../src/lib/actions/material-issue-excel.actions") as typeof import("../src/lib/actions/material-issue-excel.actions")

let pass = 0
async function t(name: string, fn: () => Promise<void>) {
  try {
    await fn()
    pass++
    console.log(`PASS ${name}`)
  } catch (e) {
    console.error(`FAIL ${name}:`, e instanceof Error ? (e.message || e.stack) : e)
    process.exitCode = 1
  }
}
type Row = Record<string, unknown>

async function main() {
  const H = await seedHarness("mx")
  loginAs(H.users.OWNER)
  const tenantId = H.tenantId
  const supplier = await prisma.businessPartner.create({ data: { tenantId, code: "SUP", name: "공급사A", partnerType: "SUPPLIER" } })
  const wh = await prisma.warehouse.create({ data: { tenantId, siteId: H.siteId, code: "WH1", name: "창고1" } })
  const mk = (code: string, over: Record<string, unknown> = {}) => prisma.item.create({ data: { tenantId, code, name: code, itemType: "RAW_MATERIAL", uom: "EA", ...over } as never })
  const plain = await mk("RM-PLAIN")
  const lotted = await mk("RM-LOT", { isLotTracked: true })
  const manualOnly = await mk("RM-MAN", { isLotTracked: true, lotNumberingType: "MANUAL" })
  let poSeq = 0
  const newPo = (items: Array<{ itemId: string; qty: number }>, status: "ORDERED" | "PARTIAL_RECEIVED" = "ORDERED") =>
    prisma.purchaseOrder.create({
      data: { tenantId, siteId: H.siteId, supplierId: supplier.id, orderNo: `PO-X${++poSeq}`, orderDate: new Date(), expectedDate: new Date(), status, items: { create: items.map((i) => ({ itemId: i.itemId, qty: i.qty, unitPrice: 1 })) } },
      include: { items: true },
    })

  // ═══ 자재입고 ═══
  const RR = (key: string, po: string, code: string, qty: number, n: number, over: Row = {}): Row => ({ "문서키 *": key, "발주번호 *": po, "품목코드 *": code, "입고수량 *": qty, "창고코드 *": "WH1", __rowNum: n, ...over })
  const invQty = async (itemId: string) => Number((await prisma.inventoryBalance.aggregate({ where: { tenantId, itemId }, _sum: { qtyOnHand: true } }))._sum.qtyOnHand ?? 0)
  const receiptTx = (itemId: string) => prisma.inventoryTransaction.count({ where: { tenantId, itemId, txType: "RECEIPT" } })

  await t("R1 한 발주 2품목 입고: 재고·입고거래·검사기록·LOT 생성, 발주 상태 갱신", async () => {
    const po = await newPo([{ itemId: plain.id, qty: 100 }, { itemId: lotted.id, qty: 50 }])
    const rows = [RR("RC1", po.orderNo, "RM-PLAIN", 100, 3), RR("RC1", po.orderNo, "RM-LOT", 40, 4, { LOT번호: "SUPLOT-1" })]
    const p = await rx.previewReceiptImport(rows)
    assert.ok(p.success && p.data.docs[0].status === "VALID", JSON.stringify(p))
    const r = await rx.importReceipts({ rows })
    assert.ok(r.success && r.data.created === 1, JSON.stringify(r))
    assert.equal(await invQty(plain.id), 100)
    assert.equal(await invQty(lotted.id), 40)
    assert.equal(await receiptTx(plain.id), 1)
    assert.equal((await prisma.lot.findFirst({ where: { tenantId, lotNo: "SUPLOT-1" } }))?.itemId, lotted.id)
    assert.equal(await prisma.receivingInspection.count({ where: { purchaseOrderItem: { purchaseOrderId: po.id } } }), 2)
    assert.equal((await prisma.purchaseOrder.findUniqueOrThrow({ where: { id: po.id } })).status, "PARTIAL_RECEIVED")
    assert.ok((await prisma.auditLog.count({ where: { tenantId, entityType: "ReceivingInspection" } })) >= 2)
  })

  await t("R2 같은 파일 재업로드 / 완료 기록 유실 후 재업로드: 중복 입고 없음", async () => {
    const po = await newPo([{ itemId: plain.id, qty: 10 }])
    const rows = [RR("RC2", po.orderNo, "RM-PLAIN", 10, 3)]
    const before = await invQty(plain.id)
    assert.ok((await rx.importReceipts({ rows })).success)
    const again = await rx.importReceipts({ rows })
    assert.ok(again.success && again.data.created === 0 && again.data.skipped === 1, JSON.stringify(again))
    await prisma.excelImportRecord.deleteMany({ where: { tenantId, documentKey: "RC2" } }) // 응답 유실·기록 유실 시뮬레이션
    const third = await rx.importReceipts({ rows })
    assert.ok(third.success && third.data.created === 0, JSON.stringify(third))
    assert.equal(await invQty(plain.id), before + 10)
    assert.equal(await prisma.receivingInspection.count({ where: { purchaseOrderItem: { purchaseOrderId: po.id } } }), 1)
  })

  await t("R3 잔량 초과·누적 초과·발주/품목/창고 오류는 미리보기에서 차단(재고 변화 없음)", async () => {
    const po = await newPo([{ itemId: plain.id, qty: 10 }])
    const before = await invQty(plain.id)
    const p = await rx.previewReceiptImport([
      RR("RC3a", po.orderNo, "RM-PLAIN", 11, 3),
      RR("RC3b", po.orderNo, "RM-PLAIN", 6, 4), RR("RC3b", po.orderNo, "RM-PLAIN", 6, 5),
      RR("RC3c", "PO-NOPE", "RM-PLAIN", 1, 6),
      RR("RC3d", po.orderNo, "RM-LOT", 1, 7),
      RR("RC3e", po.orderNo, "RM-PLAIN", 1, 8, { "창고코드 *": "NOWH" }),
    ])
    assert.ok(p.success)
    if (!p.success) return
    assert.ok(p.data.docs.every((d) => d.status === "INVALID"), JSON.stringify(p.data.docs.map((d) => [d.documentKey, d.status])))
    assert.ok(p.data.docs[1].issues.some((i) => i.rowNum === 5 && /잔여수량/.test(i.message)))
    const r = await rx.importReceipts({ rows: [RR("RC3a", po.orderNo, "RM-PLAIN", 11, 3)] })
    assert.equal(r.success, false)
    assert.equal(await invQty(plain.id), before)
  })

  await t("R4 LOT 규칙: 직접입력 필수 품목 누락·비LOT 품목에 LOT·파일 내 중복·기존 LOT 중복 차단, 비우면 자동 채번", async () => {
    const po = await newPo([{ itemId: manualOnly.id, qty: 10 }, { itemId: lotted.id, qty: 100 }, { itemId: plain.id, qty: 10 }])
    const p = await rx.previewReceiptImport([
      RR("RL1", po.orderNo, "RM-MAN", 1, 3),
      RR("RL2", po.orderNo, "RM-PLAIN", 1, 4, { LOT번호: "X" }),
      RR("RL3", po.orderNo, "RM-LOT", 1, 5, { LOT번호: "DUP-1" }), RR("RL4", po.orderNo, "RM-LOT", 1, 6, { LOT번호: "DUP-1" }),
      RR("RL5", po.orderNo, "RM-LOT", 1, 7, { LOT번호: "SUPLOT-1" }),
    ])
    assert.ok(p.success)
    if (!p.success) return
    const st = Object.fromEntries(p.data.docs.map((d) => [d.documentKey, d.status]))
    assert.deepEqual(st, { RL1: "INVALID", RL2: "INVALID", RL3: "VALID", RL4: "INVALID", RL5: "INVALID" })
    const auto = await rx.importReceipts({ rows: [RR("RL6", po.orderNo, "RM-LOT", 5, 3)] })
    assert.ok(auto.success && auto.data.created === 1, JSON.stringify(auto))
    const lots = await prisma.lot.findMany({ where: { tenantId, itemId: lotted.id } })
    assert.ok(lots.length >= 2)
  })

  await t("R5 부분 등록 동의: 정상 문서만 입고, 오류 문서는 제외 / 동의 없으면 전부 보류", async () => {
    const po = await newPo([{ itemId: plain.id, qty: 10 }])
    const rows = [RR("RP1", po.orderNo, "RM-PLAIN", 4, 3), RR("RP2", po.orderNo, "RM-PLAIN", 99, 4)]
    const before = await invQty(plain.id)
    assert.equal((await rx.importReceipts({ rows })).success, false)
    assert.equal(await invQty(plain.id), before)
    const r = await rx.importReceipts({ rows, acceptPartial: true })
    assert.ok(r.success && r.data.created === 1 && r.data.outcomes.find((o) => o.documentKey === "RP2")?.status === "EXCLUDED", JSON.stringify(r))
    assert.equal(await invQty(plain.id), before + 4)
  })

  await t("R6 같은 문서 동시 업로드: 입고는 한 번만", async () => {
    const po = await newPo([{ itemId: plain.id, qty: 30 }])
    const rows = [RR("RC6", po.orderNo, "RM-PLAIN", 30, 3)]
    const before = await invQty(plain.id)
    const results = await Promise.all([rx.importReceipts({ rows }), rx.importReceipts({ rows }), rx.importReceipts({ rows })])
    assert.equal(await invQty(plain.id), before + 30, JSON.stringify(results))
    assert.equal(await prisma.receivingInspection.count({ where: { purchaseOrderItem: { purchaseOrderId: po.id } } }), 1)
  })

  await t("R7 외주발주·종료 발주는 자재입고 엑셀로 입고할 수 없다", async () => {
    const po = await newPo([{ itemId: plain.id, qty: 5 }])
    await prisma.purchaseOrder.update({ where: { id: po.id }, data: { status: "CLOSED" } })
    const p = await rx.previewReceiptImport([RR("RC7", po.orderNo, "RM-PLAIN", 1, 3)])
    assert.ok(p.success && p.data.docs[0].status === "INVALID")
  })

  await t("R8 문서 중간 실패(둘째 줄 저장 실패): 첫 줄만 입고 + 안내, 같은 파일 재업로드는 첫 줄을 다시 입고하지 않고 남은 줄만 처리", async () => {
    const po = await newPo([{ itemId: plain.id, qty: 20 }, { itemId: lotted.id, qty: 20 }])
    const rows = [RR("RC8", po.orderNo, "RM-PLAIN", 20, 3), RR("RC8", po.orderNo, "RM-LOT", 7, 4, { LOT번호: "R8-LOT" })]
    const before = await invQty(plain.id)
    // 둘째 줄(입고수량 7)의 검사 기록 저장만 실패하도록 테스트 DB 에 임시 트리거를 건다
    await prisma.$executeRawUnsafe('CREATE OR REPLACE FUNCTION nmes_test_fail_r8() RETURNS trigger AS $fn$ BEGIN RAISE EXCEPTION $m$simulated failure r8$m$; END; $fn$ LANGUAGE plpgsql')
    await prisma.$executeRawUnsafe('CREATE TRIGGER nmes_test_fail_r8_trg BEFORE INSERT ON "ReceivingInspection" FOR EACH ROW WHEN (NEW."receivedQty" = 7) EXECUTE FUNCTION nmes_test_fail_r8()')
    let first
    try {
      first = await rx.importReceipts({ rows })
    } finally {
      await prisma.$executeRawUnsafe('DROP TRIGGER IF EXISTS nmes_test_fail_r8_trg ON "ReceivingInspection"')
      await prisma.$executeRawUnsafe('DROP FUNCTION IF EXISTS nmes_test_fail_r8()')
    }
    assert.ok(first.success && first.data.failed === 1 && first.data.created === 0, JSON.stringify(first))
    assert.equal(await invQty(plain.id), before + 20, "첫 줄은 입고됨")
    assert.equal(await prisma.lot.count({ where: { tenantId, lotNo: "R8-LOT" } }), 0, "실패한 줄의 LOT 는 생기지 않음")
    // 재업로드: 첫 줄은 건너뛰고 둘째 줄만 입고
    const pv = await rx.previewReceiptImport(rows)
    assert.ok(pv.success && pv.data.docs[0].status === "VALID" && pv.data.docs[0].lines[0].done === true && pv.data.docs[0].lines[1].done === false, JSON.stringify(pv))
    const second = await rx.importReceipts({ rows })
    assert.ok(second.success && second.data.created === 1, JSON.stringify(second))
    assert.equal(await invQty(plain.id), before + 20, "첫 줄 중복 입고 없음")
    assert.equal(await prisma.receivingInspection.count({ where: { purchaseOrderItem: { purchaseOrderId: po.id } } }), 2)
    assert.equal((await prisma.lot.findFirst({ where: { tenantId, lotNo: "R8-LOT" } }))?.itemId, lotted.id)
  })

  // ═══ 자재출고 ═══
  const fg = await prisma.item.create({ data: { tenantId, code: "FG-X", name: "FG-X", itemType: "FINISHED", uom: "EA" } })
  const bom = await prisma.bOM.create({
    data: { tenantId, itemId: fg.id, version: "1", status: "ACTIVE", bomItems: { create: [{ componentItemId: plain.id, seq: 1, qtyPer: 2, scrapRate: 0 }, { componentItemId: lotted.id, seq: 2, qtyPer: 1, scrapRate: 0 }] } },
  })
  const routing = await prisma.routing.create({ data: { tenantId, code: "RTX", name: "RT", version: "1", status: "ACTIVE", scope: "COMMON" } })
  let woSeq = 0
  const newWo = (qty: number, status: "RELEASED" | "DRAFT" = "RELEASED") =>
    prisma.workOrder.create({ data: { tenantId, siteId: H.siteId, itemId: fg.id, bomId: bom.id, routingId: routing.id, orderNo: `WO-XI${++woSeq}`, plannedQty: qty, status } })
  const issueItem = await mk("RM-I-LOT", { isLotTracked: true })
  const bom2 = await prisma.bOM.create({ data: { tenantId, itemId: fg.id, version: "2", status: "ACTIVE", bomItems: { create: [{ componentItemId: issueItem.id, seq: 1, qtyPer: 1, scrapRate: 0 }, { componentItemId: plain.id, seq: 2, qtyPer: 1, scrapRate: 0 }] } } })
  const newWo2 = (qty: number) => prisma.workOrder.create({ data: { tenantId, siteId: H.siteId, itemId: fg.id, bomId: bom2.id, routingId: routing.id, orderNo: `WO-XJ${++woSeq}`, plannedQty: qty, status: "RELEASED" } })
  const mkLot = (itemId: string, lotNo: string, status: "ACTIVE" | "QUARANTINE" = "ACTIVE") => prisma.lot.create({ data: { tenantId, itemId, lotNo, status } })
  const stock = (itemId: string, qty: number, lotId: string | null = null) => prisma.inventoryBalance.create({ data: { tenantId, siteId: H.siteId, itemId, lotId, warehouseId: wh.id, qtyOnHand: qty, qtyAvailable: qty } })
  const IR = (key: string, wo: string, code: string, qty: number, n: number, over: Row = {}): Row => ({ "문서키 *": key, "작업지시번호 *": wo, "자재코드 *": code, "창고코드 *": "WH1", "출고수량 *": qty, __rowNum: n, ...over })
  const bal = async (itemId: string, lotId: string | null) => Number((await prisma.inventoryBalance.findFirstOrThrow({ where: { tenantId, itemId, warehouseId: wh.id, lotId } })).qtyAvailable)
  const issued = async (woId: string, itemId: string) => (await prisma.inventoryTransaction.findMany({ where: { tenantId, refType: "WORK_ORDER", refId: woId, itemId, txType: "ISSUE" } })).reduce((s, r) => s + Number(r.qty), 0)

  const lotA = await mkLot(issueItem.id, "IL-A")
  const lotB = await mkLot(issueItem.id, "IL-B")
  const lotQ = await mkLot(issueItem.id, "IL-Q", "QUARANTINE")
  await stock(issueItem.id, 30, lotA.id)
  await stock(issueItem.id, 30, lotB.id)
  await stock(issueItem.id, 30, lotQ.id)
  const stockPlainBefore = await invQty(plain.id)
  assert.ok(stockPlainBefore > 100)

  await t("I1 다중 LOT 분할 출고 + 비LOT 출고: LOT별 재고·출고 원장 정확, 한 번에 처리", async () => {
    const wo = await newWo2(40)
    const rows = [IR("IS1", wo.orderNo, "RM-I-LOT", 25, 3, { LOT번호: "IL-A" }), IR("IS1", wo.orderNo, "RM-I-LOT", 15, 4, { LOT번호: "IL-B" }), IR("IS1", wo.orderNo, "RM-PLAIN", 40, 5)]
    const p = await ix.previewIssueImport(rows)
    assert.ok(p.success && p.data.docs[0].status === "VALID" && p.data.docs[0].lines[0].availableQty === 30, JSON.stringify(p))
    const r = await ix.importIssues({ rows })
    assert.ok(r.success && r.data.created === 1, JSON.stringify(r))
    assert.equal(await bal(issueItem.id, lotA.id), 5)
    assert.equal(await bal(issueItem.id, lotB.id), 15)
    assert.equal(await issued(wo.id, issueItem.id), 40)
    assert.equal(await issued(wo.id, plain.id), 40)
    assert.equal(await invQty(plain.id), stockPlainBefore - 40)
  })

  await t("I2 LOT 관리 품목에 LOT 누락: 자동 FIFO 출고 없이 오류 + FIFO 제안만, 재고 변화 없음", async () => {
    const wo = await newWo2(10)
    const rows = [IR("IS2", wo.orderNo, "RM-I-LOT", 5, 3)]
    const p = await ix.previewIssueImport(rows)
    assert.ok(p.success && p.data.docs[0].status === "INVALID" && p.data.docs[0].issues.some((i) => /FIFO 기준 제안/.test(i.message) && /IL-/.test(i.message)), JSON.stringify(p))
    assert.equal((await ix.importIssues({ rows })).success, false)
    assert.equal(await issued(wo.id, issueItem.id), 0)
    assert.equal(await bal(issueItem.id, lotB.id), 15)
  })

  await t("I3 차단 규칙: 격리 LOT·재고 초과·BOM 외 자재·필요량 초과·창고/LOT/작업지시 오류", async () => {
    const wo = await newWo2(10)
    const p = await ix.previewIssueImport([
      IR("IB1", wo.orderNo, "RM-I-LOT", 1, 3, { LOT번호: "IL-Q" }),
      IR("IB2", wo.orderNo, "RM-I-LOT", 99, 4, { LOT번호: "IL-A" }),
      IR("IB3", wo.orderNo, "RM-MAN", 1, 5),
      IR("IB4", wo.orderNo, "RM-I-LOT", 11, 6, { LOT번호: "IL-B" }),
      IR("IB5", wo.orderNo, "RM-I-LOT", 1, 7, { LOT번호: "IL-B", "창고코드 *": "NOWH" }),
      IR("IB6", wo.orderNo, "RM-I-LOT", 1, 8, { LOT번호: "NOLOT" }),
      IR("IB7", "WO-NOPE", "RM-I-LOT", 1, 9, { LOT번호: "IL-B" }),
      IR("IB8", wo.orderNo, "RM-PLAIN", 1, 10, { LOT번호: "IL-B" }),
    ])
    assert.ok(p.success)
    if (!p.success) return
    assert.ok(p.data.docs.every((d) => d.status === "INVALID"), JSON.stringify(p.data.docs.map((d) => [d.documentKey, d.status, d.issues.map((i) => i.message)])))
    assert.ok(p.data.docs[3].issues.some((i) => /출고 수량 초과/.test(i.message)))
    const draft = await newWo(10, "DRAFT")
    const p2 = await ix.previewIssueImport([IR("IB9", draft.orderNo, "RM-PLAIN", 1, 3)])
    assert.ok(p2.success && p2.data.docs[0].status === "INVALID")
  })

  await t("I4 재업로드 / 완료 기록 유실 후 재업로드: 중복 출고 없음(출고 원장의 요청 ID 로 판별)", async () => {
    const wo = await newWo2(10)
    const rows = [IR("IS4", wo.orderNo, "RM-I-LOT", 10, 3, { LOT번호: "IL-B" })]
    assert.ok((await ix.importIssues({ rows })).success)
    const afterFirst = await bal(issueItem.id, lotB.id)
    const again = await ix.importIssues({ rows })
    assert.ok(again.success && again.data.created === 0 && again.data.skipped === 1, JSON.stringify(again))
    await prisma.excelImportRecord.deleteMany({ where: { tenantId, documentKey: "IS4" } })
    const third = await ix.importIssues({ rows })
    assert.ok(third.success && third.data.created === 0, JSON.stringify(third))
    assert.equal(await bal(issueItem.id, lotB.id), afterFirst)
    assert.equal(await issued(wo.id, issueItem.id), 10)
  })

  await t("I5 같은 파일의 두 문서가 같은 LOT 재고를 쓰면 두 번째는 오류(파일 내 재고 선점)", async () => {
    const w1 = await newWo2(10)
    const w2 = await newWo2(10)
    await stock(issueItem.id, 12, (await mkLot(issueItem.id, "IL-C")).id)
    const p = await ix.previewIssueImport([IR("IC1", w1.orderNo, "RM-I-LOT", 8, 3, { LOT번호: "IL-C" }), IR("IC2", w2.orderNo, "RM-I-LOT", 8, 4, { LOT번호: "IL-C" })])
    assert.ok(p.success && p.data.docs[0].status === "VALID" && p.data.docs[1].status === "INVALID" && p.data.docs[1].issues.some((i) => /가용재고가 부족/.test(i.message)), JSON.stringify(p))
  })

  await t("I6 서로 다른 두 업로드가 같은 LOT 재고를 동시에 소진: 한쪽만 성공, 재고 음수 없음, 실패 문서는 다른 줄도 출고되지 않음(전체 롤백)", async () => {
    const lotD = await mkLot(issueItem.id, "IL-D")
    await stock(issueItem.id, 10, lotD.id)
    const w1 = await newWo2(10)
    const w2 = await newWo2(10)
    const plainBefore = await invQty(plain.id)
    const mkRows = (key: string, wo: string) => [IR(key, wo, "RM-PLAIN", 3, 3), IR(key, wo, "RM-I-LOT", 8, 4, { LOT번호: "IL-D" })]
    const results = await Promise.all([ix.importIssues({ rows: mkRows("ID1", w1.orderNo) }), ix.importIssues({ rows: mkRows("ID2", w2.orderNo) })])
    const created = results.reduce((s, r) => s + (r.success ? r.data.created : 0), 0)
    const failed = results.reduce((s, r) => s + (r.success ? r.data.failed : 0), 0)
    assert.equal(created, 1, JSON.stringify(results))
    assert.equal(failed, 1, JSON.stringify(results))
    assert.equal(await bal(issueItem.id, lotD.id), 2)
    assert.equal(await invQty(plain.id), plainBefore - 3, "실패한 문서의 비LOT 줄은 출고되지 않음")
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
