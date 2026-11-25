/**
 * NCWatch 키 해시 전환 후 구버전 앱으로 롤백할 때의 인증 문제와 보호 모드, 그리고 Agent 503 재시도 규약 (로컬 *_test DB 전용, 합성 게이트웨이만).
 *
 * "구버전 앱"의 인증은 edgeGateway.findFirst({ where: { apiKey: 키 } }) 한 줄이므로 같은 조회로 재현한다.
 * 실제 운영 Agent 는 접속·변경하지 않는다. Agent(v2) 소스는 저장소에 없어, 참조용 Agent(DAEWON tools/ncwatch-agent mes-client.js)가
 * 쓰는 분류(401/403 = 인증키 문제, 그 외 HTTP 오류 = 재시도)를 합성 클라이언트로 재현해 서버 응답 규약과 맞는지 확인한다.
 */
import assert from "node:assert/strict"
import { NextRequest } from "next/server"
import { cleanupHarness, loginAs, prisma, seedHarness } from "./helpers/action-test-harness"

const auth = require("../src/lib/ncwatch/auth") as typeof import("../src/lib/ncwatch/auth")
const heartbeat = require("../src/app/api/lms/ncwatch/heartbeat/route") as typeof import("../src/app/api/lms/ncwatch/heartbeat/route")
const integration = require("../src/lib/actions/equipment-integration.actions") as typeof import("../src/lib/actions/equipment-integration.actions")

let pass = 0
async function t(name: string, fn: () => Promise<void>) {
  try { await fn(); pass++; console.log(`PASS ${name}`) } catch (e) { console.error(`FAIL ${name}:`, e instanceof Error ? e.message || e.stack : e); process.exitCode = 1 }
}
const req = (key?: string) => new NextRequest("http://localhost/api/lms/ncwatch/heartbeat", { method: "POST", headers: { "content-type": "application/json", ...(key ? { "X-Agent-Key": key } : {}) }, body: JSON.stringify({ agentVersion: "2.1.0", machineCount: 1 }) })

async function main() {
  const H = await seedHarness("rb")
  const tenantId = H.tenantId
  const oldAppAuth = (key: string) => prisma.edgeGateway.findFirst({ where: { apiKey: key }, select: { id: true } }) // 구버전 앱의 인증 조회
  const mkLegacy = (name: string, key: string) => prisma.edgeGateway.create({ data: { tenantId, siteId: H.siteId, name, apiKey: key } })
  delete process.env.NCWATCH_KEEP_LEGACY_KEY

  await t("K1 기본(현행) 모드: 해시 전환 후 평문이 사라져 구버전 앱으로 롤백하면 그 게이트웨이는 인증되지 않는다(롤백 위험의 재현)", async () => {
    const gw = await mkLegacy("기본모드", "rb-legacy-key-0001-xxxxxxxx")
    assert.ok((await auth.authenticateAgent(req("rb-legacy-key-0001-xxxxxxxx"))).ok)
    assert.equal((await prisma.edgeGateway.findUniqueOrThrow({ where: { id: gw.id } })).apiKey, null)
    assert.equal(await oldAppAuth("rb-legacy-key-0001-xxxxxxxx"), null, "구버전 조회로는 찾을 수 없음 → 롤백 시 401")
  })

  await t("K2 롤백 보호 모드(NCWATCH_KEEP_LEGACY_KEY=true): 해시로 전환하되 평문을 남겨 구버전 앱으로 롤백해도 같은 키로 인증된다", async () => {
    process.env.NCWATCH_KEEP_LEGACY_KEY = "true"
    try {
      assert.equal(auth.keepLegacyKeyEnabled(), true)
      const gw = await mkLegacy("보호모드", "rb-legacy-key-0002-xxxxxxxx")
      assert.ok((await auth.authenticateAgent(req("rb-legacy-key-0002-xxxxxxxx"))).ok)
      const row = await prisma.edgeGateway.findUniqueOrThrow({ where: { id: gw.id } })
      assert.equal(row.apiKeyHash, auth.hashAgentKey("rb-legacy-key-0002-xxxxxxxx"))
      assert.equal(row.apiKey, "rb-legacy-key-0002-xxxxxxxx", "롤백 대비 평문 유지")
      assert.equal((await oldAppAuth("rb-legacy-key-0002-xxxxxxxx"))?.id, gw.id, "구버전 조회로도 인증됨")
      const again = await auth.authenticateAgent(req("rb-legacy-key-0002-xxxxxxxx"))
      assert.ok(again.ok && again.context.gatewayId === gw.id)
      const res = await heartbeat.POST(req("rb-legacy-key-0002-xxxxxxxx"))
      assert.equal(res.status, 200)
    } finally { delete process.env.NCWATCH_KEEP_LEGACY_KEY }
  })

  await t("K3 보호 모드에서는 새 게이트웨이 등록이 거부된다(구버전 앱은 새 게이트웨이의 실제 키를 인증하지 못하므로 롤백 기간 중 등록 금지). 거부 시 행이 생기지 않는다", async () => {
    process.env.NCWATCH_KEEP_LEGACY_KEY = "1"
    try {
      loginAs(H.users.DEVELOPER)
      const before = await prisma.edgeGateway.count({ where: { tenantId } })
      const created = await integration.createGateway({ siteId: H.siteId, name: "보호모드 신규" } as never)
      assert.ok("error" in created && /롤백 보호 기간/.test(created.error), "등록 거부 안내")
      assert.equal(await prisma.edgeGateway.count({ where: { tenantId } }), before, "게이트웨이 행이 생기지 않는다")
    } finally { delete process.env.NCWATCH_KEEP_LEGACY_KEY }
    // 보호 모드가 아니면 평소처럼 등록된다(해시만 저장, 원문은 한 번만 반환)
    loginAs(H.users.DEVELOPER)
    const normal = await integration.createGateway({ siteId: H.siteId, name: "일반 신규" } as never)
    assert.ok(!("error" in normal))
    if (!("error" in normal)) {
      const row = await prisma.edgeGateway.findUniqueOrThrow({ where: { id: normal.id } })
      assert.equal(row.apiKeyHash, auth.hashAgentKey(normal.apiKey))
      assert.equal(row.apiKey, null)
      assert.equal(await oldAppAuth(normal.apiKey), null)
    }
  })

  await t("K4 마무리(롤백 기간 종료): 평문 제거 SQL 후에도 해시로 계속 인증되고 구버전 조회는 더 이상 되지 않는다", async () => {
    const n = await prisma.$executeRawUnsafe(`UPDATE "EdgeGateway" SET "apiKey" = NULL WHERE "tenantId" = $1 AND "apiKeyHash" IS NOT NULL`, tenantId)
    assert.ok(n >= 2)
    assert.ok((await auth.authenticateAgent(req("rb-legacy-key-0002-xxxxxxxx"))).ok)
    assert.equal(await oldAppAuth("rb-legacy-key-0002-xxxxxxxx"), null)
    assert.equal(await prisma.edgeGateway.count({ where: { tenantId, apiKeyHash: { not: null }, apiKey: { not: null } } }), 0)
  })

  await t("K5 환경변수 해석: 비어 있음·false·0 은 꺼짐, true/1/yes/on 은 켜짐", async () => {
    for (const v of [undefined, "", "false", "0", "no", "off", "random"]) assert.equal(auth.keepLegacyKeyEnabled({ NCWATCH_KEEP_LEGACY_KEY: v } as never), false, String(v))
    for (const v of ["true", "TRUE", "1", "yes", "on", " true "]) assert.equal(auth.keepLegacyKeyEnabled({ NCWATCH_KEEP_LEGACY_KEY: v } as never), true, v)
  })

  await t("K6 Agent 503 재시도 규약(합성 Agent: 401/403 은 키 문제로 중단, 503 은 Retry-After 만큼 기다려 재시도)", async () => {
    await mkLegacy("합성 Agent", "rb-legacy-key-0006-xxxxxxxx")
    type Outcome = { stopped: boolean; attempts: number; waited: number[]; finalStatus: number }
    const agent = async (key: string, maxAttempts: number): Promise<Outcome> => {
      const out: Outcome = { stopped: false, attempts: 0, waited: [], finalStatus: 0 }
      while (out.attempts < maxAttempts) {
        out.attempts++
        const res = await heartbeat.POST(req(key))
        out.finalStatus = res.status
        if (res.status === 200) return out
        if (res.status === 401 || res.status === 403) { out.stopped = true; return out } // 인증키 문제 → Agent 정지
        out.waited.push(Number(res.headers.get("Retry-After") ?? 0)) // 그 외(503 등) → 기다렸다가 재시도(시뮬레이션: 실제로 기다리지 않음)
      }
      return out
    }
    const original = prisma.edgeGateway.findUnique
    let failing = true
    ;(prisma.edgeGateway as { findUnique: unknown }).findUnique = (...args: unknown[]) => { if (failing) throw new Error("connection refused"); return (original as (...a: unknown[]) => unknown).apply(prisma.edgeGateway, args) }
    try {
      const during = await agent("rb-legacy-key-0006-xxxxxxxx", 2)
      assert.equal(during.stopped, false, "503 을 키 오류로 오인해 중단하면 안 된다")
      assert.deepEqual(during.waited, [auth.AGENT_RETRY_AFTER_SECONDS, auth.AGENT_RETRY_AFTER_SECONDS])
      failing = false
      const after = await agent("rb-legacy-key-0006-xxxxxxxx", 3)
      assert.equal(after.finalStatus, 200)
      const wrong = await agent("rb-wrong-key", 3)
      assert.equal(wrong.stopped, true)
      assert.equal(wrong.attempts, 1)
    } finally { ;(prisma.edgeGateway as { findUnique: unknown }).findUnique = original }
  })

  await prisma.edgeGateway.deleteMany({ where: { tenantId } })
  await cleanupHarness(H)
  await prisma.$disconnect()
  console.log(`\n${pass} passed`)
}
main().catch((e) => { console.error(e); process.exit(1) })
