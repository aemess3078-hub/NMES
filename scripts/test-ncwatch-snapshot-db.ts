/**
 * A-28 최신 스냅샷 조회 / A-29 스냅샷 저장 정책 검증 (로컬 테스트 DB 전용, 합성 설비·합성 Agent 페이로드만 사용)
 *
 *   NMES_TEST_DB_CONFIRM=YES_LOCAL_TEST_DB DATABASE_URL=postgresql://…@127.0.0.1:<port>/<name>_test npm run test:ncwatch-snapshot-db
 */
import assert from "node:assert/strict"
import { Prisma } from "@prisma/client"
import { cleanupHarness, loginAs, prisma, seedHarness } from "./helpers/action-test-harness"

const latest = require("../src/lib/ncwatch/latest-values.server") as typeof import("../src/lib/ncwatch/latest-values.server")
const transform = require("../src/lib/ncwatch/transform") as typeof import("../src/lib/ncwatch/transform")
const monitor = require("../src/lib/actions/equipment-monitor.actions") as typeof import("../src/lib/actions/equipment-monitor.actions")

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

/** EXPLAIN (ANALYZE, BUFFERS) → 실행 시간(ms)과 공유 버퍼 접근 수(hit+read) */
async function explain(sql: Prisma.Sql) {
  const rows = await prisma.$queryRaw<Array<{ "QUERY PLAN": string }>>(Prisma.sql`EXPLAIN (ANALYZE, BUFFERS) ${sql}`)
  const text = rows.map((r) => r["QUERY PLAN"]).join("\n")
  const time = Number((text.match(/Execution Time: ([0-9.]+) ms/) ?? [])[1] ?? NaN)
  const buffers = (text.match(/Buffers: shared ([^\n]*)/) ?? [])[1] ?? ""
  const sum = Array.from(buffers.matchAll(/(hit|read)=([0-9]+)/g)).reduce((s, m) => s + Number(m[2]), 0)
  return { time, sum }
}

async function main() {
  const H = await seedHarness("sn")
  const tenantId = H.tenantId
  const wc = await prisma.workCenter.create({ data: { siteId: H.siteId, code: "WC", name: "WC" } })
  const mkEq = (code: string) => prisma.equipment.create({ data: { tenantId, siteId: H.siteId, workCenterId: wc.id, code, name: code, equipmentType: "MACHINE" } })
  const gateway = await prisma.edgeGateway.create({ data: { tenantId, siteId: H.siteId, name: "GW", apiKeyHash: `h-snap-${Date.now()}-${Math.random().toString(36).slice(2)}` } })

  // ── A-28 ──────────────────────────────────────────────────────────────────
  await t("A-28 최신 스냅샷: LATERAL 결과가 이전(DISTINCT ON) 결과와 모든 태그에서 일치, 읽는 행·시간 감소", async () => {
    const eq = await mkEq("EQ-BULK")
    const conn = await prisma.equipmentConnection.create({ data: { equipmentId: eq.id, gatewayId: gateway.id, protocol: "NCWATCH_AGENT" } })
    await prisma.dataTag.createMany({ data: Array.from({ length: 200 }, (_, i) => ({ connectionId: conn.id, tagCode: `T${i}`, displayName: `T${i}`, dataType: "FLOAT" as const, category: "PROCESS" as const, plcAddress: `DB1.${i}`, source: "NCWATCH" })) })
    const tags = await prisma.dataTag.findMany({ where: { connectionId: conn.id }, select: { id: true } })
    const ids = tags.map((x) => x.id)
    await prisma.$executeRaw`INSERT INTO "TagSnapshot"(id,"tagId",value,quality,"timestamp")
      SELECT md5(random()::text || t.id || g), t.id, (g % 7)::text, 'GOOD', now() - (g || ' seconds')::interval FROM "DataTag" t, generate_series(1,300) g WHERE t."connectionId" = ${conn.id}`
    await prisma.$executeRawUnsafe('ANALYZE "TagSnapshot"')
    const legacyRows = await prisma.$queryRaw<Array<{ tagId: string; value: string | null; timestamp: Date }>>(Prisma.sql`SELECT DISTINCT ON ("tagId") "tagId", "value", "timestamp" FROM "TagSnapshot" WHERE "tagId" IN (${Prisma.join(ids)}) ORDER BY "tagId", "timestamp" DESC`)
    const fresh = await latest.getLatestSnapshots(ids)
    assert.equal(fresh.size, legacyRows.length)
    for (const r of legacyRows) {
      const f = fresh.get(r.tagId)!
      assert.equal(f.value, r.value)
      assert.equal(f.timestamp.getTime(), r.timestamp.getTime())
    }
    const before = await explain(Prisma.sql`SELECT DISTINCT ON ("tagId") "tagId", "value", "timestamp" FROM "TagSnapshot" WHERE "tagId" IN (${Prisma.join(ids)}) ORDER BY "tagId", "timestamp" DESC`)
    const after = await explain(Prisma.sql`SELECT ids.id, s."value", s."timestamp" FROM unnest(${ids}::text[]) AS ids(id) CROSS JOIN LATERAL (SELECT "value","timestamp" FROM "TagSnapshot" WHERE "tagId" = ids.id ORDER BY "timestamp" DESC LIMIT 1) s`)
    console.log(`   · 200태그×300스냅샷(60,000행): 이전 ${before.time}ms/버퍼 ${before.sum} → 변경 ${after.time}ms/버퍼 ${after.sum}`)
    assert.ok(after.sum < before.sum, `버퍼 접근이 줄지 않음: ${before.sum} → ${after.sum}`)
  })

  await t("A-28 최신 설비 이벤트도 같은 방식 — 결과 일치", async () => {
    const eqs = await Promise.all([1, 2, 3].map((i) => mkEq(`EQ-EV${i}`)))
    for (const eq of eqs) {
      await prisma.equipmentEvent.createMany({ data: [{ equipmentId: eq.id, eventType: "RUN", startedAt: new Date("2026-12-01T00:00:00Z"), endedAt: new Date("2026-12-01T01:00:00Z") }, { equipmentId: eq.id, eventType: "STOP", startedAt: new Date("2026-12-01T01:00:00Z") }] })
    }
    const ids = eqs.map((e) => e.id)
    const legacy = await prisma.$queryRaw<Array<{ equipmentId: string; eventType: string; startedAt: Date }>>(Prisma.sql`SELECT DISTINCT ON ("equipmentId") "equipmentId", "eventType"::text AS "eventType", "startedAt" FROM "EquipmentEvent" WHERE "equipmentId" IN (${Prisma.join(ids)}) ORDER BY "equipmentId", "startedAt" DESC`)
    const fresh = await latest.getLatestEvents(ids)
    assert.equal(fresh.size, 3)
    for (const r of legacy) assert.deepEqual([fresh.get(r.equipmentId)!.eventType, fresh.get(r.equipmentId)!.startedAt.getTime()], [r.eventType, r.startedAt.getTime()])
  })

  await t("A-28 모니터링 화면 데이터: 태그 최신값·최종 수신 시각·최신 이벤트가 그대로 표시된다(전체/경량 경로)", async () => {
    loginAs(H.users.ADMIN)
    const eq = await mkEq("EQ-MON")
    await prisma.ncwatchEquipmentMapping.create({ data: { tenantId, siteId: H.siteId, machineName: "MON-1", equipmentId: eq.id, isActive: true } }) // 모니터링 대상 조건(활성 NCWatch 매핑)
    const conn = await prisma.equipmentConnection.create({ data: { equipmentId: eq.id, gatewayId: gateway.id, protocol: "NCWATCH_AGENT" } })
    const tag = await prisma.dataTag.create({ data: { connectionId: conn.id, tagCode: "STATUS", displayName: "상태", dataType: "STRING", category: "PROCESS", plcAddress: "x", source: "NCWATCH" } })
    await prisma.tagSnapshot.create({ data: { tagId: tag.id, value: "대기", timestamp: new Date("2026-12-01T00:00:00Z") } })
    await prisma.tagSnapshot.create({ data: { tagId: tag.id, value: "가동", timestamp: new Date("2026-12-01T00:05:00Z") } })
    await prisma.tagCurrentValue.create({ data: { tagId: tag.id, value: "가동", timestamp: new Date("2026-12-01T00:09:30Z") } })
    await prisma.equipmentEvent.create({ data: { equipmentId: eq.id, eventType: "RUN", startedAt: new Date("2026-12-01T00:05:00Z") } })
    for (const fn of [(require("../src/lib/actions/equipment-monitor.internal") as typeof import("../src/lib/actions/equipment-monitor.internal")).getEquipmentMonitorData, monitor.getEquipmentMonitorLive]) {
      const rows = await fn()
      const row = rows.find((r) => r.code === "EQ-MON")
      assert.ok(row, "설비 행")
      assert.equal(row!.recentTags[0].latestValue, "가동")
      assert.equal(row!.recentTags[0].timestamp?.toISOString(), "2026-12-01T00:09:30.000Z", "최종 수신 시각은 현재값(매 수신 갱신)")
      assert.equal(row!.latestEvent?.eventType, "RUN")
    }
  })

  // ── A-29 ──────────────────────────────────────────────────────────────────
  const payload = (over: Record<string, unknown>, ts: string) => ({ machineName: "M1", statusCode: 3, spindleSpeed: 1000, alarmCode: null as string | null, ncwatchTs: ts, ...over }) as never
  async function mkAgentTags(code: string, tagCodes: string[]) {
    const eq = await mkEq(code)
    const conn = await prisma.equipmentConnection.create({ data: { equipmentId: eq.id, gatewayId: gateway.id, protocol: "NCWATCH_AGENT" } })
    for (const c of tagCodes) await prisma.dataTag.create({ data: { connectionId: conn.id, tagCode: c, displayName: c, dataType: "STRING", category: "PROCESS", plcAddress: c, source: "NCWATCH" } })
    return eq
  }
  const snaps = async (equipmentId: string, tagCode: string) => {
    const tag = await prisma.dataTag.findFirstOrThrow({ where: { tagCode, connection: { equipmentId } } })
    return prisma.tagSnapshot.findMany({ where: { tagId: tag.id }, orderBy: { timestamp: "asc" }, select: { value: true, timestamp: true } })
  }
  const current = async (equipmentId: string, tagCode: string) => {
    const tag = await prisma.dataTag.findFirstOrThrow({ where: { tagCode, connection: { equipmentId } }, include: { currentValue: true } })
    return tag.currentValue
  }

  await t("A-29 기본 저장 간격은 15분(900초)", async () => {
    assert.equal(transform.SNAPSHOT_INTERVAL_MS, 900000)
  })

  await t("A-29 값 변경 즉시 저장 / 같은 값은 15분마다 / 매 수신마다 현재값·최종 수신 시각 갱신", async () => {
    const eq = await mkAgentTags("EQ-A29", ["STATUS", "SPINDLE_SPEED"])
    const feed = async (ts: string, speed: number) => transform.syncTagValues(eq.id, payload({ spindleSpeed: speed }, ts))
    await feed("2026-12-01 09:00:00", 1000) // 최초 → 저장
    await feed("2026-12-01 09:00:10", 1000) // 같은 값 10초 → 저장 안 함
    await feed("2026-12-01 09:05:00", 1000) // 같은 값 5분 → 저장 안 함
    await feed("2026-12-01 09:14:59", 1000) // 14분 59초 → 저장 안 함
    let s = await snaps(eq.id, "SPINDLE_SPEED")
    assert.equal(s.length, 1)
    assert.equal((await current(eq.id, "SPINDLE_SPEED"))!.timestamp.toISOString(), "2026-12-01T00:14:59.000Z", "마지막 통신 시각은 매 수신 갱신(KST 09:14:59)")
    await feed("2026-12-01 09:15:00", 1000) // 15분 경과 → 저장
    s = await snaps(eq.id, "SPINDLE_SPEED")
    assert.equal(s.length, 2)
    await feed("2026-12-01 09:15:20", 1500) // 값 변경 → 즉시 저장
    await feed("2026-12-01 09:15:30", 1500)
    s = await snaps(eq.id, "SPINDLE_SPEED")
    assert.deepEqual(s.map((x) => x.value), ["1000", "1000", "1500"])
  })

  await t("A-29 알람 발생·해제는 값 변경이라 즉시 저장되고 유지 중에는 15분마다만 저장", async () => {
    const eq = await mkAgentTags("EQ-ALM", ["STATUS", "ALARM_CODE", "ALARM_MESSAGE"])
    const feed = (ts: string, code: string | null, msg: string | null) => transform.syncTagValues(eq.id, payload({ statusCode: code ? 5 : 3, statusLabel: code ? "ALARM" : "START", alarmCode: code, alarmMessage: msg }, ts))
    await feed("2026-12-01 10:00:00", "", "") // 정상(빈 알람)
    await feed("2026-12-01 10:00:10", "1001", "SERVO ALARM") // 발생 → 저장
    await feed("2026-12-01 10:01:00", "1001", "SERVO ALARM") // 유지 → 저장 안 함
    await feed("2026-12-01 10:02:00", "1001", "SERVO ALARM")
    await feed("2026-12-01 10:03:00", "", "") // 해제 → 저장
    const codes = (await snaps(eq.id, "ALARM_CODE")).map((x) => x.value)
    assert.deepEqual(codes, ["", "1001", ""])
    const status = (await snaps(eq.id, "STATUS")).map((x) => x.value)
    assert.deepEqual(status, ["가동", "알람", "가동"])
  })

  await t("A-29 기존 스냅샷 데이터는 삭제·변경하지 않는다(저장 정책만 바뀜)", async () => {
    const before = await prisma.tagSnapshot.count()
    const eq = await mkAgentTags("EQ-KEEP", ["STATUS"])
    await transform.syncTagValues(eq.id, payload({}, "2026-12-01 11:00:00"))
    assert.ok((await prisma.tagSnapshot.count()) >= before)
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
