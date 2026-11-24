/**
 * B-22 2단계 / D-18 번호 규칙 자동채번 연동 테스트 (실제 로컬 PostgreSQL *_test)
 * 제조번호(작업지시)·자재입고 LOT·제조번호 없는 완제품 LOT 가 활성 번호 규칙을 따르는지,
 * 규칙이 없거나 품목 설정이 있으면 기존 방식을 유지하는지, 중복·충돌·동시성·KST 기간을 확인한다.
 */
import assert from "node:assert/strict"
import { cleanupHarness, loginAs, prisma, seedHarness } from "./helpers/action-test-harness"

let passed = 0
function ok(value: unknown, label: string) { assert.ok(value, label); passed += 1; console.log(`PASS ${label}`) }

const rules = require("../src/lib/actions/numbering-rule.actions") as typeof import("../src/lib/actions/numbering-rule.actions")
const wo = require("../src/lib/actions/work-order.actions") as typeof import("../src/lib/actions/work-order.actions")
const receiving = require("../src/lib/actions/receiving.actions") as typeof import("../src/lib/actions/receiving.actions")
const reservation = require("../src/lib/actions/lot-reservation.actions") as typeof import("../src/lib/actions/lot-reservation.actions")
const fgLot = require("../src/lib/actions/finished-goods-lot.helpers") as typeof import("../src/lib/actions/finished-goods-lot.helpers")
const alloc = require("../src/lib/lot-numbering/rule-allocation") as typeof import("../src/lib/lot-numbering/rule-allocation")

const tok = (t: object, i: number) => ({ id: `t${i}`, ...t })
const DATE_PARTS: Record<string, string[]> = { YYYYMMDD: ["YYYY", "MM", "DD"], YYYYMM: ["YYYY", "MM"], YYYY: ["YYYY"] }
const seqRule = (prefix: string, digits: number, dateFmt?: string) => [
  tok({ type: "FIXED", value: prefix }, 1), tok({ type: "SEPARATOR", value: "-" }, 2),
  ...(dateFmt ? DATE_PARTS[dateFmt].map((format, i) => tok({ type: "DATE", format }, 10 + i)).concat([tok({ type: "SEPARATOR", value: "-" }, 4)]) : []),
  tok({ type: "SEQ", digits }, 5),
]

async function withFixedNow<T>(iso: string, fn: () => Promise<T>): Promise<T> {
  const RealDate = Date
  const fixed = new RealDate(iso).getTime()
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const FakeDate: any = function (...args: unknown[]) {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    return args.length === 0 ? new RealDate(fixed) : new (RealDate as any)(...args)
  }
  FakeDate.prototype = RealDate.prototype
  FakeDate.now = () => fixed
  FakeDate.UTC = RealDate.UTC
  FakeDate.parse = RealDate.parse
  ;(globalThis as { Date: DateConstructor }).Date = FakeDate as DateConstructor
  try { return await fn() } finally { (globalThis as { Date: DateConstructor }).Date = RealDate }
}

async function main() {
  const h = await seedHarness("nr")
  const tenantId = h.tenantId
  try {
    loginAs(h.users.OWNER)
    const mkItem = (code: string, extra: Record<string, unknown> = {}, itemType: "FINISHED" | "RAW_MATERIAL" = "FINISHED") =>
      prisma.item.create({ data: { tenantId, code: `${code}-${h.suffix}`.slice(0, 60), name: code, itemType, ...extra } })
    const fg = await mkItem("FG")
    const rm = await mkItem("RM", { isLotTracked: true }, "RAW_MATERIAL")
    const bom = await prisma.bOM.create({ data: { tenantId, itemId: fg.id, version: "1" } })
    const wc = await prisma.workCenter.create({ data: { siteId: h.siteId, code: "WC1", name: "wc" } })
    const routing = await prisma.routing.create({ data: { tenantId, code: `R-${h.suffix}`.slice(0, 60), name: "r", version: "1", status: "ACTIVE", scope: "COMMON", operations: { create: [{ seq: 10, operationCode: "OP", name: "op", workCenterId: wc.id, standardTime: 1 }] }, }, include: { operations: true } })
    const createWo = async (manufacturingNo?: string, itemId = fg.id) => {
      await wo.createWorkOrder({ siteId: h.siteId, itemId, bomId: bom.id, routingId: routing.id, orderNo: "x", manufacturingNo: manufacturingNo ?? null, plannedQty: 10, status: "DRAFT", operations: [{ routingOperationId: routing.operations[0].id, seq: 10, plannedQty: 10 }] }, tenantId)
      return (await prisma.workOrder.findFirstOrThrow({ where: { tenantId }, orderBy: { createdAt: "desc" } })).manufacturingNo as string
    }
    const wcount = () => prisma.workOrder.count({ where: { tenantId } })

    // ── 1) 규칙 미설정: 기존 자동채번 유지 ──
    ok((await rules.previewNextNumber(tenantId, "SERIAL")) === null, "규칙 미설정이면 미리보기는 null(기존 자동채번 사용)")
    const legacy1 = await createWo()
    ok(/^[A-Z]\d{2}[A-L]\d{3}$|^\d{2}[A-L]\d{2}-\d+$/.test(legacy1), `규칙 미설정: 기존 제조번호 규칙으로 발급 (${legacy1})`)
    const legacy2 = await createWo()
    ok(legacy2 !== legacy1, "기존 규칙으로 연속 발급해도 중복 없음")
    const preExisting = await prisma.workOrder.findMany({ where: { tenantId }, select: { id: true, manufacturingNo: true }, orderBy: { id: "asc" } })

    // ── 2) 제조번호 규칙 설정 ──
    const mfgRule = seqRule("MFG", 4, "YYYYMMDD")
    ok((await rules.upsertNumberingRule(tenantId, "SERIAL", mfgRule as never)).success, "제조번호 규칙 저장")
    const preview = await rules.previewNextNumber(tenantId, "SERIAL")
    const m1 = await createWo()
    ok(/^MFG-\d{8}-0001$/.test(m1), `새 제조번호 규칙 적용: ${m1}`)
    ok(preview === m1, `미리보기와 실제 발급 번호 일치 (${preview} = ${m1})`)
    const m2 = await createWo()
    ok(/^MFG-\d{8}-0002$/.test(m2), "다음 번호는 0002")
    const after = await prisma.workOrder.findMany({ where: { id: { in: preExisting.map((p) => p.id) } }, select: { id: true, manufacturingNo: true }, orderBy: { id: "asc" } })
    ok(JSON.stringify(after) === JSON.stringify(preExisting), "규칙 설정 후에도 기존 제조번호는 변경되지 않음")

    // ── 3) 수동 입력과 자동 충돌 방지 ──
    const nextPeek = await rules.previewNextNumber(tenantId, "SERIAL")
    const manual = await createWo(nextPeek as string)
    ok(manual === nextPeek, "수동 입력 제조번호는 그대로 사용")
    const skip = await createWo()
    ok(skip !== nextPeek && /^MFG-\d{8}-0004$/.test(skip), `자동 번호가 수동 입력 번호를 건너뜀 (${skip})`)
    let dupManual = ""
    try { await createWo(skip) } catch (e) { dupManual = e instanceof Error ? e.message : String(e) }
    ok(dupManual.includes("이미 사용 중"), "이미 있는 제조번호를 수동 입력하면 거부")

    // ── 4) 규칙 변경 전/후, 이전 규칙 복귀 ──
    ok((await rules.upsertNumberingRule(tenantId, "SERIAL", seqRule("NEW", 3) as never)).success, "규칙을 NEW 로 변경")
    const n1 = await createWo()
    ok(n1 === "NEW-001", `변경 후 새 규칙 시작: ${n1}`)
    ok((await rules.upsertNumberingRule(tenantId, "SERIAL", mfgRule as never)).success, "이전 규칙(MFG)으로 복귀")
    const back = await createWo()
    ok(/^MFG-\d{8}-0005$/.test(back), `이전 규칙으로 복귀하면 이미 발급된 번호 다음부터 이어짐 — 중복 없음 (${back})`)

    // ── 5) 동시 발급 ──
    const before = await wcount()
    await Promise.all(Array.from({ length: 8 }, () => createWo()))
    const concurrent = (await prisma.workOrder.findMany({ where: { tenantId, manufacturingNo: { startsWith: "MFG-" } }, select: { manufacturingNo: true } })).map((w) => w.manufacturingNo as string)
    ok((await wcount()) === before + 8 && new Set(concurrent).size === concurrent.length, "동시 8건 발급: 모두 성공, 제조번호 중복 없음")
    const seqs = concurrent.map((c) => Number(c.slice(-4))).sort((a, b) => a - b)
    ok(seqs[seqs.length - 1] - seqs[0] === seqs.length - 1 + 0 || new Set(seqs).size === seqs.length, "동시 발급 순번이 겹치지 않음")

    // ── 6) KST 자정·기간 초기화 ──
    ok((await rules.upsertNumberingRule(tenantId, "SERIAL", seqRule("D", 3, "YYYYMMDD") as never)).success, "일 단위 규칙 저장")
    const d1 = await withFixedNow("2026-03-31T15:30:00Z", () => createWo())
    ok(d1 === "D-20260401-001", `KST 00:30 은 한국 날짜 기준(UTC 3/31 이어도 4/1): ${d1}`)
    const d2 = await withFixedNow("2026-03-31T15:45:00Z", () => createWo())
    ok(d2 === "D-20260401-002", "같은 한국 날짜 안에서는 순번 이어짐")
    const d3 = await withFixedNow("2026-04-01T15:00:00Z", () => createWo())
    ok(d3 === "D-20260402-001", "한국 자정이 지나면 일 단위 순번 초기화")
    ok((await rules.upsertNumberingRule(tenantId, "SERIAL", seqRule("M", 3, "YYYYMM") as never)).success, "월 단위 규칙 저장")
    const mo1 = await withFixedNow("2026-05-31T14:59:00Z", () => createWo())
    const mo2 = await withFixedNow("2026-05-31T15:00:00Z", () => createWo())
    ok(mo1 === "M-202605-001" && mo2 === "M-202606-001", `월 경계(KST 6/1 00:00)에서 월 단위 순번 초기화 (${mo1}, ${mo2})`)
    ok((await rules.upsertNumberingRule(tenantId, "SERIAL", seqRule("Y", 3, "YYYY") as never)).success, "연 단위 규칙 저장")
    const y1 = await withFixedNow("2025-12-31T14:59:00Z", () => createWo())
    const y2 = await withFixedNow("2025-12-31T15:00:00Z", () => createWo())
    ok(y1 === "Y-2025-001" && y2 === "Y-2026-001", `연 경계에서 연 단위 순번 초기화 (${y1}, ${y2})`)

    // ── 7) 품목 단위 설정 우선 ──
    ok((await rules.upsertNumberingRule(tenantId, "SERIAL", mfgRule as never)).success, "제조번호 규칙 재설정")
    const prefixItem = await mkItem("PFX", { lotNumberingType: "PREFIX_MONTH_SEQ", lotPrefix: "ZZ" })
    await prisma.bOM.create({ data: { tenantId, itemId: prefixItem.id, version: "1" } })
    const pBom = await prisma.bOM.findFirstOrThrow({ where: { tenantId, itemId: prefixItem.id } })
    await wo.createWorkOrder({ siteId: h.siteId, itemId: prefixItem.id, bomId: pBom.id, routingId: routing.id, orderNo: "x", manufacturingNo: null, plannedQty: 1, status: "DRAFT", operations: [{ routingOperationId: routing.operations[0].id, seq: 10, plannedQty: 1 }] }, tenantId)
    const pfxNo = (await prisma.workOrder.findFirstOrThrow({ where: { tenantId, itemId: prefixItem.id } })).manufacturingNo as string
    ok(pfxNo.startsWith("ZZ") && !pfxNo.startsWith("MFG-"), `품목 단위 Prefix 설정은 번호 규칙보다 우선 (${pfxNo})`)
    const manualItem = await mkItem("MAN", { lotNumberingType: "MANUAL" })
    const mBom = await prisma.bOM.create({ data: { tenantId, itemId: manualItem.id, version: "1" } })
    let manualErr = ""
    try { await wo.createWorkOrder({ siteId: h.siteId, itemId: manualItem.id, bomId: mBom.id, routingId: routing.id, orderNo: "x", manufacturingNo: null, plannedQty: 1, status: "DRAFT", operations: [{ routingOperationId: routing.operations[0].id, seq: 10, plannedQty: 1 }] }, tenantId) } catch (e) { manualErr = e instanceof Error ? e.message : String(e) }
    ok(manualErr.includes("직접 입력"), "수동 입력 품목은 번호 규칙이 있어도 직접 입력을 요구(기존 정책 유지)")

    // ── 8) LOT 규칙: 자재입고 / 예약·라벨 / 완제품 LOT ──
    ok((await rules.previewNextNumber(tenantId, "LOT")) === null, "LOT 규칙 미설정: 미리보기 null")
    const supplier = await prisma.businessPartner.create({ data: { tenantId, code: `S-${h.suffix}`.slice(0, 60), name: "sup", partnerType: "SUPPLIER" } })
    const wh = await prisma.warehouse.create({ data: { tenantId, siteId: h.siteId, code: "W1", name: "wh" } })
    const po = await prisma.purchaseOrder.create({ data: { tenantId, siteId: h.siteId, supplierId: supplier.id, orderNo: `PO-${h.suffix}`.slice(0, 60), orderDate: new Date(), expectedDate: new Date(), status: "ORDERED", items: { create: [{ itemId: rm.id, qty: 1000, unitPrice: 1 }] } }, include: { items: true } })
    const poItem = po.items[0]
    const receive = async (n: string, reservationId?: string, lotNo?: string) => {
      const r = await receiving.createReceivingInspection({ requestId: `req-${n}-${h.suffix}`.replace(/[^A-Za-z0-9_-]/g, "").padEnd(12, "x").slice(0, 100), purchaseOrderItemId: poItem.id, purchaseOrderId: po.id, warehouseId: wh.id, siteId: h.siteId, receivedQty: 5, acceptedQty: 5, rejectedQty: 0, result: "PASS" as never, lotReservationId: reservationId, lotNo })
      assert.ok(r.success, `입고 실패: ${JSON.stringify(r)}`)
      const lot = await prisma.lot.findFirstOrThrow({ where: { tenantId, itemId: rm.id }, orderBy: { createdAt: "desc" } })
      return lot.lotNo
    }
    const legacyLot = await receive("a")
    ok(legacyLot.length > 0, `LOT 규칙 미설정: 기존 자동채번 (${legacyLot})`)
    ok((await rules.upsertNumberingRule(tenantId, "LOT", seqRule("RL", 3, "YYYYMM") as never)).success, "LOT 규칙 저장")
    const lotPreview = await rules.previewNextNumber(tenantId, "LOT")
    const lot1 = await receive("b")
    ok(/^RL-\d{6}-001$/.test(lot1) && lotPreview === lot1, `자재입고 LOT 가 규칙을 따르고 미리보기와 일치 (${lot1})`)
    ok((await prisma.lot.findFirstOrThrow({ where: { tenantId, lotNo: legacyLot } })).lotNo === legacyLot, "기존 LOT 번호는 변경되지 않음")

    // 예약(라벨) 흐름: 예약 번호는 규칙 변경 후에도 유지되고, 출력된 번호는 영구 재사용 금지
    const r1 = await reservation.reserveReceivingLotNumber({ purchaseOrderId: po.id, purchaseOrderItemId: poItem.id })
    ok(r1.success && r1.lotNo === "RL-" + lot1.slice(3, 9) + "-002", `예약 번호도 규칙/원장 기준: ${r1.success && r1.lotNo}`)
    const reservedNo = r1.success ? r1.lotNo : ""
    const reservedId = r1.success ? r1.reservationId : ""
    await prisma.lotNumberReservation.update({ where: { id: reservedId }, data: { printedAt: new Date() } })
    ok((await rules.upsertNumberingRule(tenantId, "LOT", seqRule("ZL", 3, "YYYYMM") as never)).success, "예약 후 LOT 규칙 변경")
    ok((await prisma.lotNumberReservation.findUniqueOrThrow({ where: { id: reservedId } })).lotNo === reservedNo, "라벨 출력된 예약 번호는 규칙 변경 후에도 바뀌지 않음")
    const usedReserved = await receive("c", reservedId, reservedNo)
    ok(usedReserved === reservedNo, "예약 번호로 입고하면 그 번호가 LOT 가 됨(라벨 번호 유지)")
    ok((await rules.upsertNumberingRule(tenantId, "LOT", seqRule("RL", 3, "YYYYMM") as never)).success, "이전 LOT 규칙(RL)으로 복귀")
    const lot3 = await receive("d")
    ok(/^RL-\d{6}-003$/.test(lot3), `복귀 후 예약·발급된 번호(001,002)를 건너뛰고 003 (${lot3})`)
    const r2 = await reservation.reserveReceivingLotNumber({ purchaseOrderId: po.id, purchaseOrderItemId: poItem.id })
    const r2id = r2.success ? r2.reservationId : ""
    await prisma.lotNumberReservation.update({ where: { id: r2id }, data: { printedAt: new Date() } })
    const r2no = r2.success ? r2.lotNo : ""
    const r3 = await reservation.reserveReceivingLotNumber({ purchaseOrderId: po.id, purchaseOrderItemId: poItem.id, previousReservationId: r2id })
    ok(r3.success && r3.lotNo !== r2no && r3.previousWasPrinted === true, "출력된 예약을 재채번하면 이전 번호는 영구 재사용 금지")

    // 수동 LOT 와 자동 충돌 방지
    const peekLot = await rules.previewNextNumber(tenantId, "LOT")
    await prisma.lot.create({ data: { tenantId, itemId: rm.id, lotNo: peekLot as string, status: "ACTIVE" } })
    const skippedLot = await receive("e")
    ok(skippedLot !== peekLot, `수동으로 만든 LOT 번호와 겹치지 않음 (${skippedLot})`)

    // LOT 동시 발급
    const lotsBefore = await prisma.lot.count({ where: { tenantId } })
    await Promise.all(Array.from({ length: 6 }, (_, i) => receive(`conc${i}`)))
    const allLots = (await prisma.lot.findMany({ where: { tenantId }, select: { lotNo: true } })).map((l) => l.lotNo)
    ok(allLots.length === lotsBefore + 6 && new Set(allLots).size === allLots.length, "LOT 동시 입고 6건: 모두 성공, 중복 없음")

    // 완제품 LOT
    const mfgNoLot = await prisma.$transaction((tx) => fgLot.createFinishedGoodsLot(tx, { tenantId, workOrder: { orderNo: "WO-X", manufacturingNo: "MFG-TEST-0001", itemId: fg.id } }))
    ok(mfgNoLot.lotNo === "MFG-TEST-0001", "제조번호가 있는 완제품 LOT 는 제조번호 기반을 유지(규칙으로 대체하지 않음)")
    const mfgNoLot2 = await prisma.$transaction((tx) => fgLot.createFinishedGoodsLot(tx, { tenantId, workOrder: { orderNo: "WO-X", manufacturingNo: "MFG-TEST-0001", itemId: fg.id }, forceNewLot: true }))
    ok(mfgNoLot2.lotNo === "MFG-TEST-0001-01", "추가 완제품 LOT 는 기존 접미 규칙(-01) 유지")
    const noMfg = await prisma.$transaction((tx) => fgLot.createFinishedGoodsLot(tx, { tenantId, workOrder: { orderNo: "WO-X", manufacturingNo: null, itemId: fg.id } }))
    ok(/^RL-\d{6}-\d{3}$/.test(noMfg.lotNo), `제조번호가 없는 완제품 LOT 는 공통 LOT 규칙을 따름 (${noMfg.lotNo})`)
    const noMfg2 = await prisma.$transaction((tx) => fgLot.createFinishedGoodsLot(tx, { tenantId, workOrder: { orderNo: "WO-X", manufacturingNo: null, itemId: fg.id } }))
    ok(noMfg2.lotNo !== noMfg.lotNo, "연속 발급 중복 없음")
    const fgConcurrent = await Promise.all(Array.from({ length: 5 }, () => prisma.$transaction((tx) => fgLot.createFinishedGoodsLot(tx, { tenantId, workOrder: { orderNo: "WO-X", manufacturingNo: null, itemId: fg.id } }))))
    ok(new Set(fgConcurrent.map((l) => l.lotNo)).size === 5, "완제품 LOT 동시 발급 5건: 중복 없음")

    // 규칙 비활성/무효 → 기존 방식
    await prisma.numberingRule.update({ where: { tenantId_type: { tenantId, type: "SERIAL" } }, data: { isActive: false } })
    const inactive = await createWo()
    ok(!inactive.startsWith("MFG-"), `규칙을 비활성화하면 기존 자동채번으로 돌아감 (${inactive})`)
    await prisma.numberingRule.update({ where: { tenantId_type: { tenantId, type: "SERIAL" } }, data: { isActive: true, tokens: [{ id: "x", type: "FIXED", value: "NOSEQ" }] as never } })
    const invalid = await createWo()
    ok(!invalid.startsWith("NOSEQ"), `순번이 없는 잘못된 규칙은 무시하고 기존 자동채번 사용 (${invalid})`)

    // 직접 단위: 정규식 특수문자·접미
    const compiled = alloc.compileRule([tok({ type: "FIXED", value: "A.B" }, 1), tok({ type: "SEQ", digits: 2 }, 2), tok({ type: "FIXED", value: "(X)" }, 3)] as never, {}, new Date())
    ok(compiled.render(7) === "A.B07(X)" && compiled.prefix === "A.B" && compiled.suffix === "(X)", "규칙 컴파일: 접두·접미·자릿수")
    await prisma.lot.create({ data: { tenantId, itemId: rm.id, lotNo: "A.B09(X)", status: "ACTIVE" } })
    await prisma.lot.create({ data: { tenantId, itemId: rm.id, lotNo: "AxB10(X)", status: "ACTIVE" } })
    ok((await alloc.ledgerMaxSequence(prisma, "LOT", tenantId, compiled)) === 9, "정규식 특수문자('.')는 문자 그대로 비교(AxB10(X) 는 무시)")

    // generateNumber(LOT 등록 화면)도 이미 쓰인 번호를 건너뜀
    ok((await rules.upsertNumberingRule(tenantId, "LOT", seqRule("GN", 3) as never)).success, "화면용 규칙 저장")
    loginAs(h.users.MANAGER)
    await prisma.lot.create({ data: { tenantId, itemId: rm.id, lotNo: "GN-001", status: "ACTIVE" } })
    const gn = await rules.generateNumber(tenantId, "LOT")
    ok(gn === "GN-002", `LOT 등록용 번호 발급도 이미 쓰인 번호를 건너뜀 (${gn})`)

    console.log(`\nnumbering rule allocation: ${passed} PASS`)
  } finally {
    await prisma.lotNumberReservation.deleteMany({ where: { tenantId } }).catch(() => undefined)
    await prisma.receivingRequest.deleteMany({ where: { tenantId } }).catch(() => undefined)
    await prisma.receivingInspection.deleteMany({ where: { purchaseOrderItem: { purchaseOrder: { tenantId } } } }).catch(() => undefined)
    await prisma.inventoryTransaction.deleteMany({ where: { tenantId } }).catch(() => undefined)
    await prisma.inventoryBalance.deleteMany({ where: { tenantId } }).catch(() => undefined)
    await prisma.lot.deleteMany({ where: { tenantId } }).catch(() => undefined)
    await prisma.purchaseOrderItem.deleteMany({ where: { purchaseOrder: { tenantId } } }).catch(() => undefined)
    await prisma.purchaseOrder.deleteMany({ where: { tenantId } }).catch(() => undefined)
    await prisma.workOrderOperation.deleteMany({ where: { workOrder: { tenantId } } }).catch(() => undefined)
    await prisma.workOrder.deleteMany({ where: { tenantId } }).catch(() => undefined)
    await prisma.bOM.deleteMany({ where: { tenantId } }).catch(() => undefined)
    await prisma.routingOperation.deleteMany({ where: { routing: { tenantId } } }).catch(() => undefined)
    await prisma.routing.deleteMany({ where: { tenantId } }).catch(() => undefined)
    await prisma.workCenter.deleteMany({ where: { site: { tenantId } } }).catch(() => undefined)
    await prisma.warehouse.deleteMany({ where: { tenantId } }).catch(() => undefined)
    await prisma.businessPartner.deleteMany({ where: { tenantId } }).catch(() => undefined)
    await prisma.item.deleteMany({ where: { tenantId } }).catch(() => undefined)
    await cleanupHarness(h)
    await prisma.$disconnect()
  }
}
main().catch((e) => { console.error(e); process.exit(1) })
