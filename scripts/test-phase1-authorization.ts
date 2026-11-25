/**
 * Phase 1 인가 테스트 (실제 로컬 PostgreSQL *_test, 역할별 서버 액션 직접 호출)
 *  - S-01: createSupportRequest / updateSupportRequest / upsertTagCurrentValue / generateNumber
 *  - H-25: 공식 답변·처리상태 변경은 Developer 전용, 작성자 위장 방지, 조회 범위
 *  - S-04: 선별 조회 액션의 읽기 가드(페이지 규칙과 동일한 의미)
 */
import assert from "node:assert/strict"
import {
  ALL_ROLE_KEYS, cleanupHarness, isDenied, loginAs, outcome, prisma, seedHarness, setRawToken,
  type Harness, type RoleKey,
} from "./helpers/action-test-harness"

let passed = 0
function ok(value: unknown, label: string) { assert.ok(value, label); passed += 1; console.log(`PASS ${label}`) }

async function main() {
  const h: Harness = await seedHarness("p1auth")
  const support = require("../src/lib/actions/support-request.actions") as typeof import("../src/lib/actions/support-request.actions")
  const tags = require("../src/lib/actions/tag-current-value.actions") as typeof import("../src/lib/actions/tag-current-value.actions")
  const numbering = require("../src/lib/actions/numbering-rule.actions") as typeof import("../src/lib/actions/numbering-rule.actions")

  try {
    // ── 지원요청 등록: 모든 로그인 역할 허용, 작성자는 세션 ─────────────────────
    const created: Record<string, string> = {}
    for (const key of ALL_ROLE_KEYS) {
      loginAs(h.users[key])
      const res = await outcome(() =>
        support.createSupportRequest({ type: "BUG_REPORT", priority: "NORMAL", title: `req-${key}`, content: `content ${key}`,
          // 위장 시도: 클라이언트가 다른 작성자·테넌트를 넣어 보낸다 (타입 밖 필드)
          ...({ authorId: h.users.OWNER.profileId, tenantId: "tenant-other" } as object) } as never),
      )
      ok(res.ok, `${key}: 지원요청 등록 허용`)
      if (res.ok) {
        created[key] = res.value.id
        ok(res.value.authorId === h.users[key].profileId, `${key}: 작성자는 세션 사용자(위장 입력 무시)`)
        ok(res.value.tenantId === h.tenantId, `${key}: 테넌트는 세션 기준(위장 입력 무시)`)
      }
    }
    loginAs(null)
    ok(isDenied(await outcome(() => support.createSupportRequest({ type: "BUG_REPORT", priority: "NORMAL", title: "anon", content: "anon" }))), "비로그인: 지원요청 등록 거부")
    setRawToken("garbage")
    ok(isDenied(await outcome(() => support.createSupportRequest({ type: "BUG_REPORT", priority: "NORMAL", title: "forged", content: "forged" }))), "위조 토큰: 지원요청 등록 거부")
    loginAs(h.users.VIEWER)
    ok(!(await outcome(() => support.createSupportRequest({ type: "BUG_REPORT", priority: "NORMAL", title: "  ", content: "x" }))).ok, "빈 제목 거부")
    ok(!(await outcome(() => support.createSupportRequest({ type: "NOPE" as never, priority: "NORMAL", title: "t", content: "x" }))).ok, "잘못된 유형 거부")
    ok(!(await outcome(() => support.createSupportRequest({ type: "BUG_REPORT", priority: "NORMAL", title: "t".repeat(201), content: "x" }))).ok, "제목 길이 초과 거부")
    ok((await prisma.supportRequest.count({ where: { tenantId: h.tenantId } })) === ALL_ROLE_KEYS.length, "거부된 요청은 저장되지 않음")

    // ── 공식 답변·처리상태 변경: Developer 전용 (H-25) ─────────────────────────
    const target = created.VIEWER
    for (const key of ALL_ROLE_KEYS) {
      loginAs(h.users[key])
      const res = await outcome(() => support.updateSupportRequest({ id: target, status: "ANSWERED", answer: `answer by ${key}`, adminNote: "note" }))
      if (key === "DEVELOPER") {
        ok(res.ok, "DEVELOPER: 공식 답변·상태 변경 허용")
        if (res.ok) {
          ok(res.value.handledById === h.users.DEVELOPER.profileId && res.value.status === "ANSWERED" && !!res.value.handledAt, "DEVELOPER: 처리자는 세션 사용자, 처리일시 기록")
        }
      } else {
        ok(isDenied(res), `${key}: 공식 답변·상태 변경 거부 (OWNER/ADMIN/MANAGER 포함)`)
      }
    }
    loginAs(null)
    ok(isDenied(await outcome(() => support.updateSupportRequest({ id: target, status: "COMPLETED" }))), "비로그인: 처리 거부")
    // 처리자 위장: 입력의 handledById 는 무시되어야 한다
    loginAs(h.users.DEVELOPER)
    const spoof = await outcome(() => support.updateSupportRequest({ id: created.OWNER, status: "IN_PROGRESS", ...({ handledById: h.users.VIEWER.profileId } as object) } as never))
    ok(spoof.ok && spoof.value.handledById === h.users.DEVELOPER.profileId, "처리자 위장 입력(handledById) 무시")
    ok(!(await outcome(() => support.updateSupportRequest({ id: created.OWNER, status: "BOGUS" as never }))).ok, "잘못된 처리 상태 거부")
    ok(!(await outcome(() => support.updateSupportRequest({ id: "does-not-exist", status: "OPEN" }))).ok, "존재하지 않는 요청 수정 거부")
    const after = await prisma.supportRequest.findUnique({ where: { id: created.VIEWER } })
    ok(after?.answer === "answer by DEVELOPER", "거부된 역할의 답변은 저장되지 않고 Developer 답변만 남음")

    // ── 조회 범위: 일반 역할은 본인 것만, OWNER/ADMIN/MANAGER/개발자는 전체(기존 정책) ──
    for (const key of ALL_ROLE_KEYS) {
      loginAs(h.users[key])
      const list = await support.getSupportRequests("ignored", "ignored", true) // 클라이언트 인자(isAdmin=true)를 믿지 않아야 함
      const viewAll = key === "DEVELOPER" || key === "OWNER" || key === "ADMIN" || key === "MANAGER"
      ok(viewAll ? list.length === ALL_ROLE_KEYS.length : list.length === 1 && list[0].authorId === h.users[key].profileId,
        `${key}: 목록 범위 ${viewAll ? "전체" : "본인만"} (클라이언트 isAdmin=true 인자 무시)`)
      const single = await support.getSupportRequestById(created.OWNER)
      ok(viewAll ? !!single : single === null, `${key}: 타인 요청 단건 조회 ${viewAll ? "허용" : "차단"}`)
    }
    loginAs(null)
    ok(isDenied(await outcome(() => support.getSupportRequests("t", "p", true))), "비로그인: 목록 조회 거부")
    ok(isDenied(await outcome(() => support.getSupportRequestById(created.OWNER))), "비로그인: 단건 조회 거부")

    // ── upsertTagCurrentValue ──────────────────────────────────────────────────
    const conn = await ensureTag(h)
    const tagFor: Array<[RoleKey, boolean]> = [["DEVELOPER", true], ["OWNER", true], ["ADMIN", true], ["MANAGER", false], ["OPERATOR", false], ["VIEWER", false]]
    const perm = await prisma.rolePermission.findMany({ where: { tenantId: h.tenantId, resource: "TAG_MANAGEMENT", action: "UPDATE" } })
    for (const [key] of tagFor) {
      loginAs(h.users[key])
      const row = perm.find((p) => p.role === h.users[key].role)
      const expected = key === "DEVELOPER" || key === "OWNER" || !!row?.isAllowed
      const res = await outcome(() => tags.upsertTagCurrentValue(conn.tagId, "42", 42, "GOOD", new Date()))
      ok(res.ok === expected, `${key}: upsertTagCurrentValue ${expected ? "허용" : "거부"} (TAG_MANAGEMENT UPDATE 매트릭스 기준)`)
    }
    loginAs(null)
    ok(isDenied(await outcome(() => tags.upsertTagCurrentValue(conn.tagId, "1", 1, "GOOD", new Date()))), "비로그인: upsertTagCurrentValue 거부")
    setRawToken("a.b.c")
    ok(isDenied(await outcome(() => tags.upsertTagCurrentValue(conn.tagId, "1", 1, "GOOD", new Date()))), "위조 토큰: upsertTagCurrentValue 거부")
    loginAs(h.users.OWNER)
    ok(!(await outcome(() => tags.upsertTagCurrentValue("no-such-tag", "1", 1, "GOOD", new Date()))).ok, "존재하지 않는 태그 거부")
    ok(!(await outcome(() => tags.upsertTagCurrentValue(conn.tagId, "1", Number.NaN, "GOOD", new Date()))).ok, "NaN 숫자 값 거부")
    ok(!(await outcome(() => tags.upsertTagCurrentValue(conn.tagId, "1", 1, "GOOD", new Date("invalid")))).ok, "잘못된 시각 거부")

    // ── generateNumber: LOT CREATE 권한 ───────────────────────────────────────
    const lotCreate = await prisma.rolePermission.findMany({ where: { tenantId: h.tenantId, resource: "LOT", action: "CREATE" } })
    for (const key of ALL_ROLE_KEYS) {
      loginAs(h.users[key])
      const row = lotCreate.find((p) => p.role === h.users[key].role)
      const expected = h.users[key].role === "OWNER" || !!row?.isAllowed
      const res = await outcome(() => numbering.generateNumber(h.tenantId, "LOT"))
      ok(res.ok === expected, `${key}: generateNumber(LOT) ${expected ? "허용" : "거부"} (LOT CREATE 매트릭스 기준)`)
    }
    loginAs(null)
    const seqBefore = await prisma.numberingSequence.count({ where: { rule: { tenantId: h.tenantId } } })
    ok(isDenied(await outcome(() => numbering.generateNumber(h.tenantId, "LOT"))), "비로그인: generateNumber 거부")
    ok((await prisma.numberingSequence.count({ where: { rule: { tenantId: h.tenantId } } })) === seqBefore, "거부된 호출은 시퀀스를 소모하지 않음")

    // ── S-04 읽기 가드: 페이지 규칙과 같은 의미 ──────────────────────────────
    const costing = require("../src/lib/actions/costing.actions") as typeof import("../src/lib/actions/costing.actions")
    const quotation = require("../src/lib/actions/quotation.actions") as typeof import("../src/lib/actions/quotation.actions")
    loginAs(null)
    ok(isDenied(await outcome(() => quotation.getQuotations())), "비로그인: getQuotations 거부")
    ok(isDenied(await outcome(() => costing.fetchCostHistory("none"))), "비로그인: fetchCostHistory 거부")
    // 권한 행이 설정되지 않은 resource 는 현행 페이지처럼 허용(회귀 방지)
    await prisma.rolePermission.deleteMany({ where: { tenantId: h.tenantId, role: "VIEWER", resource: "QUOTATION", action: "READ" } })
    loginAs(h.users.VIEWER)
    ok((await outcome(() => quotation.getQuotations())).ok, "VIEWER: READ 행 미설정 resource 는 허용(현행 페이지 동작 유지)")
    await prisma.rolePermission.create({ data: { tenantId: h.tenantId, role: "VIEWER", resource: "QUOTATION", action: "READ", isAllowed: false } })
    ok(isDenied(await outcome(() => quotation.getQuotations())), "VIEWER: READ 가 명시적으로 false 면 직접 호출도 거부")
    await prisma.rolePermission.updateMany({ where: { tenantId: h.tenantId, role: "VIEWER", resource: "QUOTATION", action: "READ" }, data: { isAllowed: true } })
    ok((await outcome(() => quotation.getQuotations())).ok, "VIEWER: READ 허용이면 호출 성공")
    loginAs(h.users.OWNER)
    ok((await outcome(() => quotation.getQuotations())).ok, "OWNER: 항상 허용")

    const { readFileSync } = require("node:fs") as typeof import("node:fs")
    const { join } = require("node:path") as typeof import("node:path")
    // ── 설비 연동 조회(S-01 계열): 게이트웨이 apiKey(설비 수집 인증 키) 유출 방지, 개발자 전용 화면의 액션도 개발자 전용 ──
    const integration = require("../src/lib/actions/equipment-integration.actions") as typeof import("../src/lib/actions/equipment-integration.actions")
    const gateway = await prisma.edgeGateway.findFirstOrThrow({ where: { tenantId: h.tenantId } })
    for (const key of ALL_ROLE_KEYS) {
      loginAs(h.users[key])
      const res = await outcome(() => integration.getGateways(h.tenantId))
      if (key === "DEVELOPER") {
        ok(res.ok && res.value.length === 1, "DEVELOPER: getGateways 허용")
        ok(res.ok && !("apiKey" in (res.value[0] as object)) && !JSON.stringify(res.value).includes(gateway.apiKey!) && !("apiKeyHash" in (res.value[0] as object)), "DEVELOPER: 응답에 apiKey·apiKeyHash 가 없다(RSC payload 로도 나가지 않음)")
      } else {
        ok(isDenied(res), `${key}: getGateways 거부(게이트웨이 apiKey 보호)`)
      }
      for (const fn of ["getConnections", "getTags", "getNcwatchMappings"] as const) {
        const r = await outcome(async () => { await integration[fn](h.tenantId) })
        ok(key === "DEVELOPER" ? r.ok : isDenied(r), `${key}: ${fn} ${key === "DEVELOPER" ? "허용" : "거부(개발자 전용 화면과 동일)"}`)
      }
    }
    loginAs(null)
    ok(isDenied(await outcome(() => integration.getGateways(h.tenantId))), "비로그인: getGateways 거부")
    ok((await prisma.edgeGateway.findFirstOrThrow({ where: { id: gateway.id } })).apiKey === gateway.apiKey, "apiKey 자체는 변경되지 않음(수집 인증 유지)")
    const ncwatchAuth = readFileSync(join(process.cwd(), "src/lib/ncwatch/auth.ts"), "utf8")
    ok(/X-Agent-Key/.test(ncwatchAuth) && /apiKeyHash:\s*hash/.test(ncwatchAuth) && /apiKey:\s*key,\s*apiKeyHash:\s*null/.test(ncwatchAuth), "NCWatch 기계 인증: 같은 X-Agent-Key 헤더, 해시 조회 + 레거시 평문 호환(해시 없는 게이트웨이만)")

    // ── S-04 추가 선별 15개: 소스에 가드가 있고, 화면 규칙과 같은 의미로 동작한다 ──
    const targets: Array<[string, string, string, unknown[]]> = [
      ["sales-order", "getSalesOrders", "SALES_ORDER", []],
      ["sales-order", "getSalesOrderStatusRows", "SALES_ORDER", []],
      ["shipment", "getShipments", "SHIPMENT", []],
      ["shipment", "getDeliveryStatusRows", "SHIPMENT", []],
      ["purchase-order", "getPurchaseOrders", "PURCHASE_ORDER", [h.tenantId]],
      ["purchase-order", "getPendingPurchaseOrdersForReceipt", "PURCHASE_ORDER", [h.tenantId, h.siteId]],
      ["inventory", "getGroupedMaterialInventoryBalances", "INVENTORY", []],
      ["inventory", "getGroupedInventoryBalances", "INVENTORY", []],
      ["project-order", "getProjectOrders", "PROJECT_ORDER", []],
      ["project-issue", "getProjectIssueList", "PROJECT_ISSUE", []],
      ["project-stage", "getProjectProgressList", "PROJECT_STAGE", []],
      ["outsourcing", "getOutsourcingData", "PURCHASE_ORDER", []],
      ["inspection-stages", "getInspectionsByStage", "QUALITY_INSPECTION", []],
      ["production-progress", "getProductionProgressData", "WORK_RESULT", [{}]],
    ]
    for (const [file, fn, resource] of targets) {
      const src = readFileSync(join(process.cwd(), `src/lib/actions/${file}.actions.ts`), "utf8")
      const at = src.indexOf(`export async function ${fn}(`)
      const bodyStart = src.indexOf("{", src.indexOf(")", at))
      ok(at >= 0 && src.slice(bodyStart, bodyStart + 200).includes(`requireResourceReadAccess("${resource}")`), `${fn}: ${resource} 읽기 가드가 함수 첫머리에 있다`)
    }
    for (const [file, fn, resource, args] of targets) {
      const mod = require(`../src/lib/actions/${file}.actions`) as Record<string, (...a: unknown[]) => Promise<unknown>>
      await prisma.rolePermission.deleteMany({ where: { tenantId: h.tenantId, role: "VIEWER", resource, action: "READ" } })
      loginAs(h.users.VIEWER)
      const open = await outcome(() => mod[fn](...args))
      ok(!isDenied(open), `${fn}: READ 행 미설정이면 현행처럼 허용(권한 때문에 막히지 않음)`)
      await prisma.rolePermission.create({ data: { tenantId: h.tenantId, role: "VIEWER", resource, action: "READ", isAllowed: false } })
      ok(isDenied(await outcome(() => mod[fn](...args))), `${fn}: READ 가 명시적으로 거부되면 직접 호출도 거부`)
      loginAs(null)
      ok(isDenied(await outcome(() => mod[fn](...args))), `${fn}: 비로그인 거부`)
      await prisma.rolePermission.deleteMany({ where: { tenantId: h.tenantId, role: "VIEWER", resource, action: "READ" } })
    }

    console.log(`\nphase1 authorization: ${passed} PASS`)
  } finally {
    await cleanupHarness(h)
    await prisma.$disconnect()
  }
}

async function ensureTag(h: Harness): Promise<{ tagId: string }> {
  const workCenter = await prisma.workCenter.create({ data: { siteId: h.siteId, code: "WC1", name: "WC" } })
  const equipment = await prisma.equipment.create({ data: { tenantId: h.tenantId, siteId: h.siteId, workCenterId: workCenter.id, code: "EQ1", name: "Harness Equipment", equipmentType: "MACHINE" } })
  const gateway = await prisma.edgeGateway.create({ data: { tenantId: h.tenantId, siteId: h.siteId, name: "GW", apiKey: "phase1-legacy-gateway-key" } }) // 레거시 평문 키 호환 경로 확인용
  const connection = await prisma.equipmentConnection.create({ data: { equipmentId: equipment.id, gatewayId: gateway.id, protocol: "OPC_UA" } })
  const tag = await prisma.dataTag.create({ data: { connectionId: connection.id, tagCode: "T1", displayName: "T1", dataType: "FLOAT", category: "PROCESS", plcAddress: "DB1.0" } })
  return { tagId: tag.id }
}

main().catch((error) => { console.error(error); process.exit(1) })
