/**
 * S-05 / H-07 + B-22 1단계 테스트 (실제 로컬 PostgreSQL *_test)
 *  - 6개 역할 × (조회, 저장, 빌더 코드그룹 조회, 번호 발급) 권한
 *  - RolePermission 행 유/무와 무관하게 Developer/OWNER/ADMIN 만 관리 가능
 *  - 규칙 검증(SEQ 정확히 1개 등), KST 날짜·기간 키, 미리보기=서버 채번 일치, 감사로그, 기존 시퀀스 불변
 */
import assert from "node:assert/strict"
import {
  ALL_ROLE_KEYS, cleanupHarness, isDenied, loginAs, outcome, prisma, seedHarness, setRawToken, type Harness,
} from "./helpers/action-test-harness"

let passed = 0
function ok(value: unknown, label: string) { assert.ok(value, label); passed += 1; console.log(`PASS ${label}`) }

const core = require("../src/lib/numbering-rule-core") as typeof import("../src/lib/numbering-rule-core")
const developer = require("../src/lib/developer") as typeof import("../src/lib/developer")

const tok = (t: object, i: number) => ({ id: `t${i}`, ...t })
const goodTokens = [
  tok({ type: "FIXED", value: "LOT" }, 1), tok({ type: "SEPARATOR", value: "-" }, 2),
  tok({ type: "DATE", format: "YYYY" }, 3), tok({ type: "DATE", format: "MM" }, 4), tok({ type: "DATE", format: "DD" }, 5),
  tok({ type: "SEPARATOR", value: "-" }, 6), tok({ type: "SEQ", digits: 4 }, 7),
]

async function withFixedNow<T>(iso: string, fn: () => Promise<T>): Promise<T> {
  const RealDate = Date
  const fixed = new RealDate(iso).getTime()
  // class extends Date 는 ES5 다운레벨 컴파일에서 깨지므로 생성자 함수 + 공유 prototype 으로 대체한다.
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
  // ── 순수 로직: 권한 헬퍼 ─────────────────────────────────────────────────────
  const u = (loginId: string, role: string) => ({ loginId, role })
  ok(developer.canManageNumberingRules(u("test", "OWNER")), "헬퍼: Developer 허용")
  ok(developer.canManageNumberingRules(u("test", "VIEWER")), "헬퍼: 개발자 loginId 는 역할과 무관하게 허용")
  ok(developer.canManageNumberingRules(u("x", "OWNER")) && developer.canManageNumberingRules(u("x", "ADMIN")), "헬퍼: OWNER·ADMIN 허용")
  ok(["MANAGER", "OPERATOR", "VIEWER"].every((r) => !developer.canManageNumberingRules(u("x", r))), "헬퍼: MANAGER·OPERATOR·VIEWER 금지")
  ok(!developer.canManageNumberingRules(null) && !developer.canManageNumberingRules(undefined), "헬퍼: 비로그인 금지")

  // ── 순수 로직: 규칙 검증 ─────────────────────────────────────────────────────
  ok(core.validateNumberingRuleTokens(goodTokens).ok, "검증: 정상 규칙 통과")
  const bad = (tokens: unknown, re: RegExp, label: string) => {
    const r = core.validateNumberingRuleTokens(tokens)
    ok(!r.ok && r.errors.some((e) => re.test(e)), label)
  }
  bad([], /최소 1개/, "검증: 빈 규칙 거부")
  bad("x", /최소 1개/, "검증: 배열 아님 거부")
  bad([tok({ type: "FIXED", value: "LOT" }, 1), tok({ type: "DATE", format: "DD" }, 2)], /순번.*1개 필요/, "검증: SEQ 없는 규칙 거부(모든 번호가 같아짐)")
  bad([...goodTokens, tok({ type: "SEQ", digits: 3 }, 9)], /1개만/, "검증: SEQ 2개 거부")
  bad([tok({ type: "SEQ", digits: 0 }, 1)], /자릿수/, "검증: 자릿수 0 거부")
  bad([tok({ type: "SEQ", digits: 11 }, 1)], /자릿수/, "검증: 자릿수 11 거부")
  bad([tok({ type: "SEQ", digits: 2.5 }, 1)], /자릿수/, "검증: 정수 아닌 자릿수 거부")
  bad([tok({ type: "FIXED", value: "" }, 1), tok({ type: "SEQ", digits: 3 }, 2)], /고정 문자/, "검증: 빈 고정 문자 거부")
  bad([tok({ type: "FIXED", value: "A B" }, 1), tok({ type: "SEQ", digits: 3 }, 2)], /공백/, "검증: 공백 포함 거부")
  bad([tok({ type: "FIXED", value: "A\nB" }, 1), tok({ type: "SEQ", digits: 3 }, 2)], /공백|제어/, "검증: 제어문자 거부")
  bad([tok({ type: "FIXED", value: "X".repeat(21) }, 1), tok({ type: "SEQ", digits: 3 }, 2)], /20자/, "검증: 20자 초과 거부")
  bad([tok({ type: "DATE", format: "HH" }, 1), tok({ type: "SEQ", digits: 3 }, 2)], /날짜 형식/, "검증: 알 수 없는 날짜 형식 거부")
  bad([tok({ type: "CONTEXT", key: "NOPE" }, 1), tok({ type: "SEQ", digits: 3 }, 2)], /구분 항목/, "검증: 알 수 없는 CONTEXT 키 거부")
  bad([tok({ type: "WAT" }, 1), tok({ type: "SEQ", digits: 3 }, 2)], /알 수 없는 항목/, "검증: 알 수 없는 토큰 유형 거부")
  bad(Array.from({ length: 31 }, (_, i) => tok(i === 0 ? { type: "SEQ", digits: 3 } : { type: "SEPARATOR", value: "-" }, i)), /최대 30개/, "검증: 토큰 31개 거부")
  ok(core.isNumberingRuleType("LOT") && core.isNumberingRuleType("SERIAL") && !core.isNumberingRuleType("OTHER") && !core.isNumberingRuleType(undefined), "번호 유형: LOT·SERIAL(제조번호)만 허용")

  // ── 순수 로직: KST ──────────────────────────────────────────────────────────
  const kstEarly = new Date("2026-03-31T15:30:00Z") // 한국 2026-04-01 00:30
  const calEarly = core.getKstCalendar(kstEarly)
  ok(calEarly.year === 2026 && calEarly.month === 4 && calEarly.day === 1 && calEarly.julianDay === 91, "KST: UTC 3/31 15:30 은 한국 4/1 (율리우스 91)")
  ok(core.resolveDateToken("DD", kstEarly) === "01" && core.resolveDateToken("MM", kstEarly) === "04", "KST: 날짜 토큰은 한국 날짜")
  ok(core.computePeriodKey(goodTokens as never, kstEarly) === "20260401", "KST: 일 단위 기간 키는 한국 날짜 (UTC 였다면 20260331)")
  ok(core.computePeriodKey(goodTokens as never, new Date("2026-04-01T14:59:59Z")) === "20260401" && core.computePeriodKey(goodTokens as never, new Date("2026-04-01T15:00:00Z")) === "20260402", "KST: 자정(UTC 15:00) 경계에서 기간 키가 바뀐다")
  const monthTokens = [tok({ type: "DATE", format: "MM" }, 1), tok({ type: "SEQ", digits: 3 }, 2)]
  ok(core.computePeriodKey(monthTokens as never, new Date("2026-04-30T15:30:00Z")) === "202605", "KST: 월 단위 — UTC 4/30 15:30 은 한국 5월")
  const yearTokens = [tok({ type: "DATE", format: "YYYY" }, 1), tok({ type: "SEQ", digits: 3 }, 2)]
  ok(core.computePeriodKey(yearTokens as never, new Date("2025-12-31T15:00:00Z")) === "2026", "KST: 연 단위 — UTC 12/31 15:00 은 한국 새해")
  ok(core.computePeriodKey([tok({ type: "SEQ", digits: 3 }, 1)] as never) === "ALL", "기간 키: 날짜 토큰이 없으면 ALL")
  ok(core.getKstCalendar(new Date("2024-12-31T00:00:00Z")).julianDay === 366, "KST: 윤년 율리우스일 366")
  ok(core.resolveDateToken("WEEK", kstEarly) === `W${String(core.getKstCalendar(kstEarly).weekNumber).padStart(2, "0")}`, "KST: WEEK 토큰 형식")
  const rendered = core.renderNumber(goodTokens as never, 7, {}, kstEarly)
  ok(rendered === "LOT-20260401-0007", `렌더링: ${rendered}`)
  ok(core.renderNumber(goodTokens as never, 1, {}, kstEarly, { preview: true }) === "LOT-20260401-0001", "미리보기(서버 코드 공유)와 실제 렌더링이 같은 형식")

  // ── 서버 액션: 역할별 ────────────────────────────────────────────────────────
  const h: Harness = await seedHarness("p1num")
  const actions = require("../src/lib/actions/numbering-rule.actions") as typeof import("../src/lib/actions/numbering-rule.actions")
  try {
    const canManage: Record<string, boolean> = { DEVELOPER: true, OWNER: true, ADMIN: true, MANAGER: false, OPERATOR: false, VIEWER: false }

    // RolePermission 행이 기본값 / 모두 허용 / 모두 거부 / 없음 인 상황에서도 결과가 같아야 한다
    for (const scenario of ["default-matrix", "all-lot-allowed", "all-lot-denied", "no-lot-rows"] as const) {
      if (scenario === "all-lot-allowed") {
        await prisma.rolePermission.updateMany({ where: { tenantId: h.tenantId, resource: "LOT" }, data: { isAllowed: true } })
      } else if (scenario === "all-lot-denied") {
        await prisma.rolePermission.updateMany({ where: { tenantId: h.tenantId, resource: "LOT" }, data: { isAllowed: false } })
      } else if (scenario === "no-lot-rows") {
        await prisma.rolePermission.deleteMany({ where: { tenantId: h.tenantId, resource: "LOT" } })
      }
      for (const key of ALL_ROLE_KEYS) {
        loginAs(h.users[key])
        const expected = canManage[key]
        const read = await outcome(() => actions.getNumberingRules(h.tenantId))
        const groups = await outcome(() => actions.getCodeGroupsForBuilder(h.tenantId))
        const save = await outcome(() => actions.upsertNumberingRule(h.tenantId, "LOT", goodTokens as never))
        ok(read.ok === expected && groups.ok === expected, `[${scenario}] ${key}: 규칙 조회·코드그룹 조회 ${expected ? "허용" : "거부"}`)
        ok(expected ? save.ok && save.value.success === true : isDenied(save), `[${scenario}] ${key}: 규칙 저장 ${expected ? "허용" : "거부"}`)
      }
    }
    loginAs(null)
    ok(isDenied(await outcome(() => actions.getNumberingRules(h.tenantId))) && isDenied(await outcome(() => actions.upsertNumberingRule(h.tenantId, "LOT", goodTokens as never))), "비로그인: 조회·저장 거부")
    setRawToken("a.b.c")
    ok(isDenied(await outcome(() => actions.upsertNumberingRule(h.tenantId, "LOT", goodTokens as never))), "위조 토큰: 저장 거부")

    // SERIAL(제조번호) 도 같은 정책
    for (const key of ALL_ROLE_KEYS) {
      loginAs(h.users[key])
      const save = await outcome(() => actions.upsertNumberingRule(h.tenantId, "SERIAL", goodTokens as never))
      ok(canManage[key] ? save.ok : isDenied(save), `SERIAL(제조번호) 규칙 저장: ${key} ${canManage[key] ? "허용" : "거부"}`)
    }

    // 권한 없는 역할의 시도가 저장된 규칙을 바꾸지 않음
    loginAs(h.users.OWNER)
    const marker = [tok({ type: "FIXED", value: "OWNER" }, 1), tok({ type: "SEQ", digits: 3 }, 2)]
    await actions.upsertNumberingRule(h.tenantId, "LOT", marker as never)
    loginAs(h.users.MANAGER)
    await outcome(() => actions.upsertNumberingRule(h.tenantId, "LOT", goodTokens as never))
    const stored = await prisma.numberingRule.findUnique({ where: { tenantId_type: { tenantId: h.tenantId, type: "LOT" } } })
    ok(JSON.stringify(stored?.tokens) === JSON.stringify(marker), "MANAGER 의 저장 시도는 기존 규칙을 변경하지 않음")

    // 검증 실패는 결과로 반환(저장 안 됨, 감사로그 없음)
    loginAs(h.users.ADMIN)
    const auditBefore = await prisma.auditLog.count({ where: { tenantId: h.tenantId, entityType: "NumberingRule" } })
    const noSeq = await actions.upsertNumberingRule(h.tenantId, "LOT", [tok({ type: "FIXED", value: "LOT" }, 1)] as never)
    ok(noSeq.success === false && /순번/.test((noSeq as { error: string }).error), "SEQ 없는 규칙 저장은 사용자용 메시지로 거부")
    const badType = await actions.upsertNumberingRule(h.tenantId, "NOPE" as never, goodTokens as never)
    ok(badType.success === false, "알 수 없는 번호 유형 거부")
    ok((await prisma.auditLog.count({ where: { tenantId: h.tenantId, entityType: "NumberingRule" } })) === auditBefore, "거부된 저장은 감사로그를 남기지 않음")

    // 감사로그: 변경 전후·변경자
    const logs = await prisma.auditLog.findMany({ where: { tenantId: h.tenantId, entityType: "NumberingRule" }, orderBy: { actedAt: "asc" } })
    ok(logs.length > 0 && logs.every((l) => !!l.actorId), "규칙 저장 감사로그에는 변경자가 기록된다")
    const newTokens = [tok({ type: "FIXED", value: "ADM" }, 1), tok({ type: "SEQ", digits: 5 }, 2)]
    await actions.upsertNumberingRule(h.tenantId, "LOT", newTokens as never)
    const last = (await prisma.auditLog.findMany({ where: { tenantId: h.tenantId, entityType: "NumberingRule", actorId: h.users.ADMIN.profileId }, orderBy: { actedAt: "desc" }, take: 1 }))[0]
    ok(last.action === "UPDATE" && JSON.stringify((last.beforeData as { tokens: unknown }).tokens) === JSON.stringify(marker) && JSON.stringify((last.afterData as { tokens: unknown }).tokens) === JSON.stringify(newTokens), "감사로그: UPDATE, 변경 전 규칙과 변경 후 규칙이 모두 기록")
    ok(logs.some((l) => l.action === "CREATE"), "감사로그: 최초 생성은 CREATE")

    // ── 번호 발급: LOT CREATE 권한 유지, KST 기간 키, 기존 시퀀스 불변 ──────────────
    loginAs(h.users.OWNER)
    await actions.upsertNumberingRule(h.tenantId, "LOT", goodTokens as never)
    const rule = await prisma.numberingRule.findUniqueOrThrow({ where: { tenantId_type: { tenantId: h.tenantId, type: "LOT" } } })
    await prisma.numberingSequence.create({ data: { ruleId: rule.id, periodKey: "20200101", current: 41 } })
    await actions.upsertNumberingRule(h.tenantId, "LOT", goodTokens as never)
    ok((await prisma.numberingSequence.findFirstOrThrow({ where: { ruleId: rule.id, periodKey: "20200101" } })).current === 41, "규칙 저장은 기존 시퀀스 값을 바꾸지 않음")

    // RolePermission 을 기본 상태로 되돌린다(MANAGER 는 LOT CREATE 허용, OPERATOR 는 거부)
    await prisma.rolePermission.deleteMany({ where: { tenantId: h.tenantId, resource: "LOT" } })
    loginAs(h.users.OWNER)
    const { ensurePermissionMatrix } = require("../src/lib/actions/permission.actions") as typeof import("../src/lib/actions/permission.actions")
    await ensurePermissionMatrix(h.tenantId)

    loginAs(h.users.MANAGER)
    const early = await withFixedNow("2026-03-31T15:30:00Z", () => actions.generateNumber(h.tenantId, "LOT"))
    ok(early === "LOT-20260401-0001", `KST 00:30 발급은 한국 날짜 기준: ${early}`)
    const second = await withFixedNow("2026-03-31T15:45:00Z", () => actions.generateNumber(h.tenantId, "LOT"))
    ok(second === "LOT-20260401-0002", "같은 한국 날짜 안에서 순번이 이어진다")
    const nextDay = await withFixedNow("2026-04-01T15:00:00Z", () => actions.generateNumber(h.tenantId, "LOT"))
    ok(nextDay === "LOT-20260402-0001", "한국 자정이 지나면 다음 날짜로 순번이 재시작")
    const keys = (await prisma.numberingSequence.findMany({ where: { ruleId: rule.id }, select: { periodKey: true } })).map((s) => s.periodKey).sort()
    ok(keys.includes("20260401") && keys.includes("20260402") && !keys.includes("20260331"), "기간 키는 KST (UTC 날짜 20260331 키가 생성되지 않음)")

    loginAs(h.users.OPERATOR)
    ok(isDenied(await outcome(() => actions.generateNumber(h.tenantId, "LOT"))), "OPERATOR: 번호 발급은 LOT CREATE 없이 거부(기존 정책 유지)")

    loginAs(h.users.OWNER)
    const concurrent = await withFixedNow("2026-05-10T03:00:00Z", () => Promise.all(Array.from({ length: 15 }, () => actions.generateNumber(h.tenantId, "LOT"))))
    ok(new Set(concurrent).size === 15, "동시 15건 발급: 중복 번호 없음")

    console.log(`\nnumbering rule management: ${passed} PASS`)
  } finally {
    await cleanupHarness(h)
    await prisma.$disconnect()
  }
}
main().catch((e) => { console.error(e); process.exit(1) })
