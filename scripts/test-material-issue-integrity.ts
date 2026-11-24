/**
 * A-08 / B-09 / B-08 자재출고 무결성 테스트 (실제 로컬 PostgreSQL *_test)
 *  정상·부분출고·초과 차단·BOM 외 자재·LOT 적격성·재고 부족·동시 경쟁·롤백·수량 정합성·멱등 요청
 */
import assert from "node:assert/strict"
import { cleanupHarness, loginAs, prisma, seedHarness } from "./helpers/action-test-harness"

let passed = 0
function ok(value: unknown, label: string) { assert.ok(value, label); passed += 1; console.log(`PASS ${label}`) }

const issue = require("../src/lib/actions/material-issue.actions") as typeof import("../src/lib/actions/material-issue.actions")
const eligibility = require("../src/lib/material-issue/lot-eligibility") as typeof import("../src/lib/material-issue/lot-eligibility")

async function main() {
  // 순수 규칙
  ok(eligibility.evaluateLotIssueEligibility({ status: "ACTIVE" }).eligible, "ACTIVE LOT 는 출고 가능")
  for (const status of ["QUARANTINE", "ON_HOLD", "CONSUMED", "EXPIRED", "WEIRD"]) {
    ok(!eligibility.evaluateLotIssueEligibility({ status }).eligible, `${status} LOT 는 출고 불가`)
  }
  ok(!eligibility.evaluateLotIssueEligibility({ status: "ACTIVE", expiryDate: new Date(Date.now() - 3 * 86400000) }).eligible, "유효기간 지난 LOT 는 출고 불가")
  ok(eligibility.evaluateLotIssueEligibility({ status: "ACTIVE", expiryDate: new Date(Date.now() + 3 * 86400000) }).eligible, "유효기간 이내 LOT 는 출고 가능")

  const h = await seedHarness("mi")
  const tenantId = h.tenantId
  try {
    loginAs(h.users.ADMIN)
    const mkItem = (code: string, itemType: "FINISHED" | "RAW_MATERIAL", isLotTracked = false) =>
      prisma.item.create({ data: { tenantId, code: `${code}-${h.suffix}`.slice(0, 60), name: code, itemType, isLotTracked } })
    const fg = await mkItem("FG", "FINISHED")
    const rm = await mkItem("RM", "RAW_MATERIAL") // 비LOT
    const lotRm = await mkItem("LRM", "RAW_MATERIAL", true) // LOT 관리
    const stray = await mkItem("STRAY", "RAW_MATERIAL")
    const wh = await prisma.warehouse.create({ data: { tenantId, siteId: h.siteId, code: "W1", name: "wh" } })
    const bom = await prisma.bOM.create({ data: { tenantId, itemId: fg.id, version: "1", bomItems: { create: [{ componentItemId: rm.id, seq: 1, qtyPer: 2, scrapRate: 0 }, { componentItemId: lotRm.id, seq: 2, qtyPer: 1, scrapRate: 0 }] } } })
    const wc = await prisma.workCenter.create({ data: { siteId: h.siteId, code: "WC1", name: "wc" } })
    const routing = await prisma.routing.create({ data: { tenantId, code: `R-${h.suffix}`.slice(0, 60), name: "r", version: "1", status: "ACTIVE", scope: "COMMON", operations: { create: [{ seq: 10, operationCode: "OP", name: "op", workCenterId: wc.id, standardTime: 1 }] } } })
    const wo = await prisma.workOrder.create({ data: { tenantId, siteId: h.siteId, itemId: fg.id, bomId: bom.id, routingId: routing.id, orderNo: `WO-${h.suffix}`.slice(0, 60), plannedQty: 10, status: "RELEASED" } })
    const mkLot = (lotNo: string, itemId: string, status: "ACTIVE" | "QUARANTINE" | "ON_HOLD" | "CONSUMED" | "EXPIRED" = "ACTIVE", expiryDate: Date | null = null) =>
      prisma.lot.create({ data: { tenantId, itemId, lotNo: `${lotNo}-${h.suffix}`.slice(0, 60), status, expiryDate } })
    const stock = (itemId: string, qty: number, lotId: string | null = null) =>
      prisma.inventoryBalance.create({ data: { tenantId, siteId: h.siteId, itemId, lotId, warehouseId: wh.id, qtyOnHand: qty, qtyAvailable: qty } })
    const balanceOf = async (itemId: string, lotId: string | null = null) => {
      const b = await prisma.inventoryBalance.findFirstOrThrow({ where: { tenantId, itemId, warehouseId: wh.id, lotId } })
      return { onHand: Number(b.qtyOnHand), available: Number(b.qtyAvailable) }
    }
    const issuedSum = async (itemId: string) => {
      const rows = await prisma.inventoryTransaction.findMany({ where: { tenantId, refType: "WORK_ORDER", refId: wo.id, itemId, txType: "ISSUE" } })
      return rows.reduce((s, r) => s + Number(r.qty), 0)
    }
    const rid = (n: string) => `rq-${n}-${h.suffix}`.replace(/[^A-Za-z0-9_-]/g, "").padEnd(16, "x").slice(0, 100)
    const call = (items: Array<{ itemId: string; issueQty: number; lots?: Array<{ lotId: string; warehouseId: string; quantity: number }>; lotId?: string }>, requestId?: string) =>
      issue.issueMaterialsForWorkOrder({ workOrderId: wo.id, siteId: h.siteId, warehouseId: wh.id, requestId, items: items.map((i) => ({ requiredQty: 0, reservationId: null, ...i })) }, tenantId)

    await stock(rm.id, 100)
    const lotA = await mkLot("LA", lotRm.id)
    await stock(lotRm.id, 50, lotA.id)

    // 필요량: rm = 2 × 10 = 20, lotRm = 1 × 10 = 10
    // ── 정상·부분 출고 ──
    const partial = await call([{ itemId: rm.id, issueQty: 5 }], rid("p1"))
    ok(partial.ok, `부분 출고(5/20): ${partial.error ?? "ok"}`)
    ok((await balanceOf(rm.id)).onHand === 95 && (await issuedSum(rm.id)) === 5, "재고 차감과 수불(ISSUE) 수량이 일치")
    const res1 = await prisma.materialReservation.findFirstOrThrow({ where: { workOrderId: wo.id, itemId: rm.id } })
    ok(Number(res1.issuedQty) === 5 && Number(res1.requiredQty) === 20 && res1.status === "PARTIAL", "예약 기출고 5, 필요량은 서버 계산값(20), 상태 PARTIAL (클라이언트 requiredQty 무시)")

    // ── 초과 차단 ──
    const over = await call([{ itemId: rm.id, issueQty: 16 }], rid("o1"))
    ok(!over.ok && (over.error ?? "").includes("출고 수량 초과"), `잔량(15) 초과 출고 차단: ${over.error}`)
    ok((await balanceOf(rm.id)).onHand === 95 && (await issuedSum(rm.id)) === 5, "초과 차단 시 재고·수불 변화 없음")
    const exact = await call([{ itemId: rm.id, issueQty: 15 }], rid("e1"))
    ok(exact.ok, "잔량 정확히(15) 출고 허용")
    ok((await prisma.materialReservation.findFirstOrThrow({ where: { workOrderId: wo.id, itemId: rm.id } })).status === "FULFILLED", "필요량 충족 시 예약 FULFILLED")
    const more = await call([{ itemId: rm.id, issueQty: 1 }], rid("m1"))
    ok(!more.ok, "필요량을 모두 출고한 뒤 추가 출고 차단")

    // 추가 생산(작업지시 수량 증가)이면 필요량도 늘어 정상 출고 가능
    await prisma.workOrder.update({ where: { id: wo.id }, data: { plannedQty: 12 } })
    const extraProd = await call([{ itemId: rm.id, issueQty: 4 }], rid("x1"))
    ok(extraProd.ok, "작업지시 수량을 늘린 추가 생산은 늘어난 필요량(24)만큼 출고 가능")
    const extraOver = await call([{ itemId: rm.id, issueQty: 1 }], rid("x2"))
    ok(!extraOver.ok, "늘어난 필요량도 넘으면 차단")
    await prisma.workOrder.update({ where: { id: wo.id }, data: { plannedQty: 10 } })

    // ── BOM 외 자재 ──
    await stock(stray.id, 10)
    const notBom = await call([{ itemId: stray.id, issueQty: 1 }], rid("n1"))
    ok(!notBom.ok && (notBom.error ?? "").includes("BOM 구성품이 아닙니다"), "BOM 에 없는 자재 출고 차단")
    ok((await balanceOf(stray.id)).onHand === 10, "BOM 외 자재 재고 변화 없음")

    // ── LOT 적격성 ──
    for (const status of ["QUARANTINE", "ON_HOLD", "CONSUMED", "EXPIRED"] as const) {
      const bad = await mkLot(`B-${status}`, lotRm.id, status)
      await stock(lotRm.id, 5, bad.id)
      const r = await call([{ itemId: lotRm.id, issueQty: 1, lots: [{ lotId: bad.id, warehouseId: wh.id, quantity: 1 }] }], rid(`l-${status}`))
      ok(!r.ok && (r.error ?? "").includes("출고 불가"), `${status} LOT 출고 차단: ${r.error}`)
    }
    const expired = await mkLot("B-EXP", lotRm.id, "ACTIVE", new Date(Date.now() - 5 * 86400000))
    await stock(lotRm.id, 5, expired.id)
    ok(!(await call([{ itemId: lotRm.id, issueQty: 1, lots: [{ lotId: expired.id, warehouseId: wh.id, quantity: 1 }] }], rid("l-exp"))).ok, "유효기간 지난 LOT 출고 차단")
    const wrongItemLot = await mkLot("B-WRONG", rm.id)
    await stock(rm.id, 5, wrongItemLot.id)
    ok(!(await call([{ itemId: lotRm.id, issueQty: 1, lots: [{ lotId: wrongItemLot.id, warehouseId: wh.id, quantity: 1 }] }], rid("l-wrong"))).ok, "다른 품목의 LOT 로 출고 차단")
    ok((await issuedSum(lotRm.id)) === 0, "LOT 적격성 위반 시 출고 내역이 남지 않음")
    const lotList = await issue.getLotStockByItems([lotRm.id], tenantId)
    ok((lotList[lotRm.id] ?? []).length === 1 && lotList[lotRm.id][0].lotId === lotA.id, "출고 선택 목록에는 적격 LOT 만 보임")

    // ── 정상 LOT 다중 분할 출고 + 추적성 ──
    const lotB = await mkLot("LB", lotRm.id)
    await stock(lotRm.id, 3, lotB.id)
    const split = await call([{ itemId: lotRm.id, issueQty: 6, lots: [{ lotId: lotA.id, warehouseId: wh.id, quantity: 4 }, { lotId: lotB.id, warehouseId: wh.id, quantity: 2 }] }], rid("s1"))
    ok(split.ok, `LOT 분할 출고(4+2): ${split.error ?? "ok"}`)
    ok((await balanceOf(lotRm.id, lotA.id)).onHand === 46 && (await balanceOf(lotRm.id, lotB.id)).onHand === 1, "LOT 별 재고 차감 정확")
    ok((await prisma.workOrderMaterialLot.count({ where: { workOrderId: wo.id, materialItemId: lotRm.id } })) === 2, "제조번호↔원자재 LOT 추적 기록 생성")
    ok((await issuedSum(lotRm.id)) === 6, "수불 합계 = 출고 수량")

    // ── 재고 부족 / 롤백(다중 품목 중 하나 실패) ──
    const before = { rm: await issuedSum(rm.id), lot: await issuedSum(lotRm.id), rmStock: await balanceOf(rm.id) }
    await prisma.workOrder.update({ where: { id: wo.id }, data: { plannedQty: 100 } })
    await prisma.inventoryBalance.updateMany({ where: { tenantId, itemId: rm.id, lotId: null }, data: { qtyOnHand: 1, qtyAvailable: 1 } })
    const short = await call([{ itemId: lotRm.id, issueQty: 1, lots: [{ lotId: lotA.id, warehouseId: wh.id, quantity: 1 }] }, { itemId: rm.id, issueQty: 5 }], rid("r1"))
    ok(!short.ok && (short.error ?? "").includes("가용재고 부족"), `재고 부족 차단: ${short.error}`)
    ok((await issuedSum(rm.id)) === before.rm && (await issuedSum(lotRm.id)) === before.lot, "한 품목 실패 시 다른 품목 출고도 전체 롤백")
    ok((await balanceOf(lotRm.id, lotA.id)).onHand === 46, "롤백 후 LOT 재고 원복")
    await prisma.inventoryBalance.updateMany({ where: { tenantId, itemId: rm.id, lotId: null }, data: { qtyOnHand: 100, qtyAvailable: 100 } })

    // ── 멱등 요청 ──
    const key = rid("idem")
    const first = await call([{ itemId: rm.id, issueQty: 3 }], key)
    const replay = await call([{ itemId: rm.id, issueQty: 3 }], key)
    ok(first.ok && replay.ok, "같은 requestId 재전송은 성공으로 응답")
    ok((await prisma.inventoryTransaction.count({ where: { tenantId, txNo: { startsWith: `ISS-R-${key}~` } } })) === 1, "재전송으로 수불 행이 중복 생성되지 않음")
    const stockAfterReplay = (await balanceOf(rm.id)).onHand
    ok(stockAfterReplay === 97, "재전송으로 재고가 두 번 차감되지 않음")
    const conflict = await call([{ itemId: rm.id, issueQty: 4 }], key)
    ok(!conflict.ok && (conflict.error ?? "").includes("다른 내용"), "같은 requestId 에 다른 내용은 거부")
    const badId = await call([{ itemId: rm.id, issueQty: 1 }], "short")
    ok(!badId.ok, "형식이 잘못된 requestId 거부")

    // ── 동시 경쟁: 같은 재고·같은 필요량 ──
    await prisma.workOrder.update({ where: { id: wo.id }, data: { plannedQty: 10 } })
    const nowIssued = await issuedSum(rm.id)
    // 필요량 20 - 기출고 nowIssued(= 5+15+4+3 = 27 > 20) → 12 로 맞추기 위해 새 작업지시 사용
    const wo2 = await prisma.workOrder.create({ data: { tenantId, siteId: h.siteId, itemId: fg.id, bomId: bom.id, routingId: routing.id, orderNo: `WO2-${h.suffix}`.slice(0, 60), plannedQty: 10, status: "RELEASED" } })
    void nowIssued
    const race = (n: number) => issue.issueMaterialsForWorkOrder({ workOrderId: wo2.id, siteId: h.siteId, warehouseId: wh.id, requestId: rid(`race${n}`), items: [{ itemId: rm.id, issueQty: 12, requiredQty: 0, reservationId: null }] }, tenantId)
    const racers = await Promise.all([race(1), race(2), race(3)])
    ok(racers.filter((r) => r.ok).length === 1, `같은 작업지시 동시 출고 3건 중 1건만 성공(필요량 20 중 12) (${racers.filter((r) => r.ok).length})`)
    const wo2Issued = (await prisma.inventoryTransaction.findMany({ where: { tenantId, refId: wo2.id, itemId: rm.id } })).reduce((s, r) => s + Number(r.qty), 0)
    ok(wo2Issued === 12, "동시 출고 후 작업지시 총 출고량이 필요량을 넘지 않음")

    // 서로 다른 작업지시가 같은 재고를 경쟁: 재고 15, 각 10 요청 → 1건만 성공
    await prisma.inventoryBalance.updateMany({ where: { tenantId, itemId: rm.id, lotId: null }, data: { qtyOnHand: 15, qtyAvailable: 15 } })
    const wo3 = await prisma.workOrder.create({ data: { tenantId, siteId: h.siteId, itemId: fg.id, bomId: bom.id, routingId: routing.id, orderNo: `WO3-${h.suffix}`.slice(0, 60), plannedQty: 10, status: "RELEASED" } })
    const wo4 = await prisma.workOrder.create({ data: { tenantId, siteId: h.siteId, itemId: fg.id, bomId: bom.id, routingId: routing.id, orderNo: `WO4-${h.suffix}`.slice(0, 60), plannedQty: 10, status: "RELEASED" } })
    const cross = await Promise.all([wo3, wo4].map((w, i) => issue.issueMaterialsForWorkOrder({ workOrderId: w.id, siteId: h.siteId, warehouseId: wh.id, requestId: rid(`cross${i}`), items: [{ itemId: rm.id, issueQty: 10, requiredQty: 0, reservationId: null }] }, tenantId)))
    ok(cross.filter((r) => r.ok).length === 1, "같은 재고를 두 작업지시가 경쟁하면 1건만 성공")
    const finalStock = await balanceOf(rm.id)
    ok(finalStock.onHand === 5 && finalStock.available === 5, "경쟁 후 재고가 음수 없이 정확히 차감됨(15-10)")

    // 다른 테넌트/상태
    const draftWo = await prisma.workOrder.create({ data: { tenantId, siteId: h.siteId, itemId: fg.id, bomId: bom.id, routingId: routing.id, orderNo: `WOD-${h.suffix}`.slice(0, 60), plannedQty: 10, status: "DRAFT" } })
    const draftIssue = await issue.issueMaterialsForWorkOrder({ workOrderId: draftWo.id, siteId: h.siteId, warehouseId: wh.id, items: [{ itemId: rm.id, issueQty: 1, requiredQty: 0, reservationId: null }] }, tenantId)
    ok(!draftIssue.ok, "발행 전(DRAFT) 작업지시에는 출고 불가")

    // 정리
    await prisma.wipUnitMaterialLot.deleteMany({ where: { tenantId } })
    await prisma.wipMovement.deleteMany({ where: { tenantId } })
    await prisma.wipUnit.deleteMany({ where: { tenantId } })
    await prisma.workOrderMaterialLot.deleteMany({ where: { tenantId } })
    await prisma.inventoryTransaction.deleteMany({ where: { tenantId } })
    await prisma.materialReservation.deleteMany({ where: { workOrder: { tenantId } } })
    await prisma.inventoryBalance.deleteMany({ where: { tenantId } })
    await prisma.lot.deleteMany({ where: { tenantId } })
    await prisma.workOrderOperation.deleteMany({ where: { workOrder: { tenantId } } })
    await prisma.workOrder.deleteMany({ where: { tenantId } })
    await prisma.bOMItem.deleteMany({ where: { bom: { tenantId } } })
    await prisma.bOM.deleteMany({ where: { tenantId } })
    await prisma.routingOperation.deleteMany({ where: { routing: { tenantId } } })
    await prisma.routing.deleteMany({ where: { tenantId } })
    await prisma.workCenter.deleteMany({ where: { site: { tenantId } } })
    await prisma.warehouse.deleteMany({ where: { tenantId } })
    await prisma.item.deleteMany({ where: { tenantId } })
    console.log(`\nmaterial issue integrity: ${passed} PASS`)
  } finally {
    await cleanupHarness(h)
    await prisma.$disconnect()
  }
}
main().catch((e) => { console.error(e); process.exit(1) })
