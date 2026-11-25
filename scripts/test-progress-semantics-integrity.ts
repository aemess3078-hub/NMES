import { readFileSync } from "node:fs"
import { join } from "node:path"
import { register } from "tsconfig-paths"
import type { ProductionProgressOperationInput } from "../src/lib/actions/production-progress.types"

register({
  baseUrl: process.cwd(),
  paths: { "@/*": ["src/*"] },
})

const { computeStageSummary } = require("../src/lib/project-stage-progress") as typeof import("../src/lib/project-stage-progress")
const {
  computeProductionOutputQty,
  computeProgressRate,
} = require("../src/lib/actions/production-progress.service") as typeof import("../src/lib/actions/production-progress.service")
const { validateDbTarget } = require("./f23-browser-smoke") as typeof import("./f23-browser-smoke")

let passed = 0
let failed = 0

function assert(condition: boolean, label: string) {
  if (condition) {
    passed++
    console.log(`PASS ${label}`)
  } else {
    failed++
    console.error(`FAIL ${label}`)
  }
}

function formatValue(value: unknown): string {
  return typeof value === "object" ? JSON.stringify(value) : String(value)
}

function assertEqual<T>(actual: T, expected: T, label: string) {
  assert(formatValue(actual) === formatValue(expected), `${label} (expected=${formatValue(expected)}, actual=${formatValue(actual)})`)
}

function assertThrows(run: () => void, includes: string, label: string) {
  try {
    run()
    assert(false, label)
  } catch (error) {
    assert(error instanceof Error && error.message.includes(includes), label)
  }
}

function source(path: string) {
  return readFileSync(join(process.cwd(), path), "utf8")
}

function runProjectStageCalculationAssertions() {
  assertEqual(
    computeStageSummary([
      { seq: 10, name: "A", status: "PENDING" },
      { seq: 20, name: "B", status: "PENDING" },
      { seq: 30, name: "C", status: "PENDING" },
    ]),
    { totalCount: 3, completedCount: 0, percent: 0 },
    "Project 단계 완료율: 모두 대기면 0/3 · 0%"
  )

  assertEqual(
    computeStageSummary([
      { seq: 10, name: "A", status: "COMPLETED" },
      { seq: 20, name: "B", status: "IN_PROGRESS" },
      { seq: 30, name: "C", status: "PENDING" },
    ]),
    { totalCount: 3, completedCount: 1, percent: 33 },
    "Project 단계 완료율: 1/3이면 반올림 33%"
  )

  assertEqual(
    computeStageSummary([
      { seq: 10, name: "A", status: "COMPLETED" },
      { seq: 20, name: "B", status: "COMPLETED" },
      { seq: 30, name: "C", status: "COMPLETED" },
    ]),
    { totalCount: 3, completedCount: 3, percent: 100 },
    "Project 단계 완료율: 모두 완료면 3/3 · 100%"
  )

  assertEqual(
    computeStageSummary([]),
    { totalCount: 0, completedCount: 0, percent: 0 },
    "Project 단계 완료율: 단계가 없으면 0/0 · 0%"
  )
}

function runProductionCalculationAssertions() {
  const operations: ProductionProgressOperationInput[] = [
    {
      id: "op10",
      seq: 10,
      status: "COMPLETED",
      plannedQty: 100,
      completedQty: 100,
      operationName: "OP10",
      routingOperationId: "rt10",
      equipmentName: null,
      assignments: [],
      productionResults: [{ goodQty: 100, startedAt: new Date("2026-09-29T00:00:00Z") }],
    },
    {
      id: "op20",
      seq: 20,
      status: "COMPLETED",
      plannedQty: 100,
      completedQty: 80,
      operationName: "OP20",
      routingOperationId: "rt20",
      equipmentName: null,
      assignments: [],
      productionResults: [{ goodQty: 80, startedAt: new Date("2026-09-29T01:00:00Z") }],
    },
    {
      id: "op30",
      seq: 30,
      status: "IN_PROGRESS",
      plannedQty: 100,
      completedQty: 50,
      operationName: "OP30",
      routingOperationId: "rt30",
      equipmentName: null,
      assignments: [],
      productionResults: [{ goodQty: 50, startedAt: new Date("2026-09-29T02:00:00Z") }],
    },
  ]

  const productionOutputQty = computeProductionOutputQty(operations)
  assertEqual(productionOutputQty, 50, "MES 생산실적: 실적 있는 최고 seq 공정 goodQty만 사용")
  assertEqual(computeProgressRate(100, productionOutputQty), 50, "MES 생산 달성률: productionOutputQty / WorkOrder.plannedQty")
}

function runDbTargetGuardAssertions() {
  // Phase 6: 원격 Supabase 대상 → 로컬 *_test DB 전용 가드로 전환(차단 범위는 오히려 넓어짐)
  const localUrl = "postgresql://u:secret@127.0.0.1:54329/nmes_v2_guard_test?schema=public"
  const cheongunUrl = "postgresql://postgres.exampleprojectref0001:secret@example.supabase.co/postgres"
  const cnsUrl = "postgresql://postgres.exampleprojectref0002:secret@example.supabase.co/postgres"
  const otherUrl = "postgresql://postgres.otherprojectref:secret@example.supabase.co/postgres"
  const localNonTestUrl = "postgresql://u:secret@127.0.0.1:5432/postgres"

  validateDbTarget(localUrl, undefined)
  assert(true, "DB guard: DATABASE_URL=로컬 *_test, DIRECT_URL 없음은 통과")

  validateDbTarget(localUrl, localUrl)
  assert(true, "DB guard: DATABASE_URL=로컬 *_test, DIRECT_URL=동일은 통과")

  assertThrows(() => validateDbTarget(cnsUrl, localUrl), "CNS Supabase DATABASE_URL", "DB guard: DATABASE_URL=CNS, DIRECT_URL=로컬은 차단")
  assertThrows(() => validateDbTarget(otherUrl, localUrl), "must point to a local *_test database", "DB guard: DATABASE_URL=기타 원격, DIRECT_URL=로컬은 차단")
  assertThrows(() => validateDbTarget(cheongunUrl, localUrl), "must point to a local *_test database", "DB guard: DATABASE_URL=청운 원격은 더 이상 허용하지 않음(차단)")
  assertThrows(() => validateDbTarget(localNonTestUrl, undefined), "must point to a local *_test database", "DB guard: 로컬이라도 *_test 가 아닌 DB(5432/postgres)는 차단")
  assertThrows(() => validateDbTarget(localUrl, cnsUrl), "CNS Supabase DIRECT_URL", "DB guard: DATABASE_URL=로컬, DIRECT_URL=CNS는 차단")
  assertThrows(() => validateDbTarget(localUrl, otherUrl), "must point to a local *_test database", "DB guard: DIRECT_URL 이 원격이면 차단")
  assertThrows(() => validateDbTarget(undefined, localUrl), "requires DATABASE_URL", "DB guard: DATABASE_URL 없음, DIRECT_URL=로컬은 차단")
}

function runSourceAssertions() {
  const projectPage = source("src/app/app/mes/project-progress/page.tsx")
  const projectColumns = source("src/app/app/mes/project-progress/columns.tsx")
  const projectDetail = source("src/app/app/mes/project-progress/project-progress-detail-sheet.tsx")
  const projectStageHelper = source("src/lib/project-stage-progress.ts")
  const productionColumns = source("src/app/app/mes/production-progress/columns.tsx")
  const productionClient = source("src/app/app/mes/production-progress/production-progress-client.tsx")
  const productionSummary = source("src/app/app/mes/production-progress/production-summary.tsx")
  const productionService = source("src/lib/actions/production-progress.service.ts")
  const salesOrderProgress = source("src/lib/sales-order-progress.server.ts")
  const productionDailyReport = source("src/app/app/mes/reports/production-daily/production-daily-report-client.tsx")
  const schema = source("prisma/schema.prisma")
  const f23BrowserSmoke = source("scripts/f23-browser-smoke.ts")

  assert(!projectPage.includes("단계 진행률"), "Project page에서 '단계 진행률' 표현 제거")
  assert(projectPage.includes("단계 완료율"), "Project page 설명이 단계 완료율 의미를 드러냄")
  assert(projectColumns.includes('header: "단계 완료율"'), "Project 목록 progress column header가 단계 완료율")
  assert(projectDetail.includes("단계 완료율"), "Project 상세 label이 단계 완료율")
  assert(!projectDetail.includes("프로젝트 진행률"), "Project 상세에서 모호한 프로젝트 진행률 label 제거")

  assert(productionColumns.includes('title="생산 달성률"'), "Production 목록 progressRate header가 생산 달성률")
  assert(productionClient.includes('label="전체 생산 달성률"'), "Production 상단 KPI label이 전체 생산 달성률")
  assert(productionSummary.includes('label="전체 생산 달성률"'), "Production 요약 기존 전체 생산 달성률 label 유지")

  assert(!productionDailyReport.includes("진행률(%)"), "F24 production-daily Excel 진행률 컬럼 제거")
  assert(!productionDailyReport.includes("전체진행률"), "F24 production-daily 전체진행률 KPI 제거")
  assert(productionDailyReport.includes("공정계획수량") && productionDailyReport.includes("실적수량"), "F24 production-daily 수량 label 의미 분리")
  assert(!schema.includes("productionProgress") && !schema.includes("progressPercent"), "Schema에 프로젝트 생산률/progressPercent 컬럼 없음")
  assert(salesOrderProgress.includes("computeProductionOutputQty") && salesOrderProgress.includes("producedQty"), "F22 sales-order progress 정본 파일은 유지")

  for (const forbidden of ["ProductionResult", "WorkOrder", "ProductionPlan", "sales-order-progress", "production-progress.service"]) {
    assert(!projectStageHelper.includes(forbidden), `Project stage helper가 MES 생산 정본(${forbidden})을 import/참조하지 않음`)
  }
  assert(!productionService.includes("ProjectStage") && !productionService.includes("computeStageSummary"), "Production progress service가 ProjectStage 단계 완료율을 참조하지 않음")

  assert(f23BrowserSmoke.includes("evaluateLocalTestDb") && f23BrowserSmoke.includes("NMES_TEST_DB_CONFIRM"), "F23 browser smoke가 로컬 *_test DB 가드(확인 변수 포함)를 사용함")
  assert(f23BrowserSmoke.includes('const FORBIDDEN_CNS_REF = "exampleprojectref0002"'), "F23 browser smoke가 CNS Supabase ref를 명시 차단함")
  assert(f23BrowserSmoke.includes("function assertDbTarget()"), "F23 browser smoke가 DB target validation 함수를 가짐")
  assert(f23BrowserSmoke.includes("validateDbTarget(process.env.DATABASE_URL, process.env.DIRECT_URL)"), "F23 browser smoke가 DATABASE_URL을 정본으로 guard를 호출함")
  assert(f23BrowserSmoke.includes("if (!dbUrl)") && f23BrowserSmoke.includes("requires DATABASE_URL"), "F23 browser smoke가 DATABASE_URL 존재를 필수로 검사함")
  assert(f23BrowserSmoke.includes("!verdict.ok") && !f23BrowserSmoke.includes("REQUIRED_CHEONGUN_REF"), "F23 browser smoke가 DATABASE_URL 이 로컬 *_test 일 것을 필수로 검사하고 원격 ref 를 허용하지 않음")
  assert(!f23BrowserSmoke.includes("dbUrls.some"), "F23 browser smoke가 DIRECT_URL만 청운이어도 통과하는 some() 방식을 쓰지 않음")
  assert(f23BrowserSmoke.indexOf("assertDbTarget()") < f23BrowserSmoke.indexOf("const fixture = await createFixture()"), "F23 browser smoke가 fixture 생성 전 DB target guard를 호출함")
  assert(f23BrowserSmoke.includes("CNS Supabase DATABASE_URL") && f23BrowserSmoke.includes("CNS Supabase DIRECT_URL"), "F23 browser smoke가 DATABASE_URL/DIRECT_URL CNS DB를 fail-fast로 차단함")
}

runProjectStageCalculationAssertions()
runProductionCalculationAssertions()
runDbTargetGuardAssertions()
runSourceAssertions()

console.log(`\n${passed} passed, ${failed} failed`)
if (failed > 0) process.exit(1)
