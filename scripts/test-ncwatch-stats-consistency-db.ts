/**
 * A-29 스냅샷 저장 간격 변경(60초 → 15분) 전후의 데이터·통계 정합성 (로컬 *_test DB 전용, 합성 Agent 페이로드만 사용).
 *
 * 같은 3시간 분량의 합성 수신 이력(상태 변화·알람·가공수량 증가 포함)을 이전 간격(60초)과 새 간격(15분)으로 각각 흘려 보낸 뒤
 *  - 현재값(값·최종 수신 시각)이 같고,
 *  - 변화 이력(값이 바뀐 시점의 열)이 같고(알람 이력 보존),
 *  - 변화 이력으로 복원한 상태별 누적 시간·가공수량 증가분이 같고,
 *  - 모니터링 화면 데이터(전체/경량)가 같고,
 *  - 저장되는 스냅샷 수만 줄어드는 것
 * 을 확인한다. 스냅샷을 읽는 코드는 "최신값 대체 조회"와 삭제뿐임도 소스로 고정한다.
 */
import assert from "node:assert/strict"
import { readdirSync, readFileSync, statSync } from "node:fs"
import { join } from "node:path"
import { cleanupHarness, loginAs, prisma, seedHarness } from "./helpers/action-test-harness"

const transform = require("../src/lib/ncwatch/transform") as typeof import("../src/lib/ncwatch/transform")
const monitor = require("../src/lib/actions/equipment-monitor.actions") as typeof import("../src/lib/actions/equipment-monitor.actions")

let pass = 0
async function t(name: string, fn: () => Promise<void>) {
  try { await fn(); pass++; console.log(`PASS ${name}`) } catch (e) { console.error(`FAIL ${name}:`, e instanceof Error ? e.message || e.stack : e); process.exitCode = 1 }
}

function walk(dir: string, out: string[] = []) {
  for (const name of readdirSync(dir)) {
    const p = join(dir, name)
    if (statSync(p).isDirectory()) walk(p, out)
    else if (/\.(ts|tsx)$/.test(name)) out.push(p)
  }
  return out
}

async function main() {
  const H = await seedHarness("sc")
  const tenantId = H.tenantId
  loginAs(H.users.ADMIN)
  const wc = await prisma.workCenter.create({ data: { siteId: H.siteId, code: "WC", name: "WC" } })
  const gateway = await prisma.edgeGateway.create({ data: { tenantId, siteId: H.siteId, name: "GW", apiKeyHash: `h-sc-${Date.now()}-${Math.random().toString(36).slice(2)}` } })
  const TAGS = ["STATUS", "SPINDLE_SPEED", "PART_COUNT", "ALARM_CODE", "ALARM_MESSAGE"]
  async function mkEquipment(code: string) {
    const eq = await prisma.equipment.create({ data: { tenantId, siteId: H.siteId, workCenterId: wc.id, code, name: code, equipmentType: "MACHINE" } })
    await prisma.ncwatchEquipmentMapping.create({ data: { tenantId, siteId: H.siteId, machineName: `M-${code}`, equipmentId: eq.id, isActive: true } })
    const conn = await prisma.equipmentConnection.create({ data: { equipmentId: eq.id, gatewayId: gateway.id, protocol: "NCWATCH_AGENT" } })
    for (const c of TAGS) await prisma.dataTag.create({ data: { connectionId: conn.id, tagCode: c, displayName: c, dataType: "STRING", category: "PROCESS", plcAddress: c, source: "NCWATCH" } })
    return eq
  }
  // 09:00:00 ~ 11:59:00 KST, 1분 간격 180회. 상태: 가동(0~49분) → 정지(50~64) → 가동(65~129) → 알람(130~134) → 가동(135~179)
  const status = (m: number) => (m < 50 ? [3, "START"] : m < 65 ? [1, "STOP"] : m < 130 ? [3, "START"] : m < 135 ? [5, "ALARM"] : [3, "START"]) as [number, string]
  const stamp = (m: number) => `2026-12-01 ${String(9 + Math.floor(m / 60)).padStart(2, "0")}:${String(m % 60).padStart(2, "0")}:00`
  async function feedAll(equipmentId: string, interval: number) {
    for (let m = 0; m < 180; m++) {
      const [code, label] = status(m)
      const alarm = code === 5
      await transform.syncTagValues(equipmentId, {
        machineName: "M1", statusCode: code, statusLabel: label, spindleSpeed: code === 3 ? 1000 + (m % 40 < 20 ? 0 : 200) : 0, partCount: Math.floor(m / 6),
        alarmCode: alarm ? "1001" : "", alarmMessage: alarm ? "SERVO ALARM" : "", ncwatchTs: stamp(m),
      } as never, interval)
    }
  }
  const history = async (equipmentId: string, tagCode: string) => {
    const tag = await prisma.dataTag.findFirstOrThrow({ where: { tagCode, connection: { equipmentId } } })
    return prisma.tagSnapshot.findMany({ where: { tagId: tag.id }, orderBy: { timestamp: "asc" }, select: { value: true, timestamp: true } })
  }
  const collapse = (rows: Array<{ value: string | null; timestamp: Date }>) => rows.filter((r, i) => i === 0 || r.value !== rows[i - 1].value)
  const current = async (equipmentId: string, tagCode: string) => (await prisma.dataTag.findFirstOrThrow({ where: { tagCode, connection: { equipmentId } }, include: { currentValue: true } })).currentValue
  /** 변화 이력으로 복원한 상태별 누적 분(마지막 수신 시각까지) */
  function durations(rows: Array<{ value: string | null; timestamp: Date }>, endMs: number) {
    const out: Record<string, number> = {}
    const c = collapse(rows)
    c.forEach((r, i) => {
      const end = i + 1 < c.length ? c[i + 1].timestamp.getTime() : endMs
      out[r.value ?? ""] = (out[r.value ?? ""] ?? 0) + Math.round((end - r.timestamp.getTime()) / 60000)
    })
    return out
  }

  const fine = await mkEquipment("EQ-60S")
  const coarse = await mkEquipment("EQ-15M")
  await feedAll(fine.id, 60_000)
  await feedAll(coarse.id, 900_000)
  const endMs = new Date("2026-12-01T02:59:00Z").getTime() // 11:59 KST

  await t("S1 현재값(값·최종 수신 시각)은 저장 간격과 무관하게 같다", async () => {
    for (const code of TAGS) {
      const a = await current(fine.id, code)
      const b = await current(coarse.id, code)
      assert.equal(a?.value, b?.value, code)
      assert.equal(a?.timestamp.toISOString(), b?.timestamp.toISOString(), `${code} 최종 수신 시각`)
    }
    assert.equal((await current(coarse.id, "PART_COUNT"))!.value, String(Math.floor(179 / 6)))
  })

  await t("S2 변화 이력(값이 바뀐 시점)은 같고 알람 발생·해제 이력도 보존된다", async () => {
    for (const code of TAGS) {
      const a = collapse(await history(fine.id, code)).map((r) => [r.value, r.timestamp.toISOString()])
      const b = collapse(await history(coarse.id, code)).map((r) => [r.value, r.timestamp.toISOString()])
      assert.deepEqual(b, a, `${code} 변화 이력`)
    }
    const alarm = collapse(await history(coarse.id, "ALARM_CODE")).map((r) => r.value)
    assert.deepEqual(alarm, ["", "1001", ""], "알람 발생·해제")
  })

  await t("S3 변화 이력으로 복원한 상태별 누적 시간과 가공수량 증가분이 같다(통계 기반 값 불변)", async () => {
    const a = durations(await history(fine.id, "STATUS"), endMs)
    const b = durations(await history(coarse.id, "STATUS"), endMs)
    assert.deepEqual(b, a)
    assert.deepEqual(b, { "가동": 50 + 65 + 44, "정지": 15, "알람": 5 })
    const partDelta = (rows: Array<{ value: string | null }>) => Number(rows[rows.length - 1].value) - Number(rows[0].value)
    assert.equal(partDelta(collapse(await history(coarse.id, "PART_COUNT"))), partDelta(collapse(await history(fine.id, "PART_COUNT"))))
  })

  await t("S4 모니터링 화면 데이터(전체/경량)는 두 설비가 같은 값을 보여 준다", async () => {
    for (const fn of [(require("../src/lib/actions/equipment-monitor.internal") as typeof import("../src/lib/actions/equipment-monitor.internal")).getEquipmentMonitorData, monitor.getEquipmentMonitorLive]) {
      const rows = await fn()
      const a = rows.find((r) => r.code === "EQ-60S")!
      const b = rows.find((r) => r.code === "EQ-15M")!
      const shape = (r: typeof a) => r.recentTags.map((x) => [x.tagCode ?? x.displayName, x.latestValue, x.timestamp?.toISOString() ?? null]).sort()
      assert.deepEqual(shape(b), shape(a))
    }
  })

  await t("S5 줄어드는 것은 저장되는 스냅샷 수뿐이다(변화는 모두 저장 + 같은 값은 15분마다 1건)", async () => {
    const fineCount = await prisma.tagSnapshot.count({ where: { tag: { connection: { equipmentId: fine.id } } } })
    const coarseCount = await prisma.tagSnapshot.count({ where: { tag: { connection: { equipmentId: coarse.id } } } })
    console.log(`   · 3시간·5개 태그: 60초 간격 ${fineCount}건 → 15분 간격 ${coarseCount}건 (${Math.round((1 - coarseCount / fineCount) * 100)}% 감소)`)
    assert.ok(coarseCount < fineCount / 4)
    // 15분 간격이어도 같은 값 구간에서 15분을 넘겨 비어 있는 구간이 없다(변화 없는 최장 간격 ≤ 15분)
    for (const code of TAGS) {
      const rows = await history(coarse.id, code)
      for (let i = 1; i < rows.length; i++) assert.ok(rows[i].timestamp.getTime() - rows[i - 1].timestamp.getTime() <= 15 * 60_000, `${code} 공백 ${i}`)
    }
  })

  await t("S6 TagSnapshot 을 읽는 코드는 '최신값 대체 조회'와 저장 판단·삭제뿐이다(통계·보고서가 의존하지 않음)", async () => {
    const readers = walk("src").filter((f) => /tagSnapshot|TagSnapshot/.test(readFileSync(f, "utf8"))).map((f) => f.replace(/\\/g, "/")).sort()
    assert.deepEqual(readers, ["src/lib/actions/equipment-integration.actions.ts", "src/lib/ncwatch/latest-values.server.ts", "src/lib/ncwatch/transform.ts"])
    const integration = readFileSync("src/lib/actions/equipment-integration.actions.ts", "utf8")
    assert.equal((integration.match(/tagSnapshot\./g) ?? []).length, 2)
    assert.ok(/tagSnapshot\.deleteMany/.test(integration))
  })

  await prisma.tagSnapshot.deleteMany({ where: { tag: { connection: { equipment: { tenantId } } } } })
  await prisma.tagCurrentValue.deleteMany({ where: { tag: { connection: { equipment: { tenantId } } } } })
  await prisma.dataTag.deleteMany({ where: { connection: { equipment: { tenantId } } } })
  await prisma.equipmentEvent.deleteMany({ where: { equipment: { tenantId } } })
  await prisma.ncwatchEquipmentMapping.deleteMany({ where: { tenantId } })
  await prisma.equipmentConnection.deleteMany({ where: { equipment: { tenantId } } })
  await prisma.equipment.deleteMany({ where: { tenantId } })
  await prisma.edgeGateway.deleteMany({ where: { tenantId } })
  await prisma.workCenter.deleteMany({ where: { siteId: H.siteId } })
  await cleanupHarness(H)
  await prisma.$disconnect()
  console.log(`\n${pass} passed`)
}
main().catch((e) => { console.error(e); process.exit(1) })
