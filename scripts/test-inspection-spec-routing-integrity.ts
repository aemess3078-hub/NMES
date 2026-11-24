/**
 * A-11 라우팅 공정 순번 검증 + 검사표준(헤더+항목) 원자 저장 테스트 (실제 로컬 PostgreSQL *_test)
 */
import assert from "node:assert/strict"
import { cleanupHarness, loginAs, prisma, seedHarness } from "./helpers/action-test-harness"

let passed = 0
function ok(value: unknown, label: string) { assert.ok(value, label); passed += 1; console.log(`PASS ${label}`) }

const routingActions = require("../src/lib/actions/routing.actions") as typeof import("../src/lib/actions/routing.actions")
const quality = require("../src/lib/actions/quality.actions") as typeof import("../src/lib/actions/quality.actions")

async function main() {
  const h = await seedHarness("spec")
  const tenantId = h.tenantId
  try {
    loginAs(h.users.ADMIN)
    const wc = await prisma.workCenter.create({ data: { siteId: h.siteId, code: "WC1", name: "wc" } })
    const fg = await prisma.item.create({ data: { tenantId, code: `FG-${h.suffix}`.slice(0, 60), name: "fg", itemType: "FINISHED" } })
    const op = (seq: number, code: string, standardTime = 1) => ({ seq, operationCode: code, name: `op${seq}`, workCenterId: wc.id, standardTime })
    const routingInput = (operations: ReturnType<typeof op>[], code = "R1") => ({
      code, name: "r", version: "1", status: "ACTIVE" as const, scope: "COMMON" as const, itemIds: [], isDefault: false, operations,
    })

    // ── 라우팅 공정 검증 ──
    const cases: Array<[string, ReturnType<typeof op>[], string]> = [
      ["공정 없음", [], "1개 이상"],
      ["순번 중복", [op(10, "A"), op(10, "B")], "중복"],
      ["순번 0", [op(0, "A")], "1 이상"],
      ["공정코드 중복", [op(10, "A"), op(20, "a")], "공정 코드"],
      ["표준시간 음수", [op(10, "A", -1)], "표준시간"],
      ["표준시간 소수 3자리", [op(10, "A", 1.234)], "소수점 2자리"],
    ]
    for (const [label, ops, fragment] of cases) {
      const r = await routingActions.createRouting(routingInput(ops, `RB-${label}`))
      ok(!r.success && r.error.includes(fragment), `라우팅 ${label}: ${r.success ? "저장됨" : r.error}`)
    }
    const foreignWc = await routingActions.createRouting(routingInput([{ ...op(10, "A"), workCenterId: "nope" }], "RB-wc"))
    ok(!foreignWc.success && foreignWc.error.includes("작업장"), "존재하지 않는 작업장 거부")
    ok((await prisma.routing.count({ where: { tenantId } })) === 0, "거부된 라우팅은 저장되지 않음")
    const good = await routingActions.createRouting(routingInput([op(10, "CUT"), op(20, "WELD", 2.5)], "RG"))
    ok(good.success, "정상 라우팅 저장")
    const routing = await prisma.routing.findFirstOrThrow({ where: { tenantId, code: "RG" }, include: { operations: { orderBy: { seq: "asc" } } } })
    const upd = await routingActions.updateRouting(routing.id, routingInput([op(10, "CUT"), op(10, "CUT2")], "RG"))
    ok(!upd.success && upd.error.includes("중복"), "수정 시에도 순번 중복 거부")
    ok((await prisma.routingOperation.count({ where: { routingId: routing.id } })) === 2, "거부된 수정은 공정을 지우지 않음")

    // ── 검사표준 원자 저장 ──
    const opId = routing.operations[0].id
    const spec = (version: string, status: "ACTIVE" | "DRAFT" = "ACTIVE") => ({ itemId: fg.id, routingOperationId: opId, version, status })
    const item = (seq: number, name: string, lower: number | null = null, upper: number | null = null) =>
      ({ seq, name, inputType: "NUMERIC" as const, lowerLimit: lower, upperLimit: upper, unit: "mm" })

    const bad = await quality.saveInspectionSpecWithItems({ spec: spec("v-bad"), items: [item(10, "a"), item(10, "b")] })
    ok(!bad.success && bad.error.includes("중복"), "항목 순번 중복 거부")
    const bad2 = await quality.saveInspectionSpecWithItems({ spec: spec("v-bad2"), items: [item(10, "a", 5, 1)] })
    ok(!bad2.success && bad2.error.includes("하한값"), "하한>상한 거부")
    ok((await prisma.inspectionSpec.count({ where: { tenantId } })) === 0, "항목 오류 시 헤더도 저장되지 않음(원자성)")

    const saved = await quality.saveInspectionSpecWithItems({ spec: spec("v1"), items: [item(10, "길이", 1, 2), item(20, "폭", 3, 4)] })
    ok(saved.success, "검사표준+항목 저장")
    const specId = saved.success ? saved.data.id : ""
    const dupSpec = await quality.saveInspectionSpecWithItems({ spec: spec("v1"), items: [item(10, "x")] })
    ok(!dupSpec.success && dupSpec.error.includes("이미 있습니다"), "같은 품목·공정·버전 중복 거부")
    const before = await prisma.inspectionItem.findMany({ where: { inspectionSpecId: specId }, orderBy: { seq: "asc" } })

    // 항목 ID 보존
    const edit = await quality.saveInspectionSpecWithItems({ id: specId, spec: spec("v1", "DRAFT"), items: [item(10, "길이", 1, 2.5), item(20, "폭", 3, 4), item(30, "높이")] })
    ok(edit.success, "이력 없는 표준 수정")
    const after = await prisma.inspectionItem.findMany({ where: { inspectionSpecId: specId }, orderBy: { seq: "asc" } })
    ok(after[0].id === before[0].id && after[1].id === before[1].id && after.length === 3, "기존 항목 ID 유지 + 새 항목 추가")
    ok(Number(after[0].upperLimit) === 2.5, "변경된 항목 값 반영")

    // SPC 프로파일 연결 항목
    await prisma.spcProfile.create({ data: { tenantId, inspectionItemId: after[1].id, name: "p", createdById: h.users.ADMIN.profileId, updatedById: h.users.ADMIN.profileId } })
    const delSpc = await quality.saveInspectionSpecWithItems({ id: specId, spec: spec("v1", "DRAFT"), items: [item(10, "길이", 1, 2.5), item(30, "높이")] })
    ok(!delSpc.success && delSpc.error.includes("SPC"), "SPC 연결 항목 삭제 차단")
    const updSpc = await quality.saveInspectionSpecWithItems({ id: specId, spec: spec("v1", "DRAFT"), items: [item(10, "길이", 1, 2.5), item(20, "폭", 3, 4.5), item(30, "높이")] })
    ok(updSpc.success && (await prisma.inspectionItem.findUniqueOrThrow({ where: { id: after[1].id } })).seq === 20, "SPC 연결 항목 수정은 같은 ID 로 반영")
    ok((await prisma.spcProfile.count({ where: { inspectionItemId: after[1].id } })) === 1, "SPC 프로파일 연결 유지")

    // 측정 이력
    const wo = await prisma.workOrder.create({
      data: { tenantId, siteId: h.siteId, itemId: fg.id, bomId: (await prisma.bOM.create({ data: { tenantId, itemId: fg.id, version: "1" } })).id, routingId: routing.id, orderNo: `WO-${h.suffix}`.slice(0, 60), plannedQty: 1 },
    })
    const woOp = await prisma.workOrderOperation.create({ data: { workOrderId: wo.id, routingOperationId: opId, seq: 10, plannedQty: 1 } })
    const qi = await prisma.qualityInspection.create({ data: { workOrderOperationId: woOp.id, inspectionSpecId: specId, inspectorId: h.users.ADMIN.profileId, inspectedQty: 1 } })
    await prisma.inspectionMeasurement.create({
      data: { tenantId, qualityInspectionId: qi.id, inspectionItemId: after[0].id, numericValue: 1.5, itemNameSnapshot: "길이", inputTypeSnapshot: "NUMERIC" },
    })
    const sameItems = [item(10, "길이", 1, 2.5), item(20, "폭", 3, 4.5), item(30, "높이")]
    const unchangedWithHistory = await quality.saveInspectionSpecWithItems({ id: specId, spec: spec("v1", "ACTIVE"), items: sameItems })
    ok(unchangedWithHistory.success, "측정 이력이 있어도 항목 변경 없이 헤더(상태)만 저장 가능")
    ok((await prisma.inspectionSpec.findUniqueOrThrow({ where: { id: specId } })).status === "ACTIVE", "헤더 상태 반영")
    const changedWithHistory = await quality.saveInspectionSpecWithItems({ id: specId, spec: spec("v1", "DRAFT"), items: [item(10, "길이", 0, 9), ...sameItems.slice(1)] })
    ok(!changedWithHistory.success && changedWithHistory.error.includes("새 버전"), "측정 이력이 있으면 항목 변경 차단")
    ok((await prisma.inspectionSpec.findUniqueOrThrow({ where: { id: specId } })).status === "ACTIVE", "차단 시 헤더 변경도 롤백(원자성)")
    ok(Number((await prisma.inspectionItem.findUniqueOrThrow({ where: { id: after[0].id } })).upperLimit) === 2.5, "차단 시 항목 값 유지")

    // 정리
    await prisma.inspectionMeasurement.deleteMany({ where: { tenantId } })
    await prisma.qualityInspection.deleteMany({ where: { inspectionSpecId: specId } })
    await prisma.workOrderOperation.deleteMany({ where: { workOrderId: wo.id } })
    await prisma.workOrder.deleteMany({ where: { tenantId } })
    await prisma.spcProfile.deleteMany({ where: { tenantId } })
    await prisma.inspectionItem.deleteMany({ where: { inspectionSpec: { tenantId } } })
    await prisma.inspectionSpec.deleteMany({ where: { tenantId } })
    await prisma.bOM.deleteMany({ where: { tenantId } })
    await prisma.routingOperation.deleteMany({ where: { routing: { tenantId } } })
    await prisma.routing.deleteMany({ where: { tenantId } })
    await prisma.item.deleteMany({ where: { tenantId } })
    console.log(`\ninspection spec / routing integrity: ${passed} PASS`)
  } finally {
    await cleanupHarness(h)
    await prisma.$disconnect()
  }
}
main().catch((e) => { console.error(e); process.exit(1) })
