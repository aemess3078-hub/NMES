/**
 * UPH·제조리드타임 순수 계산 (A-22, A-23). 'use server' 없음, DB 접근 없음.
 *
 * UPH = 양품수량 ÷ 유효작업시간(초) × 3600   (= 양품 ÷ 분 × 60 과 같은 값 — 단위만 초로 정밀하게)
 *  - 작업시간 = 저장된 실적의 작업시작(startedAt) ~ 실적 등록(endedAt). 계산 의미(대기·휴게 포함 여부)는 기존과 같고, 반올림 없이 초 단위로 쓴다.
 *    저장된 시각이 초 단위로 확인되므로 임의 추정은 없다. 분 단위로만 입력된 과거 값은 그 값(초=0)을 그대로 쓴다.
 *  - 작업시간이 1초 미만이거나 시작/종료 시각이 없으면 UPH 의 분자·분모에서 모두 뺀다(생산수량 합계에는 남긴다).
 *  - 여러 그룹(일자·품목 등)을 합친 UPH 는 개별 UPH 의 평균이 아니라 유효 양품 합계 ÷ 유효 작업시간 합계다.
 *  - 날짜는 한국 시간(KST) 기준 실적 등록일.
 *
 * 제조리드타임 = 완료일 - 실제 작업착수일
 *  - 계획 등록일(작업지시 createdAt)과 실제 착수일은 의미가 다르다. 착수일은 공정 작업시작·생산실적 시작 시각 중 가장 이른 값이며,
 *    기록이 없으면 등록일로 대신하되 기준을 표시한다.
 *  - 완료일이 시작보다 빠른(잘못된 시각 순서·사후 입력) 건은 음수로 표시하지 않고 평균에서 제외한다.
 */
import { toKstDateKey } from "../date/kst"

/** 실적 1건의 작업시간(초, 반올림 없음). 시각이 없거나 1초 미만이면 null */
export function computeResultSeconds(startedAt: Date | null | undefined, endedAt: Date | null | undefined): number | null {
  if (!startedAt || !endedAt) return null
  const seconds = Math.round((endedAt.getTime() - startedAt.getTime()) / 1000)
  return seconds >= 1 ? seconds : null
}

/** (호환) 분 단위 값 — 화면 표시용. UPH 계산에는 쓰지 않는다. */
export function computeResultMinutes(startedAt: Date | null | undefined, endedAt: Date | null | undefined): number | null {
  if (!startedAt || !endedAt) return null
  const minutes = Math.round((endedAt.getTime() - startedAt.getTime()) / 60_000)
  return minutes > 0 ? minutes : null
}

export type UphResultInput = {
  startedAt: Date | null
  endedAt: Date | null
  goodQty: number
  itemId: string
  itemCode: string
  itemName: string
}

export type UphAggregate = {
  avgUph: number | null
  totalGoodQty: number
  uphGoodQty: number
  totalMinutes: number
  excludedResultCount: number
  rows: Array<{ date: string; itemId: string; itemCode: string; itemName: string; goodQty: number; minutes: number; uph: number | null }>
}

const round1 = (v: number) => Math.round(v * 10) / 10

export function aggregateUph(results: UphResultInput[]): UphAggregate {
  const rowMap = new Map<string, { date: string; itemId: string; itemCode: string; itemName: string; goodQty: number; seconds: number; validGoodQty: number }>()
  let totalGoodQty = 0
  let uphGoodQty = 0
  let totalSeconds = 0
  let excluded = 0
  for (const r of results) {
    if (!r.endedAt) continue
    const seconds = computeResultSeconds(r.startedAt, r.endedAt)
    totalGoodQty += r.goodQty
    if (seconds !== null) {
      uphGoodQty += r.goodQty
      totalSeconds += seconds
    } else {
      excluded += 1
    }
    const date = toKstDateKey(r.endedAt)
    const key = `${date}|${r.itemId}`
    const entry = rowMap.get(key) ?? { date, itemId: r.itemId, itemCode: r.itemCode, itemName: r.itemName, goodQty: 0, seconds: 0, validGoodQty: 0 }
    entry.goodQty += r.goodQty
    if (seconds !== null) {
      entry.seconds += seconds
      entry.validGoodQty += r.goodQty
    }
    rowMap.set(key, entry)
  }
  const rows = Array.from(rowMap.values())
    .sort((a, b) => a.date.localeCompare(b.date) || a.itemCode.localeCompare(b.itemCode))
    .map((v) => ({
      date: v.date,
      itemId: v.itemId,
      itemCode: v.itemCode,
      itemName: v.itemName,
      goodQty: Math.round(v.goodQty),
      minutes: round1(v.seconds / 60),
      uph: v.seconds > 0 ? round1((v.validGoodQty / v.seconds) * 3600) : null,
    }))
  return {
    avgUph: totalSeconds > 0 ? round1((uphGoodQty / totalSeconds) * 3600) : null,
    totalGoodQty: Math.round(totalGoodQty),
    uphGoodQty: Math.round(uphGoodQty),
    totalMinutes: round1(totalSeconds / 60),
    excludedResultCount: excluded,
    rows,
  }
}

export type LeadTimeBasis = "ACTUAL_START" | "REGISTERED"

export type LeadTimeResult =
  | { valid: true; basis: LeadTimeBasis; startAt: Date; days: number }
  | { valid: false; reason: "END_BEFORE_START" }

/** 실제 착수 시각 후보 중 가장 이른 값. 후보가 없으면 null. */
export function earliestActualStart(candidates: Array<Date | null | undefined>): Date | null {
  const times = candidates.filter((d): d is Date => d instanceof Date && !Number.isNaN(d.getTime())).map((d) => d.getTime())
  return times.length > 0 ? new Date(Math.min(...times)) : null
}

export function computeManufacturingLeadTime(input: { registeredAt: Date; actualStartAt: Date | null; completedAt: Date }): LeadTimeResult {
  const basis: LeadTimeBasis = input.actualStartAt ? "ACTUAL_START" : "REGISTERED"
  const startAt = input.actualStartAt ?? input.registeredAt
  const ms = input.completedAt.getTime() - startAt.getTime()
  if (ms < 0) return { valid: false, reason: "END_BEFORE_START" }
  return { valid: true, basis, startAt, days: round1(ms / 86_400_000) }
}
