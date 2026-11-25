/**
 * S-15 개발자 정보 서버 응답 비노출 + A-25 마스터 엑셀 오류 메시지 정리 검증 (로컬 테스트 DB 전용)
 *
 *   NMES_TEST_DB_CONFIRM=YES_LOCAL_TEST_DB DATABASE_URL=postgresql://…@127.0.0.1:<port>/<name>_test npm run test:phase4b-security-db
 */
import assert from "node:assert/strict"
import { cleanupHarness, loginAs, prisma, seedHarness } from "./helpers/action-test-harness"

const um = require("../src/lib/actions/user-management.actions") as typeof import("../src/lib/actions/user-management.actions")
const { friendlyImportError } = require("../src/lib/excel/import-error") as typeof import("../src/lib/excel/import-error")
const itemExcel = require("../src/lib/actions/item-excel.actions") as typeof import("../src/lib/actions/item-excel.actions")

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

async function main() {
  const H = await seedHarness("p4")
  const tenantId = H.tenantId
  const dev = H.users.DEVELOPER
  const owner = H.users.OWNER
  const DEV_IP = "203.0.113.77"
  await prisma.loginHistory.createMany({
    data: [
      { tenantId, profileId: dev.profileId, loginId: "test", eventType: "LOGIN_SUCCESS", ipAddress: DEV_IP, userAgent: "dev-agent" },
      { tenantId, profileId: owner.profileId, loginId: owner.loginId, eventType: "LOGIN_SUCCESS", ipAddress: "198.51.100.5", userAgent: "owner-agent" },
    ],
  })
  await prisma.auditLog.create({ data: { tenantId, actorId: dev.profileId, actorLabel: "test", entityType: "Item", entityId: "x1", action: "UPDATE", ipAddress: DEV_IP, userAgent: "dev-agent", menuName: "품목정보", afterData: { name: "A" } } })
  await prisma.auditLog.create({ data: { tenantId, actorId: owner.profileId, actorLabel: owner.name, entityType: "Item", entityId: "x2", action: "UPDATE", ipAddress: "198.51.100.5", userAgent: "owner-agent", menuName: "품목정보", afterData: { name: "B" } } })

  await t("S-15 로그인 이력: OWNER 응답에는 개발자 계정 행·IP·기기가 없고, 개발자 본인에게는 보인다(목록·엑셀)", async () => {
    loginAs(owner)
    const asOwner = await um.getLoginHistory({})
    assert.ok(asOwner.rows.length >= 1)
    assert.ok(asOwner.rows.every((r) => r.loginId !== "test" && r.ipAddress !== DEV_IP), JSON.stringify(asOwner.rows.map((r) => [r.loginId, r.ipAddress])))
    assert.equal(asOwner.total, asOwner.rows.length + 0)
    const search = await um.getLoginHistory({ search: "test" })
    assert.ok(search.rows.every((r) => r.loginId !== "test"))
    const exp = await um.getLoginHistoryExport({})
    assert.ok(exp.every((r) => r.loginId !== "test" && r.ipAddress !== DEV_IP))
    loginAs(dev)
    const asDev = await um.getLoginHistory({})
    assert.ok(asDev.rows.some((r) => r.loginId === "test" && r.ipAddress === DEV_IP))
  })

  await t("S-15 감사로그: OWNER 응답에서 개발자 행위자의 이름·IP·기기는 지워지고 변경 내용은 유지, 개발자 본인에게는 그대로", async () => {
    loginAs(owner)
    const asOwner = await um.getAuditLogs({})
    const devRow = asOwner.rows.find((r) => r.entityId === "x1")
    assert.ok(devRow)
    assert.equal(devRow!.ipAddress, null)
    assert.equal(devRow!.actorName, "시스템 관리")
    assert.notEqual(devRow!.actorLabel, "test")
    assert.deepEqual(devRow!.afterData, { name: "A" })
    const ownRow = asOwner.rows.find((r) => r.entityId === "x2")
    assert.equal(ownRow!.ipAddress, "198.51.100.5")
    assert.ok(!JSON.stringify(asOwner).includes(DEV_IP))
    const exp = await um.getAuditLogsExport({})
    assert.ok(!JSON.stringify(exp).includes(DEV_IP))
    loginAs(dev)
    const asDev = await um.getAuditLogs({})
    assert.equal(asDev.rows.find((r) => r.entityId === "x1")!.ipAddress, DEV_IP)
  })

  await t("S-15 사용자 목록: 개발자 계정은 응답에 없음", async () => {
    loginAs(owner)
    const users = await um.getTenantUsers()
    assert.ok(users.every((u) => u.loginId !== "test"))
  })

  await t("A-25 마스터 엑셀 오류 메시지: 내부(Prisma·SQL) 문구 비노출, 동시 등록 중복은 안내 문구", async () => {
    assert.match(friendlyImportError({ code: "P2002", message: "Unique constraint failed on the fields: (`tenantId`,`code`)" }, "x"), /다시 올려 검증/)
    const leaked = friendlyImportError(new Error("Invalid `prisma.item.create()` invocation: connection to 127.0.0.1 failed"), "품목 등록 중 오류가 발생했습니다.")
    assert.equal(leaked, "품목 등록 중 오류가 발생했습니다.")
    assert.equal(friendlyImportError(new Error("이미 등록된 코드입니다"), "x"), "이미 등록된 코드입니다")
    // 실제 등록 경로: 존재하지 않는 분류로 등록 → 사용자용 문구
    loginAs(owner)
    const r = await itemExcel.importValidatedItems([{ rowNum: 2, code: "ZZ-1", name: "n", categoryId: "no-such-category", itemGroupId: null, uom: "EA", spec: null, isLotTracked: false, status: "ACTIVE" } as never])
    assert.equal(r.success, false)
    assert.ok(!r.success && !/prisma|invocation|Unique constraint/i.test(r.error))
    assert.equal(await prisma.item.count({ where: { tenantId, code: "ZZ-1" } }), 0)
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
