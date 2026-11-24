/**
 * A-01 / A-16 검사기준 없는 불량 흐름 테스트 (실제 로컬 PostgreSQL *_test)
 *  - POP 자주검사 불량 기록: 기준 없음 → null 로 저장(불량코드·수량 유지), 기준 있음 → 기존 연결, 관련 없는 기준에는 절대 연결하지 않음
 *  - 불량통계 포함, 대시보드 수치와 일치, 측정값(SPC) 집계에는 들어가지 않음
 *  - 불량 → 원인분석 → 시정조치 → 재발방지 흐름
 *  - 필수 검사 우회 불가(정식 검사 등록은 기준 필수), 출하 게이트는 기준 없는 불량으로 통과되지 않음
 *  - 품질 이력이 있는 검사는 삭제 거부(이력 보존), 이력 없는 기준 없는 검사는 삭제 가능
 */
import assert from "node:assert/strict"
import { cleanupHarness, loginAs, prisma, seedHarness } from "./helpers/action-test-harness"

let passed = 0
function ok(value: unknown, label: string) { assert.ok(value, label); passed += 1; console.log(`PASS ${label}`) }

const selfInspection = require("../src/lib/actions/self-inspection.helpers") as typeof import("../src/lib/actions/self-inspection.helpers")
const stats = require("../src/lib/actions/defect-stats.actions") as typeof import("../src/lib/actions/defect-stats.actions")
const dashboard = require("../src/lib/actions/quality-dashboard.actions") as typeof import("../src/lib/actions/quality-dashboard.actions")
const cause = require("../src/lib/actions/defect-cause-analysis.actions") as typeof import("../src/lib/actions/defect-cause-analysis.actions")
const corrective = require("../src/lib/actions/defect-corrective-action.actions") as typeof import("../src/lib/actions/defect-corrective-action.actions")
const prevention = require("../src/lib/actions/defect-recurrence-prevention.actions") as typeof import("../src/lib/actions/defect-recurrence-prevention.actions")
const quality = require("../src/lib/actions/quality.actions") as typeof import("../src/lib/actions/quality.actions")
const gate = require("../src/lib/actions/quality-release-gate.helpers") as typeof import("../src/lib/actions/quality-release-gate.helpers")

async function main() {
  const h = await seedHarness("sldef")
  const tenantId = h.tenantId
  try {
    loginAs(h.users.ADMIN)
    const mkItem = (code: string) => prisma.item.create({ data: { tenantId, code: `${code}-${h.suffix}`.slice(0, 60), name: code, itemType: "FINISHED" } })
    const fgA = await mkItem("FGA") // 기준 없는 품목
    const fgB = await mkItem("FGB") // 다른 품목(관련 없는 기준 보유)
    const wc = await prisma.workCenter.create({ data: { siteId: h.siteId, code: "WC1", name: "wc" } })
    const routing = await prisma.routing.create({
      data: { tenantId, code: `R-${h.suffix}`.slice(0, 60), name: "r", version: "1", status: "ACTIVE", operations: { create: [
        { seq: 10, operationCode: "CUT", name: "절단", workCenterId: wc.id, standardTime: 1 },
        { seq: 20, operationCode: "FIN", name: "최종", workCenterId: wc.id, standardTime: 1 },
      ] } },
      include: { operations: { orderBy: { seq: "asc" } } },
    })
    const [opCut, opFin] = routing.operations
    const bom = (itemId: string) => prisma.bOM.create({ data: { tenantId, itemId, version: "1" } })
    const mkWo = async (itemId: string, tag: string) => {
      const wo = await prisma.workOrder.create({ data: { tenantId, siteId: h.siteId, itemId, bomId: (await bom(itemId)).id, routingId: routing.id, orderNo: `WO-${tag}-${h.suffix}`.slice(0, 60), plannedQty: 100 } })
      const cut = await prisma.workOrderOperation.create({ data: { workOrderId: wo.id, routingOperationId: opCut.id, seq: 10, plannedQty: 100 } })
      const fin = await prisma.workOrderOperation.create({ data: { workOrderId: wo.id, routingOperationId: opFin.id, seq: 20, plannedQty: 100 } })
      return { wo, cut, fin }
    }
    const a = await mkWo(fgA.id, "A")
    const b = await mkWo(fgB.id, "B")
    const code1 = await prisma.defectCode.create({ data: { tenantId, code: "D-SCR", name: "스크래치", defectCategory: "VISUAL" } })
    const code2 = await prisma.defectCode.create({ data: { tenantId, code: "D-DIM", name: "치수불량", defectCategory: "DIMENSIONAL" } })
    const inspectorId = h.users.ADMIN.profileId

    // 관련 없는 기준: 다른 품목(fgB)의 ACTIVE 기준만 존재
    const otherSpec = await prisma.inspectionSpec.create({ data: { tenantId, itemId: fgB.id, routingOperationId: opCut.id, version: "v1", status: "ACTIVE" } })

    const record = (opId: string, itemId: string, opRoutingId: string, details: Array<{ defectCodeId: string; qty: number }>) =>
      prisma.$transaction((tx) => selfInspection.recordSelfInspectionDefects(tx, {
        tenantId, workOrderOperationId: opId, itemId, routingOperationId: opRoutingId, inspectorProfileId: inspectorId,
        inspectedQty: details.reduce((s, d) => s + d.qty, 0) + 10, defectDetails: details,
      }))

    // ── A-01: POP 기록 ──
    await record(a.cut.id, fgA.id, opCut.id, [{ defectCodeId: code1.id, qty: 3 }, { defectCodeId: code2.id, qty: 2 }])
    const insA = await prisma.qualityInspection.findFirstOrThrow({ where: { workOrderOperationId: a.cut.id }, include: { defectRecords: true } })
    ok(insA.inspectionSpecId === null, "검사기준이 없으면 기준 없이(null) 기록됨 — 포기·예외 없음")
    ok(insA.result === "FAIL" && insA.stage === "MID", "자주검사(MID/FAIL) 로 기록")
    ok(insA.defectRecords.length === 2 && insA.defectRecords.reduce((s, r) => s + Number(r.qty), 0) === 5, "불량코드·수량이 그대로 저장됨")
    ok(insA.defectRecords.every((r) => r.disposition === "SCRAP"), "POP 불량 처분(SCRAP) 유지")
    ok(otherSpec.itemId !== fgA.id && insA.inspectionSpecId !== otherSpec.id, "관련 없는 품목의 기준에는 연결하지 않음(anySpec 제거)")

    // 기준이 있으면 기존 연결 유지: 같은 품목 + 같은 공정 기준
    const ownSpec = await prisma.inspectionSpec.create({ data: { tenantId, itemId: fgB.id, routingOperationId: opFin.id, version: "v1", status: "ACTIVE" } })
    await record(b.fin.id, fgB.id, opFin.id, [{ defectCodeId: code1.id, qty: 4 }])
    const insBexact = await prisma.qualityInspection.findFirstOrThrow({ where: { workOrderOperationId: b.fin.id } })
    ok(insBexact.inspectionSpecId === ownSpec.id, "품목+공정 정확 매칭 기준이 있으면 기존대로 연결")
    await record(b.cut.id, fgB.id, opFin.id, [{ defectCodeId: code2.id, qty: 1 }]) // 공정 매칭 없음 → 같은 품목 기준으로
    const insBitem = await prisma.qualityInspection.findFirstOrThrow({ where: { workOrderOperationId: b.cut.id } })
    ok(insBitem.inspectionSpecId !== null, "정확 매칭이 없고 같은 품목 기준이 있으면 기존대로 같은 품목 기준에 연결")

    // 잘못된 불량코드는 기록 거부(기존 검증 유지)
    let invalidCodeError = ""
    try { await record(a.fin.id, fgA.id, opFin.id, [{ defectCodeId: "nope", qty: 1 }]) } catch (e) { invalidCodeError = e instanceof Error ? e.message : String(e) }
    ok(invalidCodeError.includes("불량코드"), "존재하지 않는 불량코드는 거부")
    ok((await prisma.qualityInspection.count({ where: { workOrderOperationId: a.fin.id } })) === 0, "거부 시 검사 기록이 남지 않음")

    // ── A-16: 통계 ──
    const from = new Date(Date.now() - 86400000).toISOString().slice(0, 10)
    const to = new Date(Date.now() + 86400000).toISOString().slice(0, 10)
    const result = await stats.getDefectStats({ from, to })
    const nullRow = result.rows.find((r) => r.id === insA.id)
    ok(nullRow && nullRow.defectQty === 5, "불량통계 행에 기준 없는 불량 포함")
    ok(result.summary.defectQty === 5 + 4 + 1 && result.summary.inspectionCount === 3, "불량통계 합계에 기준 없는 불량 포함")
    const typeQty = Object.fromEntries(result.byType.map((t) => [t.code, t.qty]))
    ok(typeQty["D-SCR"] === 3 + 4 && typeQty["D-DIM"] === 2 + 1, "불량유형별 집계에 포함")
    ok(result.byItem.find((i) => i.itemId === fgA.id)?.defectQty === 5, "품목별 집계에 포함")
    const dash = await dashboard.getQualityDashboardData({ from, to })
    ok(dash.kpi && dash.daily.reduce((s, d) => s + d.defectQty, 0) === result.summary.defectQty, "품질 대시보드 불량 수량이 불량통계와 일치")
    ok(dash.topDefectTypes.reduce((s, t) => s + t.qty, 0) === result.summary.defectQty, "대시보드 불량유형 합계 일치")
    ok((await prisma.inspectionMeasurement.count({ where: { tenantId } })) === 0, "기준 없는 불량은 측정값을 만들지 않아 SPC 측정 집계에 들어가지 않음")

    // ── 원인분석 → 시정조치 → 재발방지 (기준 없는 불량) ──
    const defect = insA.defectRecords[0]
    const ca = await cause.createDefectCauseAnalysis({ defectRecordId: defect.id, rootCause: "금형 마모", analysisDetail: "상세" })
    ok(!!ca.id, "기준 없는 불량에 원인분석 등록")
    const act = await corrective.createDefectCorrectiveAction({ defectRecordId: defect.id, actionContent: "금형 교체", dueDate: to })
    ok(!!act.id, "시정조치 등록")
    ok((await corrective.startDefectCorrectiveAction(act.id)).ok, "시정조치 진행 시작")
    ok((await corrective.completeDefectCorrectiveAction(act.id, "교체 완료")).ok, "시정조치 완료")
    const rp = await prevention.createDefectRecurrencePrevention({ defectRecordId: defect.id, preventionContent: "점검 주기 단축", dueDate: to })
    ok((await prevention.startDefectRecurrencePrevention(rp.id)).ok, "재발방지 수행 시작")
    ok((await prevention.submitDefectRecurrencePreventionForVerification(rp.id)).ok, "재발방지 검증 요청")
    ok((await prevention.verifyDefectRecurrencePrevention(rp.id, { verificationContent: "재발 없음", verificationResult: "EFFECTIVE", verifierId: inspectorId })).ok, "재발방지 검증 완료")
    const causeList = await cause.getDefectCauseAnalysisList({ from, to })
    ok(causeList.some((r) => r.defectRecordId === defect.id), "원인분석 목록에 기준 없는 불량이 표시됨")
    const caDash = await dashboard.getQualityDashboardData({ from, to })
    ok(caDash.capa !== undefined && caDash.issues !== undefined, "원인·조치·재발방지 후에도 대시보드가 기준 없는 불량을 포함해 계산됨")

    // ── 필수 검사 우회 불가 ──
    let formalError = ""
    try {
      await quality.createQualityInspection({ workOrderOperationId: a.fin.id, inspectionSpecId: "", inspectorId, result: "PASS", inspectedQty: 5, stage: "FINAL", inspectedAt: new Date().toISOString(), measurements: [], defectRecords: [] } as never, tenantId)
    } catch (e) { formalError = e instanceof Error ? e.message : String(e) }
    ok(formalError.includes("검사표준"), "정식 검사 등록은 여전히 활성 검사표준이 필수")
    ok((await prisma.qualityInspection.count({ where: { workOrderOperationId: a.fin.id } })) === 0, "우회 시도로 검사 기록이 생기지 않음")

    // ── 출하 게이트: 최종공정에 활성 기준이 있으면 기준 없는 불량 기록으로 통과되지 않음 ──
    const finalSpec = await prisma.inspectionSpec.create({ data: { tenantId, itemId: fgA.id, routingOperationId: opFin.id, version: "v1", status: "ACTIVE" } })
    await prisma.qualityInspection.create({ data: { workOrderOperationId: a.fin.id, inspectionSpecId: null, inspectorId, stage: "FINAL", result: "PASS", inspectedQty: 10 } })
    const status = await gate.getWorkOrderQualityReleaseStatus(prisma, { tenantId, workOrderId: a.wo.id })
    ok(status.requiresInspection && status.inspectionResult !== "PASS", "기준이 필요한 최종 검사는 기준 없는 기록으로 통과되지 않음")
    await prisma.qualityInspection.deleteMany({ where: { workOrderOperationId: a.fin.id } })
    await prisma.inspectionSpec.delete({ where: { id: finalSpec.id } })

    // ── 삭제: 품질 이력 보호 ──
    const delBlocked = await (async () => { try { await quality.deleteQualityInspection(insA.id); return "" } catch (e) { return e instanceof Error ? e.message : String(e) } })()
    ok(delBlocked.includes("품질 이력"), "불량·원인분석·조치가 있는 검사는 삭제 거부")
    ok((await prisma.defectCauseAnalysis.count({ where: { defectRecordId: defect.id } })) === 1 && (await prisma.defectCorrectiveAction.count({ where: { defectRecordId: defect.id } })) === 1 && (await prisma.defectRecurrencePrevention.count({ where: { defectRecordId: defect.id } })) === 1, "거부 후 원인분석·시정조치·재발방지 이력 그대로")
    const plain = await prisma.qualityInspection.create({ data: { workOrderOperationId: a.fin.id, inspectionSpecId: null, inspectorId, stage: "MID", result: "PASS", inspectedQty: 1 } })
    await quality.deleteQualityInspection(plain.id)
    ok((await prisma.qualityInspection.count({ where: { id: plain.id } })) === 0, "이력 없는 기준 없는 검사는 삭제 가능")

    // 정리
    await prisma.defectRecurrencePrevention.deleteMany({ where: { tenantId } })
    await prisma.defectCorrectiveAction.deleteMany({ where: { tenantId } })
    await prisma.defectCauseAnalysis.deleteMany({ where: { tenantId } })
    await prisma.defectRecord.deleteMany({ where: { qualityInspection: { workOrderOperation: { workOrder: { tenantId } } } } })
    await prisma.qualityInspection.deleteMany({ where: { workOrderOperation: { workOrder: { tenantId } } } })
    await prisma.inspectionSpec.deleteMany({ where: { tenantId } })
    await prisma.workOrderOperation.deleteMany({ where: { workOrder: { tenantId } } })
    await prisma.workOrder.deleteMany({ where: { tenantId } })
    await prisma.bOM.deleteMany({ where: { tenantId } })
    await prisma.defectCode.deleteMany({ where: { tenantId } })
    await prisma.routingOperation.deleteMany({ where: { routing: { tenantId } } })
    await prisma.routing.deleteMany({ where: { tenantId } })
    await prisma.item.deleteMany({ where: { tenantId } })
    console.log(`\nstandard-less defect flow: ${passed} PASS`)
  } finally {
    await cleanupHarness(h)
    await prisma.$disconnect()
  }
}
main().catch((e) => { console.error(e); process.exit(1) })
