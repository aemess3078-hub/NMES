"use server"

/**
 * D-04 계측기 검교정. 검사 측정값 관리와는 별개의 기준정보다.
 *  - 권한: INSTRUMENT_CALIBRATION 리소스(조회 READ · 등록 CREATE · 수정/상태변경 UPDATE · 엑셀 다운로드 EXPORT · 엑셀 등록 CREATE). 메뉴·페이지·서버 액션이 같은 리소스를 쓴다.
 *  - 삭제 기능은 없다. 사용중지·폐기는 상태 변경(사유 필수·이력 보존)으로 처리한다.
 *  - 검교정 기록은 지우거나 덮어쓰지 않는다: 완료(COMPLETED)된 기록은 수정할 수 없고, 예정(SCHEDULED)은 결과 등록으로 완료되거나 취소(CANCELLED, 기록 유지)된다.
 *  - 교정기한은 KST 달력일 기준(due-status.ts)이며 기한이 지나도 기존 품질검사를 막지 않는다(표시만).
 */
import { prisma } from "@/lib/db/prisma"
import { requireRole } from "@/lib/auth"
import { requireResourcePermission, requireResourceReadAccess } from "@/lib/auth/role-permissions"
import { actionError, actionOk, type ActionResult } from "@/lib/errors/action-result"
import { UserError } from "@/lib/errors/user-error"
import { recordAuditLog } from "@/lib/audit-log"
import { friendlyImportError } from "@/lib/excel/import-error"
import { IMPORT_MAX_ROWS, IMPORT_MAX_TEXT_LENGTH, cellText, checkImportLimits, normalizeRow, rowNumberOf, type RawImportRow, type RowIssue } from "@/lib/excel/import-engine"
import { addCalendarMonths, instrumentDueStatus, isDateOnly, kstDateString, type InstrumentDueStatus } from "@/lib/instruments/due-status"
import { revalidatePath } from "next/cache"
import type { CalibrationResult, CalibrationStatus, InstrumentStatus, Prisma } from "@prisma/client"

const RESOURCE = "INSTRUMENT_CALIBRATION"
const PAGE_PATH = "/app/mes/instruments"
const MAX_TEXT = 200
const toDate = (v: string | null | undefined) => (v ? new Date(`${v}T00:00:00.000Z`) : null)
const toDay = (d: Date | null | undefined) => (d ? d.toISOString().slice(0, 10) : null)

export type InstrumentRow = {
  id: string
  assetNo: string
  name: string
  modelName: string | null
  manufacturer: string | null
  serialNo: string | null
  measurementRange: string | null
  accuracy: string | null
  location: string | null
  department: string | null
  custodianName: string | null
  status: InstrumentStatus
  calibrationCycleMonths: number | null
  lastCalibratedOn: string | null
  nextDueOn: string | null
  dueStatus: InstrumentDueStatus
  daysToDue: number | null
  note: string | null
}
export type CalibrationRecord = {
  id: string
  status: CalibrationStatus
  scheduledOn: string | null
  calibratedOn: string | null
  nextDueOn: string | null
  result: CalibrationResult | null
  agency: string | null
  certificateNo: string | null
  performedBy: string | null
  note: string | null
  createdAt: string
}
export type InstrumentStatusRecord = { id: string; fromStatus: InstrumentStatus | null; toStatus: InstrumentStatus; reason: string | null; changedByName: string | null; changedAt: string }
export type InstrumentDetail = InstrumentRow & { calibrations: CalibrationRecord[]; statusHistory: InstrumentStatusRecord[] }

export type InstrumentInput = {
  assetNo: string
  name: string
  modelName?: string | null
  manufacturer?: string | null
  serialNo?: string | null
  measurementRange?: string | null
  accuracy?: string | null
  location?: string | null
  department?: string | null
  custodianName?: string | null
  calibrationCycleMonths?: number | string | null
  lastCalibratedOn?: string | null
  nextDueOn?: string | null
  note?: string | null
}

function clean(v: unknown, label: string, max = MAX_TEXT): string | null {
  if (v === null || v === undefined) return null
  const s = String(v).trim()
  if (!s) return null
  if (s.length > max) throw new UserError(`${label}은(는) ${max}자 이하로 입력해 주세요.`)
  return s
}
function parseCycle(v: unknown): number | null {
  if (v === null || v === undefined || String(v).trim() === "") return null
  const n = Number(v)
  if (!Number.isInteger(n) || n < 1 || n > 120) throw new UserError("교정주기는 1~120 사이의 정수(개월)로 입력해 주세요.")
  return n
}
function parseDay(v: unknown, label: string): string | null {
  if (v === null || v === undefined || String(v).trim() === "") return null
  const s = String(v).trim().slice(0, 10)
  if (!isDateOnly(s)) throw new UserError(`${label}은(는) YYYY-MM-DD 형식으로 입력해 주세요.`)
  return s
}

/** 최근 교정일 + 교정주기 → 차기 교정예정일(직접 입력한 값이 있으면 그 값을 쓴다). */
function resolveNextDue(lastCalibratedOn: string | null, cycle: number | null, explicitNext: string | null): string | null {
  if (explicitNext) return explicitNext
  if (lastCalibratedOn && cycle) return addCalendarMonths(lastCalibratedOn, cycle)
  return null
}

function normalizeInput(input: InstrumentInput) {
  const assetNo = clean(input.assetNo, "관리번호", 60)
  const name = clean(input.name, "계측기명")
  if (!assetNo) throw new UserError("관리번호를 입력해 주세요.")
  if (!name) throw new UserError("계측기명을 입력해 주세요.")
  const cycle = parseCycle(input.calibrationCycleMonths)
  const last = parseDay(input.lastCalibratedOn, "최근 교정일")
  const next = parseDay(input.nextDueOn, "차기 교정예정일")
  if (last && next && next < last) throw new UserError("차기 교정예정일은 최근 교정일보다 빠를 수 없습니다.")
  return {
    assetNo, name,
    modelName: clean(input.modelName, "모델명"), manufacturer: clean(input.manufacturer, "제조사"), serialNo: clean(input.serialNo, "제조번호"),
    measurementRange: clean(input.measurementRange, "측정 범위"), accuracy: clean(input.accuracy, "정밀도"),
    location: clean(input.location, "사용위치"), department: clean(input.department, "사용부서"), custodianName: clean(input.custodianName, "담당자"),
    calibrationCycleMonths: cycle, lastCalibratedOn: last, nextDueOn: resolveNextDue(last, cycle, next), note: clean(input.note, "비고", 1000),
  }
}

type InstrumentDb = Prisma.MeasuringInstrumentGetPayload<object>
function toRow(r: InstrumentDb, today: string): InstrumentRow {
  const next = toDay(r.nextDueOn)
  const daysToDue = next ? Math.round((new Date(`${next}T00:00:00.000Z`).getTime() - new Date(`${today}T00:00:00.000Z`).getTime()) / 86400000) : null
  return {
    id: r.id, assetNo: r.assetNo, name: r.name, modelName: r.modelName, manufacturer: r.manufacturer, serialNo: r.serialNo,
    measurementRange: r.measurementRange, accuracy: r.accuracy, location: r.location, department: r.department, custodianName: r.custodianName,
    status: r.status, calibrationCycleMonths: r.calibrationCycleMonths, lastCalibratedOn: toDay(r.lastCalibratedOn), nextDueOn: next,
    // 폐기·사용중지 계측기는 교정기한 경고 대상이 아니다
    dueStatus: r.status === "ACTIVE" ? instrumentDueStatus(next, today) : "NONE", daysToDue, note: r.note,
  }
}

export async function listInstruments(filter: { q?: string; status?: InstrumentStatus | "ALL"; due?: InstrumentDueStatus | "ALL" } = {}): Promise<InstrumentRow[]> {
  const user = await requireResourceReadAccess(RESOURCE)
  const today = kstDateString()
  const q = (filter.q ?? "").trim().toLowerCase().slice(0, 100)
  const rows = await prisma.measuringInstrument.findMany({
    where: { tenantId: user.tenantId, ...(filter.status && filter.status !== "ALL" ? { status: filter.status } : {}) },
    orderBy: [{ assetNo: "asc" }],
    take: 5000,
  })
  return rows
    .map((r) => toRow(r, today))
    .filter((r) => !q || [r.assetNo, r.name, r.modelName, r.manufacturer, r.serialNo, r.location, r.department, r.custodianName].some((v) => (v ?? "").toLowerCase().includes(q)))
    .filter((r) => !filter.due || filter.due === "ALL" || r.dueStatus === filter.due)
}

export async function getInstrumentDetail(id: string): Promise<InstrumentDetail | null> {
  const user = await requireResourceReadAccess(RESOURCE)
  const row = await prisma.measuringInstrument.findFirst({
    where: { id, tenantId: user.tenantId },
    include: { calibrations: { orderBy: [{ createdAt: "desc" }] }, statusHistory: { orderBy: { changedAt: "desc" } } },
  })
  if (!row) return null
  return {
    ...toRow(row, kstDateString()),
    calibrations: row.calibrations.map((c) => ({
      id: c.id, status: c.status, scheduledOn: toDay(c.scheduledOn), calibratedOn: toDay(c.calibratedOn), nextDueOn: toDay(c.nextDueOn), result: c.result,
      agency: c.agency, certificateNo: c.certificateNo, performedBy: c.performedBy, note: c.note, createdAt: c.createdAt.toISOString(),
    })),
    statusHistory: row.statusHistory.map((h) => ({ id: h.id, fromStatus: h.fromStatus, toStatus: h.toStatus, reason: h.reason, changedByName: h.changedByName, changedAt: h.changedAt.toISOString() })),
  }
}

export async function createInstrument(input: InstrumentInput): Promise<ActionResult<{ id: string }>> {
  try {
    await requireResourcePermission(RESOURCE, "CREATE")
    const actor = await requireRole("OPERATOR")
    const data = normalizeInput(input)
    const created = await prisma.$transaction(async (tx) => {
      const dup = await tx.measuringInstrument.findFirst({ where: { tenantId: actor.tenantId, assetNo: data.assetNo }, select: { id: true } })
      if (dup) throw new UserError(`이미 등록된 관리번호입니다: ${data.assetNo}`)
      const row = await tx.measuringInstrument.create({ data: { tenantId: actor.tenantId, ...data, lastCalibratedOn: toDate(data.lastCalibratedOn), nextDueOn: toDate(data.nextDueOn) } })
      await tx.instrumentStatusHistory.create({ data: { tenantId: actor.tenantId, instrumentId: row.id, fromStatus: null, toStatus: "ACTIVE", reason: "신규 등록", changedByName: actor.name } })
      await recordAuditLog(tx, { tenantId: actor.tenantId, actor, entityType: "MeasuringInstrument", entityId: row.id, action: "CREATE", menuName: "계측기 검교정", afterData: { ...data } })
      return row
    })
    revalidatePath(PAGE_PATH)
    return actionOk({ id: created.id })
  } catch (e) {
    return actionError(e, "계측기를 등록하지 못했습니다. 잠시 후 다시 시도해 주세요.", "createInstrument")
  }
}

export async function updateInstrument(id: string, input: InstrumentInput): Promise<ActionResult> {
  try {
    await requireResourcePermission(RESOURCE, "UPDATE")
    const actor = await requireRole("OPERATOR")
    const data = normalizeInput(input)
    await prisma.$transaction(async (tx) => {
      const before = await tx.measuringInstrument.findFirst({ where: { id, tenantId: actor.tenantId } })
      if (!before) throw new UserError("계측기를 찾을 수 없습니다.")
      if (before.status === "DISPOSED") throw new UserError("폐기된 계측기는 수정할 수 없습니다.")
      if (data.assetNo !== before.assetNo) {
        const dup = await tx.measuringInstrument.findFirst({ where: { tenantId: actor.tenantId, assetNo: data.assetNo, NOT: { id } }, select: { id: true } })
        if (dup) throw new UserError(`이미 등록된 관리번호입니다: ${data.assetNo}`)
      }
      // 최근 교정일·차기 교정예정일은 검교정 기록(결과 등록)이 정하는 값이다. 여기서 직접 바꾸면 기록과 어긋나므로 기존 값을 유지하되,
      // 교정주기를 바꾼 경우 최근 교정일 기준으로 차기 예정일을 다시 계산한다.
      const last = toDay(before.lastCalibratedOn)
      const next = data.calibrationCycleMonths !== before.calibrationCycleMonths ? resolveNextDue(last, data.calibrationCycleMonths, null) : toDay(before.nextDueOn)
      const { lastCalibratedOn: _l, nextDueOn: _n, ...rest } = data
      void _l; void _n
      await tx.measuringInstrument.update({ where: { id }, data: { ...rest, nextDueOn: toDate(next) } })
      await recordAuditLog(tx, {
        tenantId: actor.tenantId, actor, entityType: "MeasuringInstrument", entityId: id, action: "UPDATE", menuName: "계측기 검교정",
        beforeData: { assetNo: before.assetNo, name: before.name, calibrationCycleMonths: before.calibrationCycleMonths, nextDueOn: toDay(before.nextDueOn), custodianName: before.custodianName, location: before.location },
        afterData: { ...rest, nextDueOn: next },
      })
    })
    revalidatePath(PAGE_PATH)
    return actionOk()
  } catch (e) {
    return actionError(e, "계측기를 수정하지 못했습니다. 잠시 후 다시 시도해 주세요.", "updateInstrument")
  }
}

/** 사용중지·폐기·재사용. 사유 필수(재사용 제외), 이력 보존. 폐기는 되돌릴 수 없다. */
export async function changeInstrumentStatus(id: string, toStatus: InstrumentStatus, reason: string): Promise<ActionResult> {
  try {
    await requireResourcePermission(RESOURCE, "UPDATE")
    const actor = await requireRole("OPERATOR")
    const why = clean(reason, "사유", 500)
    if (!["ACTIVE", "SUSPENDED", "DISPOSED"].includes(toStatus)) throw new UserError("상태 값이 올바르지 않습니다.")
    await prisma.$transaction(async (tx) => {
      const before = await tx.measuringInstrument.findFirst({ where: { id, tenantId: actor.tenantId } })
      if (!before) throw new UserError("계측기를 찾을 수 없습니다.")
      if (before.status === toStatus) throw new UserError("이미 같은 상태입니다.")
      if (before.status === "DISPOSED") throw new UserError("폐기된 계측기는 상태를 바꿀 수 없습니다.")
      if (toStatus !== "ACTIVE" && !why) throw new UserError("사용중지·폐기는 사유를 입력해야 합니다.")
      await tx.measuringInstrument.update({ where: { id }, data: { status: toStatus } })
      if (toStatus === "DISPOSED") {
        // 폐기하면 예정된 검교정은 취소 처리한다(기록은 남긴다)
        await tx.instrumentCalibration.updateMany({ where: { instrumentId: id, tenantId: actor.tenantId, status: "SCHEDULED" }, data: { status: "CANCELLED", note: "계측기 폐기로 취소" } })
      }
      await tx.instrumentStatusHistory.create({ data: { tenantId: actor.tenantId, instrumentId: id, fromStatus: before.status, toStatus, reason: why, changedByName: actor.name } })
      await recordAuditLog(tx, { tenantId: actor.tenantId, actor, entityType: "MeasuringInstrument", entityId: id, action: "UPDATE", menuName: "계측기 검교정", beforeData: { status: before.status }, afterData: { status: toStatus, reason: why } })
    })
    revalidatePath(PAGE_PATH)
    return actionOk()
  } catch (e) {
    return actionError(e, "계측기 상태를 변경하지 못했습니다. 잠시 후 다시 시도해 주세요.", "changeInstrumentStatus")
  }
}

export async function scheduleCalibration(instrumentId: string, scheduledOn: string, note?: string): Promise<ActionResult<{ id: string }>> {
  try {
    await requireResourcePermission(RESOURCE, "CREATE")
    const actor = await requireRole("OPERATOR")
    const day = parseDay(scheduledOn, "교정 예정일")
    if (!day) throw new UserError("교정 예정일을 입력해 주세요.")
    const created = await prisma.$transaction(async (tx) => {
      const inst = await tx.measuringInstrument.findFirst({ where: { id: instrumentId, tenantId: actor.tenantId } })
      if (!inst) throw new UserError("계측기를 찾을 수 없습니다.")
      if (inst.status !== "ACTIVE") throw new UserError("사용 중인 계측기만 교정 일정을 등록할 수 있습니다.")
      const row = await tx.instrumentCalibration.create({ data: { tenantId: actor.tenantId, instrumentId, status: "SCHEDULED", scheduledOn: toDate(day), note: clean(note, "비고", 1000), createdByName: actor.name } })
      await recordAuditLog(tx, { tenantId: actor.tenantId, actor, entityType: "InstrumentCalibration", entityId: row.id, action: "CREATE", menuName: "계측기 검교정", afterData: { instrumentId, assetNo: inst.assetNo, status: "SCHEDULED", scheduledOn: day } })
      return row
    })
    revalidatePath(PAGE_PATH)
    return actionOk({ id: created.id })
  } catch (e) {
    return actionError(e, "교정 일정을 등록하지 못했습니다. 잠시 후 다시 시도해 주세요.", "scheduleCalibration")
  }
}

export type CalibrationResultInput = {
  /** 예정된 교정을 완료 처리하려면 그 ID. 없으면 새 완료 기록을 만든다. */
  calibrationId?: string | null
  calibratedOn: string
  result: CalibrationResult
  agency?: string | null
  certificateNo?: string | null
  performedBy?: string | null
  /** 직접 지정하지 않으면 교정일 + 교정주기로 계산 */
  nextDueOn?: string | null
  note?: string | null
}

/**
 * 교정 결과 등록. 합격·조건부 합격이면 차기 교정예정일을 갱신하고, **불합격이면 예정일을 연장하지 않는다**(기존 예정일 유지).
 * 이미 완료된 기록은 수정할 수 없고, 계측기 마스터의 최근 교정일은 더 늦은 교정일로만 바뀐다.
 */
export async function recordCalibrationResult(instrumentId: string, input: CalibrationResultInput): Promise<ActionResult<{ id: string }>> {
  try {
    await requireResourcePermission(RESOURCE, "UPDATE")
    const actor = await requireRole("OPERATOR")
    const calibratedOn = parseDay(input.calibratedOn, "교정일")
    if (!calibratedOn) throw new UserError("교정일을 입력해 주세요.")
    if (calibratedOn > kstDateString()) throw new UserError("교정일은 오늘보다 늦을 수 없습니다.")
    if (!["PASS", "FAIL", "CONDITIONAL"].includes(input.result)) throw new UserError("교정 결과를 선택해 주세요.")
    const explicitNext = parseDay(input.nextDueOn, "차기 교정예정일")
    if (explicitNext && explicitNext < calibratedOn) throw new UserError("차기 교정예정일은 교정일보다 빠를 수 없습니다.")
    const saved = await prisma.$transaction(async (tx) => {
      const inst = await tx.measuringInstrument.findFirst({ where: { id: instrumentId, tenantId: actor.tenantId } })
      if (!inst) throw new UserError("계측기를 찾을 수 없습니다.")
      if (inst.status === "DISPOSED") throw new UserError("폐기된 계측기에는 교정 결과를 등록할 수 없습니다.")
      const nextDue = input.result === "FAIL" ? null : resolveNextDue(calibratedOn, inst.calibrationCycleMonths, explicitNext)
      const fields = {
        status: "COMPLETED" as const, calibratedOn: toDate(calibratedOn), nextDueOn: toDate(nextDue), result: input.result,
        agency: clean(input.agency, "교정기관"), certificateNo: clean(input.certificateNo, "성적서 번호"), performedBy: clean(input.performedBy, "교정 담당"), note: clean(input.note, "비고", 1000),
      }
      let record
      if (input.calibrationId) {
        const planned = await tx.instrumentCalibration.findFirst({ where: { id: input.calibrationId, instrumentId, tenantId: actor.tenantId } })
        if (!planned) throw new UserError("교정 일정을 찾을 수 없습니다.")
        if (planned.status !== "SCHEDULED") throw new UserError("예정 상태의 교정만 결과를 등록할 수 있습니다(완료·취소된 기록은 수정하지 않습니다).")
        // 같은 일정에 동시에 결과를 등록하면 한 번만 반영된다
        const updated = await tx.instrumentCalibration.updateMany({ where: { id: planned.id, status: "SCHEDULED" }, data: fields })
        if (updated.count !== 1) throw new UserError("이미 처리된 교정 일정입니다.")
        record = planned
      } else {
        record = await tx.instrumentCalibration.create({ data: { tenantId: actor.tenantId, instrumentId, ...fields, createdByName: actor.name } })
      }
      // 마스터 반영: 최근 교정일은 더 늦은 날짜로만, 차기 예정일은 합격·조건부일 때 같은 기준
      const newerThanLast = !inst.lastCalibratedOn || toDay(inst.lastCalibratedOn)! <= calibratedOn
      if (newerThanLast) {
        await tx.measuringInstrument.update({ where: { id: instrumentId }, data: { lastCalibratedOn: toDate(calibratedOn), ...(input.result !== "FAIL" ? { nextDueOn: toDate(nextDue) } : {}) } })
      }
      await recordAuditLog(tx, {
        tenantId: actor.tenantId, actor, entityType: "InstrumentCalibration", entityId: record.id, action: input.calibrationId ? "UPDATE" : "CREATE", menuName: "계측기 검교정",
        afterData: { instrumentId, assetNo: inst.assetNo, result: input.result, calibratedOn, nextDueOn: nextDue, agency: fields.agency, certificateNo: fields.certificateNo },
      })
      return record
    })
    revalidatePath(PAGE_PATH)
    return actionOk({ id: saved.id })
  } catch (e) {
    return actionError(e, "교정 결과를 등록하지 못했습니다. 잠시 후 다시 시도해 주세요.", "recordCalibrationResult")
  }
}

export async function cancelScheduledCalibration(calibrationId: string, reason: string): Promise<ActionResult> {
  try {
    await requireResourcePermission(RESOURCE, "UPDATE")
    const actor = await requireRole("OPERATOR")
    const why = clean(reason, "사유", 500)
    if (!why) throw new UserError("취소 사유를 입력해 주세요.")
    await prisma.$transaction(async (tx) => {
      const row = await tx.instrumentCalibration.findFirst({ where: { id: calibrationId, tenantId: actor.tenantId } })
      if (!row) throw new UserError("교정 일정을 찾을 수 없습니다.")
      const updated = await tx.instrumentCalibration.updateMany({ where: { id: calibrationId, status: "SCHEDULED" }, data: { status: "CANCELLED", note: `취소: ${why}` } })
      if (updated.count !== 1) throw new UserError("예정 상태의 교정 일정만 취소할 수 있습니다.")
      await recordAuditLog(tx, { tenantId: actor.tenantId, actor, entityType: "InstrumentCalibration", entityId: calibrationId, action: "UPDATE", menuName: "계측기 검교정", beforeData: { status: "SCHEDULED" }, afterData: { status: "CANCELLED", reason: why } })
    })
    revalidatePath(PAGE_PATH)
    return actionOk()
  } catch (e) {
    return actionError(e, "교정 일정을 취소하지 못했습니다. 잠시 후 다시 시도해 주세요.", "cancelScheduledCalibration")
  }
}

// ─── 엑셀 (양식·미리보기·등록·다운로드) ───────────────────────────────────────

export type InstrumentImportRow = { rowNum: number; assetNo: string; name: string; status: "NEW" | "EXISTING" | "INVALID"; issues: RowIssue[] }
export type InstrumentImportPreview = { rows: InstrumentImportRow[]; fileIssues: RowIssue[]; summary: { total: number; newCount: number; existingCount: number; invalidCount: number }; alreadyImported: boolean }

const COLS = { assetNo: "관리번호", name: "계측기명", modelName: "모델명", manufacturer: "제조사", serialNo: "제조번호", measurementRange: "측정범위", accuracy: "정밀도", location: "사용위치", department: "사용부서", custodianName: "담당자", calibrationCycleMonths: "교정주기(개월)", lastCalibratedOn: "최근교정일", nextDueOn: "차기교정예정일", note: "비고" } as const

function readRow(raw: RawImportRow) {
  const r = normalizeRow(raw)
  const pick = (k: keyof typeof COLS) => {
    const v = r[COLS[k].replace(/\(.*\)/, "")] ?? r[COLS[k]]
    return v instanceof Date ? v.toISOString().slice(0, 10) : cellText(v)
  }
  return {
    assetNo: pick("assetNo"), name: pick("name"), modelName: pick("modelName"), manufacturer: pick("manufacturer"), serialNo: pick("serialNo"),
    measurementRange: pick("measurementRange"), accuracy: pick("accuracy"), location: pick("location"), department: pick("department"), custodianName: pick("custodianName"),
    calibrationCycleMonths: pick("calibrationCycleMonths"), lastCalibratedOn: pick("lastCalibratedOn"), nextDueOn: pick("nextDueOn"), note: pick("note"),
  }
}

async function analyzeInstrumentRows(tenantId: string, rows: RawImportRow[]) {
  const issuesByRow: InstrumentImportRow[] = []
  const valid: Array<{ rowNum: number; data: ReturnType<typeof normalizeInput> }> = []
  const parsed = rows.map((raw, i) => ({ rowNum: rowNumberOf(normalizeRow(raw), i), v: readRow(raw) }))
  const existing = await prisma.measuringInstrument.findMany({ where: { tenantId, assetNo: { in: parsed.map((p) => p.v.assetNo.slice(0, 60)).filter(Boolean) } }, select: { assetNo: true } })
  const existingSet = new Set(existing.map((e) => e.assetNo))
  const seen = new Map<string, number>()
  for (const { rowNum, v } of parsed) {
    const issues: RowIssue[] = []
    let data: ReturnType<typeof normalizeInput> | null = null
    try {
      data = normalizeInput({ ...v, calibrationCycleMonths: v.calibrationCycleMonths || null, lastCalibratedOn: v.lastCalibratedOn || null, nextDueOn: v.nextDueOn || null })
    } catch (e) {
      issues.push({ rowNum, column: "행", message: e instanceof UserError ? e.message : "입력값을 확인해 주세요." })
    }
    if (data) {
      if (seen.has(data.assetNo)) issues.push({ rowNum, column: "관리번호", message: `파일 안에서 관리번호가 중복됩니다(${seen.get(data.assetNo)}행): ${data.assetNo}` })
      else seen.set(data.assetNo, rowNum)
    }
    const status: InstrumentImportRow["status"] = issues.length > 0 ? "INVALID" : data && existingSet.has(data.assetNo) ? "EXISTING" : "NEW"
    if (status === "EXISTING") issues.push({ rowNum, column: "관리번호", message: `이미 등록된 관리번호입니다: ${data!.assetNo}` })
    issuesByRow.push({ rowNum, assetNo: data?.assetNo ?? v.assetNo, name: data?.name ?? v.name, status, issues })
    if (status === "NEW" && data) valid.push({ rowNum, data })
  }
  return { rowsOut: issuesByRow, valid }
}

export async function previewInstrumentImport(rows: RawImportRow[]): Promise<ActionResult<InstrumentImportPreview>> {
  try {
    await requireResourcePermission(RESOURCE, "CREATE")
    const actor = await requireRole("OPERATOR")
    const limit = checkImportLimits(rows)
    if (limit) throw new UserError(limit, "IMPORT_LIMIT")
    const { rowsOut } = await analyzeInstrumentRows(actor.tenantId, rows)
    const newCount = rowsOut.filter((r) => r.status === "NEW").length
    const existingCount = rowsOut.filter((r) => r.status === "EXISTING").length
    const invalidCount = rowsOut.filter((r) => r.status === "INVALID").length
    return actionOk({ rows: rowsOut, fileIssues: [], summary: { total: rowsOut.length, newCount, existingCount, invalidCount }, alreadyImported: rowsOut.length > 0 && existingCount === rowsOut.length })
  } catch (e) {
    return actionError(e, "엑셀 파일을 검증하지 못했습니다. 파일 형식을 확인해 주세요.", "previewInstrumentImport")
  }
}

/**
 * 계측기 엑셀 등록: 마스터 데이터이므로 **전체 등록 또는 전체 보류**(한 줄이라도 오류·중복이면 아무것도 등록하지 않는다).
 * 같은 파일을 다시 올리면 모든 관리번호가 이미 있으므로 "이미 등록된 파일"로 처리되어 중복 등록되지 않는다.
 */
export async function importInstruments(input: { rows: RawImportRow[] }): Promise<ActionResult<{ created: number; alreadyImported: boolean }>> {
  try {
    await requireResourcePermission(RESOURCE, "CREATE")
    const actor = await requireRole("OPERATOR")
    const limit = checkImportLimits(input.rows)
    if (limit) throw new UserError(limit, "IMPORT_LIMIT")
    const { rowsOut, valid } = await analyzeInstrumentRows(actor.tenantId, input.rows)
    if (rowsOut.length > 0 && rowsOut.every((r) => r.status === "EXISTING")) return actionOk({ created: 0, alreadyImported: true })
    if (rowsOut.some((r) => r.status !== "NEW")) throw new UserError("오류 또는 이미 등록된 관리번호가 있어 등록하지 않았습니다. 미리보기의 오류를 수정한 뒤 다시 올려 주세요.", "IMPORT_HAS_ERRORS")
    if (valid.length === 0) throw new UserError("등록할 행이 없습니다.")
    await prisma.$transaction(async (tx) => {
      for (const { data } of valid) {
        const row = await tx.measuringInstrument.create({ data: { tenantId: actor.tenantId, ...data, lastCalibratedOn: toDate(data.lastCalibratedOn), nextDueOn: toDate(data.nextDueOn) } })
        await tx.instrumentStatusHistory.create({ data: { tenantId: actor.tenantId, instrumentId: row.id, fromStatus: null, toStatus: "ACTIVE", reason: "엑셀 등록", changedByName: actor.name } })
      }
      await recordAuditLog(tx, { tenantId: actor.tenantId, actor, entityType: "MeasuringInstrument", entityId: "BULK", action: "CREATE", menuName: "계측기 검교정", afterData: { source: "EXCEL_UPLOAD", createdCount: valid.length, assetNos: valid.slice(0, 20).map((v) => v.data.assetNo) } })
    })
    revalidatePath(PAGE_PATH)
    return actionOk({ created: valid.length, alreadyImported: false })
  } catch (e) {
    return actionError(e, friendlyImportError(e, "계측기를 등록하지 못했습니다. 잠시 후 다시 시도해 주세요."), "importInstruments")
  }
}

/** 엑셀 다운로드용 전체 목록(EXPORT 권한). 값 변환(수식 방지·숫자 셀)은 클라이언트의 safe-export 가 한다. */
export async function exportInstruments(): Promise<ActionResult<{ rows: InstrumentRow[]; max: number }>> {
  try {
    const user = await requireResourcePermission(RESOURCE, "EXPORT")
    const today = kstDateString()
    const rows = await prisma.measuringInstrument.findMany({ where: { tenantId: user.tenantId }, orderBy: { assetNo: "asc" }, take: 20000 })
    return actionOk({ rows: rows.map((r) => toRow(r, today)), max: IMPORT_MAX_ROWS })
  } catch (e) {
    return actionError(e, "계측기 목록을 내려받지 못했습니다. 잠시 후 다시 시도해 주세요.", "exportInstruments")
  }
}

void IMPORT_MAX_TEXT_LENGTH
