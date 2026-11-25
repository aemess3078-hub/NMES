/**
 * S-10 / A-24 NCWatch 인증 검증 (로컬 테스트 DB 전용, 합성 게이트웨이·합성 요청만 사용)
 *
 *   NMES_TEST_DB_CONFIRM=YES_LOCAL_TEST_DB DATABASE_URL=postgresql://…@127.0.0.1:<port>/<name>_test npm run test:ncwatch-auth-db
 */
import assert from "node:assert/strict"
import { NextRequest } from "next/server"
import { cleanupHarness, loginAs, prisma, seedHarness } from "./helpers/action-test-harness"

const auth = require("../src/lib/ncwatch/auth") as typeof import("../src/lib/ncwatch/auth")
const heartbeat = require("../src/app/api/lms/ncwatch/heartbeat/route") as typeof import("../src/app/api/lms/ncwatch/heartbeat/route")
const status = require("../src/app/api/lms/ncwatch/status/route") as typeof import("../src/app/api/lms/ncwatch/status/route")
const integration = require("../src/lib/actions/equipment-integration.actions") as typeof import("../src/lib/actions/equipment-integration.actions")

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
const req = (key?: string, body: unknown = {}) =>
  new NextRequest("http://localhost/api/lms/ncwatch/heartbeat", { method: "POST", headers: { "content-type": "application/json", ...(key ? { "X-Agent-Key": key } : {}) }, body: JSON.stringify(body) })

async function main() {
  const H = await seedHarness("nc")
  const tenantId = H.tenantId
  const mkLegacy = (name: string, key: string) => prisma.edgeGateway.create({ data: { tenantId, siteId: H.siteId, name, apiKey: key } })

  await t("N1 신규 게이트웨이: 발급 응답에만 원문, DB 에는 해시만, 그 키로 인증", async () => {
    loginAs(H.users.DEVELOPER)
    const createdResult = await integration.createGateway({ siteId: H.siteId, name: "신규" } as never)
    assert.ok(!("error" in createdResult), "일반 모드에서는 신규 게이트웨이가 등록된다")
    const created = createdResult as { id: string; apiKey: string }
    assert.match(created.apiKey, /^ncw_/)
    const row = await prisma.edgeGateway.findUniqueOrThrow({ where: { id: created.id } })
    assert.equal(row.apiKey, null)
    assert.equal(row.apiKeyHash, auth.hashAgentKey(created.apiKey))
    assert.ok(!JSON.stringify(row).includes(created.apiKey))
    const r = await auth.authenticateAgent(req(created.apiKey))
    assert.ok(r.ok && r.context.gatewayId === created.id)
    // 조회 API 는 평문·해시를 싣지 않는다
    const list = await integration.getGateways(tenantId)
    assert.ok(!JSON.stringify(list).includes(created.apiKey) && !JSON.stringify(list).includes(row.apiKeyHash!))
    assert.ok(list.every((g) => !("apiKey" in g) && !("apiKeyHash" in g)))
  })

  await t("N2 레거시 평문 키: 인증 성공 → 해시로 전환되고 평문은 제거, 이후에도 같은 키로 계속 인증", async () => {
    const gw = await mkLegacy("레거시", "legacy-key-0001-xxxxxxxx")
    const first = await auth.authenticateAgent(req("legacy-key-0001-xxxxxxxx"))
    assert.ok(first.ok && first.context.gatewayId === gw.id)
    const row = await prisma.edgeGateway.findUniqueOrThrow({ where: { id: gw.id } })
    assert.equal(row.apiKey, null)
    assert.equal(row.apiKeyHash, auth.hashAgentKey("legacy-key-0001-xxxxxxxx"))
    const second = await auth.authenticateAgent(req("legacy-key-0001-xxxxxxxx"))
    assert.ok(second.ok && second.context.gatewayId === gw.id)
  })

  await t("N3 동시 인증 20건(레거시 키): 모두 성공, 같은 게이트웨이, 전환은 한 번(연결이 끊기지 않음)", async () => {
    const gw = await mkLegacy("동시", "legacy-key-0002-yyyyyyyy")
    const results = await Promise.all(Array.from({ length: 20 }, () => auth.authenticateAgent(req("legacy-key-0002-yyyyyyyy"))))
    assert.ok(results.every((r) => r.ok && r.context.gatewayId === gw.id), JSON.stringify(results.filter((r) => !r.ok)))
    const row = await prisma.edgeGateway.findUniqueOrThrow({ where: { id: gw.id } })
    assert.equal(row.apiKey, null)
    assert.equal(row.apiKeyHash, auth.hashAgentKey("legacy-key-0002-yyyyyyyy"))
  })

  await t("N4 잘못된 키·누락·빈 키는 401", async () => {
    for (const key of [undefined, "", "wrong-key", "legacy-key-0001-xxxxxxxx-x"]) {
      const r = await auth.authenticateAgent(req(key))
      assert.deepEqual(r, { ok: false, status: 401 }, String(key))
    }
    const res = await heartbeat.POST(req("wrong-key"))
    assert.equal(res.status, 401)
    assert.deepEqual(await res.json(), { error: "Unauthorized" })
  })

  await t("N5 해시가 있는 게이트웨이는 레거시 평문 경로로 통과할 수 없다(해시 불일치 시 우회 금지)", async () => {
    // 비정상 상태(해시와 평문이 함께 있음)를 만들어도 평문으로는 인증되지 않는다
    await prisma.edgeGateway.create({ data: { tenantId, siteId: H.siteId, name: "불일치", apiKey: "stale-plain-0003-zzzzzzzz", apiKeyHash: auth.hashAgentKey("the-real-key-0003") } })
    assert.deepEqual(await auth.authenticateAgent(req("stale-plain-0003-zzzzzzzz")), { ok: false, status: 401 })
    const real = await auth.authenticateAgent(req("the-real-key-0003"))
    assert.ok(real.ok)
  })

  await t("A-24 DB 장애는 401 이 아니라 503 + Retry-After, 응답에 내부 오류·인증정보 없음", async () => {
    const original = prisma.edgeGateway.findUnique
    ;(prisma.edgeGateway as { findUnique: unknown }).findUnique = async () => { throw new Error("connection to server at 127.0.0.1 failed: password authentication for user x") }
    try {
      const r = await auth.authenticateAgent(req("the-real-key-0003"))
      assert.deepEqual(r, { ok: false, status: 503, retryAfterSeconds: auth.AGENT_RETRY_AFTER_SECONDS })
      for (const handler of [heartbeat.POST, status.POST]) {
        const res = await handler(req("the-real-key-0003", { machines: [{}] }))
        assert.equal(res.status, 503)
        assert.equal(res.headers.get("Retry-After"), String(auth.AGENT_RETRY_AFTER_SECONDS))
        const text = JSON.stringify(await res.json())
        assert.ok(!/password|connection|127\.0\.0\.1|the-real-key/.test(text), text)
      }
      // 틀린 키라도 DB 가 죽어 있으면 "인증 실패"가 아니라 "일시 장애"로 응답한다(키 판정 불가)
      assert.equal((await auth.authenticateAgent(req("wrong-key"))).ok, false)
    } finally {
      ;(prisma.edgeGateway as { findUnique: unknown }).findUnique = original
    }
  })

  await t("기존 Agent 동작 유지: 올바른 키로 heartbeat 200(생존 신호 갱신), 같은 X-Agent-Key 헤더", async () => {
    const gw = await mkLegacy("하트비트", "legacy-key-0004-hhhhhhhh")
    const res = await heartbeat.POST(req("legacy-key-0004-hhhhhhhh", { agentVersion: "2.1.0", machineCount: 3 }))
    assert.equal(res.status, 200)
    const body = await res.json()
    assert.equal(body.ok, true)
    const row = await prisma.edgeGateway.findUniqueOrThrow({ where: { id: gw.id } })
    assert.equal(row.status, "ONLINE")
    assert.ok(row.lastHeartbeat)
  })

  await t("인증키는 로그에 출력되지 않는다(성공·실패·장애 경로)", async () => {
    const logs: string[] = []
    const orig = { log: console.log, error: console.error, warn: console.warn, info: console.info }
    console.log = (...a) => logs.push(a.join(" ")); console.error = (...a) => logs.push(a.join(" ")); console.warn = (...a) => logs.push(a.join(" ")); console.info = (...a) => logs.push(a.join(" "))
    try {
      await auth.authenticateAgent(req("the-real-key-0003"))
      await auth.authenticateAgent(req("secret-wrong-key-9999"))
      const original = prisma.edgeGateway.findUnique
      ;(prisma.edgeGateway as { findUnique: unknown }).findUnique = async () => { throw new Error("boom") }
      await auth.authenticateAgent(req("secret-wrong-key-9999"))
      ;(prisma.edgeGateway as { findUnique: unknown }).findUnique = original
    } finally {
      Object.assign(console, orig)
    }
    assert.ok(!logs.join("\n").match(/the-real-key-0003|secret-wrong-key-9999/), logs.join("\n"))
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
