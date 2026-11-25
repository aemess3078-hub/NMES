/**
 * A-22 UPH / A-23 제조리드타임 계산 검증 (DB 불필요 — 순수 계산 + 소스 연결 점검)
 */
import { readFileSync } from "node:fs"
import { aggregateUph, computeManufacturingLeadTime, computeResultMinutes, earliestActualStart } from "../src/lib/kpi/kpi-calc"

let pass = 0
let fail = 0
function ok(cond: boolean, name: string) {
  if (cond) { pass++; console.log(`  ✔ ${name}`) } else { fail++; console.error(`  ✘ ${name}`) }
}
const read = (p: string) => readFileSync(p, "utf8")
const T = (s: string) => new Date(s)
const base = { itemId: "i1", itemCode: "A", itemName: "품목A" }

// UPH 기본: 60개 / 30분 → 120
{
  const a = aggregateUph([{ ...base, startedAt: T("2026-01-05T01:00:00Z"), endedAt: T("2026-01-05T01:30:00Z"), goodQty: 60 }])
  ok(a.avgUph === 120 && a.totalMinutes === 30, "U1 UPH = 양품 ÷ 분 × 60")
}
// D-4 초 단위 정밀도: 30초에 10개 = 1200 UPH (분 반올림이면 600 또는 제외로 왜곡)
{
  const a = aggregateUph([{ ...base, startedAt: T("2026-01-05T01:00:00Z"), endedAt: T("2026-01-05T01:00:30Z"), goodQty: 10 }])
  ok(a.avgUph === 1200 && a.excludedResultCount === 0, "U1b 초 단위 정밀 UPH (30초 10개 = 1200)")
  const b = aggregateUph([
    { ...base, startedAt: T("2026-01-05T01:00:00Z"), endedAt: T("2026-01-05T01:00:30Z"), goodQty: 10 },
    { ...base, startedAt: T("2026-01-05T02:00:00Z"), endedAt: T("2026-01-05T02:00:00.400Z"), goodQty: 99 }, // 1초 미만 → 제외
  ])
  ok(b.avgUph === 1200 && b.excludedResultCount === 1 && b.totalGoodQty === 109, "U1c 1초 미만 실적은 UPH 에서 제외, 생산수량엔 포함")
  const c = aggregateUph([{ ...base, startedAt: T("2026-01-05T01:00:00Z"), endedAt: T("2026-01-05T01:00:10Z"), goodQty: 3 }, { ...base, startedAt: T("2026-01-05T03:00:00Z"), endedAt: T("2026-01-05T03:01:50Z"), goodQty: 27 }])
  ok(c.avgUph === Math.round((30 / 120) * 3600 * 10) / 10, "U1d 합계 UPH = Σ수량 / Σ초 × 3600")
}
// 0/NULL 시간 제외 (분자·분모 모두), 수량 합계에는 포함
{
  const a = aggregateUph([
    { ...base, startedAt: T("2026-01-05T01:00:00Z"), endedAt: T("2026-01-05T02:00:00Z"), goodQty: 100 },
    { ...base, startedAt: null, endedAt: T("2026-01-05T03:00:00Z"), goodQty: 500 },
    { ...base, startedAt: T("2026-01-05T04:00:00Z"), endedAt: T("2026-01-05T04:00:00Z"), goodQty: 300 },
  ])
  ok(a.avgUph === 100 && a.excludedResultCount === 2 && a.totalGoodQty === 900 && a.uphGoodQty === 100, "U2 0초·시각없음 제외, 총 생산수량엔 포함")
  ok(computeResultMinutes(T("2026-01-05T02:00:00Z"), T("2026-01-05T01:00:00Z")) === null, "U3 종료가 시작보다 빠르면 제외")
}
// 합계 = Σ수량 / Σ시간 (UPH 평균 아님)
{
  const a = aggregateUph([
    { ...base, startedAt: T("2026-01-05T01:00:00Z"), endedAt: T("2026-01-05T02:00:00Z"), goodQty: 100 }, // 100 UPH
    { ...base, startedAt: T("2026-01-05T03:00:00Z"), endedAt: T("2026-01-05T03:10:00Z"), goodQty: 50 }, // 300 UPH
  ])
  ok(a.avgUph === Math.round((150 / 70) * 600) / 10, "U4 합산 UPH = 총수량/총시간 (평균의 평균 아님)")
}
// 분할 실적/다중 설비: 같은 날·품목 여러 실적 → 한 행 합산
{
  const a = aggregateUph([
    { ...base, startedAt: T("2026-01-05T01:00:00Z"), endedAt: T("2026-01-05T01:30:00Z"), goodQty: 30 },
    { ...base, startedAt: T("2026-01-05T01:00:00Z"), endedAt: T("2026-01-05T01:30:00Z"), goodQty: 30 },
  ])
  ok(a.rows.length === 1 && a.rows[0].goodQty === 60 && a.rows[0].minutes === 60 && a.rows[0].uph === 60, "U5 분할·다중설비 실적은 수량·시간을 각각 합산")
}
// KST 자정 경계: 2026-01-05T14:59:59Z = KST 23:59:59 (1/5), 15:00:00Z = KST 1/6 00:00
{
  const a = aggregateUph([
    { ...base, startedAt: T("2026-01-05T14:00:00Z"), endedAt: T("2026-01-05T14:59:59Z"), goodQty: 10 },
    { ...base, startedAt: T("2026-01-05T14:30:00Z"), endedAt: T("2026-01-05T15:00:00Z"), goodQty: 10 },
  ])
  ok(a.rows.map((r) => r.date).join(",") === "2026-01-05,2026-01-06", "U6 KST 자정 경계 날짜 구분")
}
// 종료 시각 없는 실적은 무시
ok(aggregateUph([{ ...base, startedAt: T("2026-01-05T01:00:00Z"), endedAt: null, goodQty: 9 }]).totalGoodQty === 0, "U7 종료시각 없는 실적은 집계 제외")

// 리드타임
{
  const r = computeManufacturingLeadTime({ registeredAt: T("2026-01-01T00:00:00Z"), actualStartAt: T("2026-01-03T00:00:00Z"), completedAt: T("2026-01-05T00:00:00Z") })
  ok(r.valid && r.basis === "ACTUAL_START" && r.days === 2, "L1 등록일이 아닌 실제 착수일 기준")
  const g = computeManufacturingLeadTime({ registeredAt: T("2026-01-01T00:00:00Z"), actualStartAt: null, completedAt: T("2026-01-05T00:00:00Z") })
  ok(g.valid && g.basis === "REGISTERED" && g.days === 4, "L2 착수 기록 없으면 등록일 폴백 + 기준 표시")
  const n = computeManufacturingLeadTime({ registeredAt: T("2026-01-01T00:00:00Z"), actualStartAt: T("2026-01-06T00:00:00Z"), completedAt: T("2026-01-05T00:00:00Z") })
  ok(!n.valid, "L3 완료가 착수보다 빠르면 음수 대신 제외")
  ok(earliestActualStart([null, T("2026-01-04T00:00:00Z"), T("2026-01-02T00:00:00Z")])?.toISOString() === "2026-01-02T00:00:00.000Z", "L4 착수 후보 중 가장 이른 시각")
  ok(earliestActualStart([null, undefined]) === null, "L5 후보 없으면 null")
}

// 소스 연결
const act = read("src/lib/actions/kpi.actions.ts")
ok(act.includes("aggregateUph(") && act.includes("computeManufacturingLeadTime(") && act.includes("endedAt: { gte: from, lt: toExclusive }"), "S1 화면·서버가 같은 계산 모듈 사용, KST 기간 필터")
ok(act.includes("actualProductionEquipmentWhere(f.equipmentIds)"), "S2 설비 필터 유지")
ok(act.includes("workOrderOperationId") && act.includes("purchaseOrderItem.findMany"), "S3 외주 공정 실적은 UPH 제외")

console.log(`\n${pass} passed, ${fail} failed`)
process.exit(fail ? 1 : 0)
