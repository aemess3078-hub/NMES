/**
 * D-04 계측기 검교정 검증 (로컬 테스트 DB 전용)
 *
 *   NMES_TEST_DB_CONFIRM=YES_LOCAL_TEST_DB DATABASE_URL=postgresql://…@127.0.0.1:<port>/<name>_test npm run test:instrument-db
 */
import assert from "node:assert/strict"
import { cleanupHarness, loginAs, prisma, seedHarness } from "./helpers/action-test-harness"

const ia = require("../src/lib/actions/instrument.actions") as typeof import("../src/lib/actions/instrument.actions")
const due = require("../src/lib/instruments/due-status") as typeof import("../src/lib/instruments/due-status")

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
const denied = async (fn: () => Promise<unknown>) => {
  try {
    const r = (await fn()) as { success?: boolean } | undefined
    return r?.success === false
  } catch {
    return true
  }
}

async function main() {
  const H = await seedHarness("in")
  const tenantId = H.tenantId
  loginAs(H.users.MANAGER)
  const base = { assetNo: "CAL-001", name: "버니어 캘리퍼스", modelName: "CD-15", manufacturer: "미투토요", serialNo: "SN1", measurementRange: "0~150mm", accuracy: "±0.02mm", location: "검사실", department: "품질", custodianName: "김검사", calibrationCycleMonths: 12 }
  let id = ""

  await t("I1 날짜 계산(KST 달력일): 말일 보정, 임박·초과·정상·판정불가", async () => {
    assert.equal(due.addCalendarMonths("2026-01-31", 1), "2026-02-28")
    assert.equal(due.addCalendarMonths("2028-01-31", 1), "2028-02-29")
    assert.equal(due.addCalendarMonths("2026-12-15", 12), "2027-12-15")
    assert.equal(due.kstDateString(new Date("2026-12-01T15:30:00Z")), "2026-12-02") // UTC 15:30 = KST 다음날 00:30
    assert.equal(due.instrumentDueStatus("2026-11-30", "2026-12-01"), "OVERDUE")
    assert.equal(due.instrumentDueStatus("2026-12-01", "2026-12-01"), "DUE_SOON")
    assert.equal(due.instrumentDueStatus("2026-12-31", "2026-12-01"), "DUE_SOON")
    assert.equal(due.instrumentDueStatus("2027-01-01", "2026-12-01"), "OK")
    assert.equal(due.instrumentDueStatus(null, "2026-12-01"), "NONE")
  })

  await t("I2 등록·수정: 필수·형식 검증, 관리번호 중복 차단, 초기 상태이력·감사로그", async () => {
    const r = await ia.createInstrument(base)
    assert.ok(r.success, JSON.stringify(r))
    id = r.success ? r.data.id : ""
    assert.equal((await prisma.instrumentStatusHistory.count({ where: { instrumentId: id } })), 1)
    assert.equal(await prisma.auditLog.count({ where: { tenantId, entityType: "MeasuringInstrument", entityId: id, action: "CREATE" } }), 1)
    assert.equal((await ia.createInstrument(base)).success, false, "관리번호 중복")
    assert.equal((await ia.createInstrument({ ...base, assetNo: "X", name: "" })).success, false)
    assert.equal((await ia.createInstrument({ ...base, assetNo: "X2", calibrationCycleMonths: 0 })).success, false)
    assert.equal((await ia.createInstrument({ ...base, assetNo: "X3", lastCalibratedOn: "2026-13-40" })).success, false)
    assert.equal((await ia.updateInstrument(id, { ...base, location: "제2검사실" })).success, true)
    assert.equal((await prisma.measuringInstrument.findUniqueOrThrow({ where: { id } })).location, "제2검사실")
  })

  await t("I3 검교정 일정 → 결과(합격): 최근 교정일·차기 예정일 갱신(교정일 + 주기), 완료 기록은 수정 불가", async () => {
    const s = await ia.scheduleCalibration(id, "2026-12-10", "정기 교정")
    assert.ok(s.success)
    const calId = s.success ? s.data.id : ""
    const r = await ia.recordCalibrationResult(id, { calibrationId: calId, calibratedOn: "2026-11-01", result: "PASS", agency: "KOLAS 교정기관", certificateNo: "C-2026-001", performedBy: "교정사" })
    assert.ok(r.success, JSON.stringify(r))
    const inst = await prisma.measuringInstrument.findUniqueOrThrow({ where: { id } })
    assert.equal(inst.lastCalibratedOn?.toISOString().slice(0, 10), "2026-11-01")
    assert.equal(inst.nextDueOn?.toISOString().slice(0, 10), "2027-11-01")
    const cal = await prisma.instrumentCalibration.findUniqueOrThrow({ where: { id: calId } })
    assert.equal(cal.status, "COMPLETED")
    assert.equal((await ia.recordCalibrationResult(id, { calibrationId: calId, calibratedOn: "2026-11-02", result: "FAIL" })).success, false, "완료 기록 재처리 불가")
    assert.equal((await ia.cancelScheduledCalibration(calId, "x")).success, false)
    assert.equal((await prisma.instrumentCalibration.findUniqueOrThrow({ where: { id: calId } })).result, "PASS", "기존 기록 덮어쓰기 없음")
  })

  await t("I4 불합격 결과: 차기 예정일을 연장하지 않는다(기존 유지), 기록은 추가된다", async () => {
    const before = await prisma.measuringInstrument.findUniqueOrThrow({ where: { id } })
    const r = await ia.recordCalibrationResult(id, { calibratedOn: "2026-11-05", result: "FAIL", note: "치수 편차" })
    assert.ok(r.success)
    const after = await prisma.measuringInstrument.findUniqueOrThrow({ where: { id } })
    assert.equal(after.nextDueOn?.toISOString(), before.nextDueOn?.toISOString())
    assert.equal(after.lastCalibratedOn?.toISOString().slice(0, 10), "2026-11-05")
    assert.equal(await prisma.instrumentCalibration.count({ where: { instrumentId: id } }), 2)
    assert.equal((await ia.recordCalibrationResult(id, { calibratedOn: "2099-01-01", result: "PASS" })).success, false, "미래 교정일 불가")
  })

  await t("I5 같은 예정 일정에 동시에 결과 등록: 한 번만 반영", async () => {
    const s = await ia.scheduleCalibration(id, "2026-12-20")
    const calId = s.success ? s.data.id : ""
    const results = await Promise.all([1, 2, 3].map(() => ia.recordCalibrationResult(id, { calibrationId: calId, calibratedOn: "2026-11-06", result: "PASS" })))
    assert.equal(results.filter((r) => r.success).length, 1, JSON.stringify(results))
    const cancelled = await ia.scheduleCalibration(id, "2026-12-25")
    const cId = cancelled.success ? cancelled.data.id : ""
    assert.ok((await ia.cancelScheduledCalibration(cId, "일정 변경")).success)
    assert.equal((await prisma.instrumentCalibration.findUniqueOrThrow({ where: { id: cId } })).status, "CANCELLED", "취소해도 기록은 남음")
  })

  await t("I6 상태 변경: 사유 필수, 이력 보존, 폐기 시 예정 교정 취소·되돌릴 수 없음, 비활성은 기한 경고 제외", async () => {
    const mk = await ia.createInstrument({ ...base, assetNo: "CAL-002", name: "마이크로미터", lastCalibratedOn: "2025-01-10" })
    const id2 = mk.success ? mk.data.id : ""
    assert.equal((await prisma.measuringInstrument.findUniqueOrThrow({ where: { id: id2 } })).nextDueOn?.toISOString().slice(0, 10), "2026-01-10", "주기로 차기 예정일 자동 계산")
    assert.equal((await ia.changeInstrumentStatus(id2, "SUSPENDED", "")).success, false, "사유 필수")
    assert.ok((await ia.changeInstrumentStatus(id2, "SUSPENDED", "수리 중")).success)
    assert.equal((await ia.scheduleCalibration(id2, "2026-12-30")).success, false, "사용 중인 계측기만 일정 등록")
    assert.ok((await ia.changeInstrumentStatus(id2, "ACTIVE", "")).success, "재사용은 사유 없이 가능")
    const sch = await ia.scheduleCalibration(id2, "2026-12-30")
    const schId = sch.success ? sch.data.id : ""
    assert.ok((await ia.changeInstrumentStatus(id2, "DISPOSED", "파손")).success)
    assert.equal((await prisma.instrumentCalibration.findUniqueOrThrow({ where: { id: schId } })).status, "CANCELLED")
    assert.equal((await ia.changeInstrumentStatus(id2, "ACTIVE", "")).success, false, "폐기 후 변경 불가")
    assert.equal((await ia.updateInstrument(id2, { ...base, assetNo: "CAL-002", name: "x" })).success, false, "폐기 후 수정 불가")
    assert.equal(await prisma.instrumentStatusHistory.count({ where: { instrumentId: id2 } }), 4)
    const detail = await ia.getInstrumentDetail(id2)
    assert.equal(detail?.dueStatus, "NONE", "폐기 계측기는 기한 경고 없음")
    // 목록 필터: 초과/임박
    await prisma.measuringInstrument.update({ where: { id }, data: { nextDueOn: new Date("2020-01-01T00:00:00Z") } })
    const overdue = await ia.listInstruments({ due: "OVERDUE" })
    assert.ok(overdue.some((r) => r.assetNo === "CAL-001"))
    assert.ok(!overdue.some((r) => r.assetNo === "CAL-002"))
  })

  await t("I7 권한: 조회만(OPERATOR)·VIEWER 는 등록/수정/상태변경/엑셀 거부, MANAGER 는 허용(다운로드 포함)", async () => {
    for (const key of ["OPERATOR", "VIEWER"] as const) {
      loginAs(H.users[key])
      assert.ok(await denied(() => ia.createInstrument({ ...base, assetNo: `P-${key}` })), `${key} create`)
      assert.ok(await denied(() => ia.updateInstrument(id, base)), `${key} update`)
      assert.ok(await denied(() => ia.changeInstrumentStatus(id, "SUSPENDED", "x")), `${key} status`)
      assert.ok(await denied(() => ia.scheduleCalibration(id, "2027-01-01")), `${key} schedule`)
      assert.ok(await denied(() => ia.exportInstruments()), `${key} export`)
      assert.ok(await denied(() => ia.previewInstrumentImport([{ 관리번호: "Z", 계측기명: "z" }])), `${key} import preview`)
      const list = await ia.listInstruments()
      assert.ok(list.length >= 1, `${key} 는 조회 가능`)
    }
    loginAs(H.users.MANAGER)
    assert.ok((await ia.exportInstruments()).success)
    loginAs(null)
    assert.ok(await denied(() => ia.listInstruments()))
    loginAs(H.users.MANAGER)
  })

  await t("I8 엑셀 등록: 미리보기(신규·기존·오류), 오류가 있으면 전체 보류, 정상 파일은 전체 등록, 같은 파일 재업로드는 '이미 등록'", async () => {
    const good = [
      { 관리번호: "XL-1", 계측기명: "게이지1", "교정주기(개월)": 6, 최근교정일: "2026-06-30" },
      { 관리번호: "XL-2", 계측기명: "게이지2", 담당자: "홍길동" },
    ]
    const pv = await ia.previewInstrumentImport(good)
    assert.ok(pv.success && pv.data.summary.newCount === 2 && !pv.data.alreadyImported, JSON.stringify(pv))
    const bad = [{ 관리번호: "XL-3", 계측기명: "정상" }, { 관리번호: "XL-3", 계측기명: "중복" }, { 관리번호: "CAL-001", 계측기명: "기존" }, { 관리번호: "", 계측기명: "관리번호없음" }, { 관리번호: "XL-4", 계측기명: "주기오류", "교정주기(개월)": 0 }]
    const pb = await ia.previewInstrumentImport(bad)
    assert.ok(pb.success && pb.data.summary.invalidCount === 3 && pb.data.summary.existingCount === 1, JSON.stringify(pb.success ? pb.data.summary : pb))
    const rb = await ia.importInstruments({ rows: bad })
    assert.equal(rb.success, false)
    assert.equal(await prisma.measuringInstrument.count({ where: { tenantId, assetNo: { startsWith: "XL-" } } }), 0, "오류가 있으면 아무것도 등록하지 않음")
    const ok = await ia.importInstruments({ rows: good })
    assert.ok(ok.success && ok.data.created === 2, JSON.stringify(ok))
    const x1 = await prisma.measuringInstrument.findFirstOrThrow({ where: { tenantId, assetNo: "XL-1" } })
    assert.equal(x1.nextDueOn?.toISOString().slice(0, 10), "2026-12-30")
    const again = await ia.importInstruments({ rows: good })
    assert.ok(again.success && again.data.alreadyImported && again.data.created === 0)
    assert.equal(await prisma.measuringInstrument.count({ where: { tenantId, assetNo: { startsWith: "XL-" } } }), 2, "중복 등록 없음")
    // 동시 업로드
    const fresh = [{ 관리번호: "XL-9", 계측기명: "동시" }]
    const rs = await Promise.all([1, 2, 3].map(() => ia.importInstruments({ rows: fresh })))
    assert.equal(await prisma.measuringInstrument.count({ where: { tenantId, assetNo: "XL-9" } }), 1, JSON.stringify(rs))
  })

  await t("I9 다른 테넌트의 계측기는 보이지 않고 수정할 수 없다", async () => {
    const H2 = await seedHarness("in2")
    loginAs(H2.users.MANAGER)
    assert.equal((await ia.listInstruments()).length, 0)
    assert.equal(await ia.getInstrumentDetail(id), null)
    assert.equal((await ia.updateInstrument(id, base)).success, false)
    assert.equal((await ia.changeInstrumentStatus(id, "SUSPENDED", "x")).success, false)
    assert.equal((await ia.scheduleCalibration(id, "2027-01-01")).success, false)
    await cleanupHarness(H2).catch(() => undefined)
    loginAs(H.users.MANAGER)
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
