/**
 * A-09 BOM 저장·삭제 무결성 테스트 (실제 로컬 PostgreSQL *_test)
 *  - 중복 자재, 자기 참조, 수량 0/음수/소수 7자리, 비활성 자재, 타 테넌트 품목 거부
 *  - 같은 품목·버전 중복 거부(친절한 메시지), 사용 중인 BOM 삭제/품목·버전 변경 차단
 *  - 정상 저장·수정·삭제와 감사로그, 권한(VIEWER 거부)
 */
import assert from "node:assert/strict"
import { cleanupHarness, isDenied, loginAs, outcome, prisma, seedHarness } from "./helpers/action-test-harness"

let passed = 0
function ok(value: unknown, label: string) { assert.ok(value, label); passed += 1; console.log(`PASS ${label}`) }

const actions = require("../src/lib/actions/bom.actions") as typeof import("../src/lib/actions/bom.actions")

async function main() {
  const h = await seedHarness("bom")
  const tenantId = h.tenantId
  const mk = (code: string, itemType: "FINISHED" | "RAW_MATERIAL", status: "ACTIVE" | "INACTIVE" = "ACTIVE") =>
    prisma.item.create({ data: { tenantId, code: `${code}-${h.suffix}`.slice(0, 60), name: code, itemType, status } })
  try {
    const fg = await mk("FG", "FINISHED")
    const rm1 = await mk("RM1", "RAW_MATERIAL")
    const rm2 = await mk("RM2", "RAW_MATERIAL")
    const rmOff = await mk("RMOFF", "RAW_MATERIAL", "INACTIVE")
    const other = await prisma.tenant.create({ data: { code: `T2-${h.suffix}`.slice(0, 60), name: "other" } })
    const foreign = await prisma.item.create({ data: { tenantId: other.id, code: `FX-${h.suffix}`.slice(0, 60), name: "foreign", itemType: "RAW_MATERIAL" } })

    const line = (componentItemId: string, seq: number, qtyPer = 1) => ({ componentItemId, seq, qtyPer, scrapRate: 0 })
    const input = (items: ReturnType<typeof line>[], version = "v1.0") =>
      ({ itemId: fg.id, version, isDefault: false, status: "ACTIVE" as const, bomItems: items })

    loginAs(h.users.ADMIN)
    const bad = async (items: ReturnType<typeof line>[], label: string, fragment: string, version = "v-bad") => {
      const r = await actions.createBom(input(items, version))
      ok(!r.success && r.error.includes(fragment), `${label}: ${r.success ? "저장됨" : r.error}`)
    }
    await bad([], "빈 BOM", "1개 이상")
    await bad([line(rm1.id, 1), line(rm1.id, 2)], "중복 자재", "중복")
    await bad([line(fg.id, 1)], "자기 참조", "자기 자신")
    await bad([line(rm1.id, 1, 0)], "수량 0", "0보다")
    await bad([line(rm1.id, 1, -2)], "음수 수량", "0보다")
    await bad([line(rm1.id, 1, 0.1234567)], "소수 7자리", "소수점")
    await bad([line(rm1.id, 1), line(rm2.id, 1)], "순번 중복", "순번")
    await bad([line(rmOff.id, 1)], "비활성 자재", "사용 중지")
    await bad([line(foreign.id, 1)], "타 테넌트 자재", "존재하지 않거나")
    ok((await prisma.bOM.count({ where: { tenantId } })) === 0, "거부된 요청은 BOM 을 만들지 않음")

    const created = await actions.createBom(input([line(rm1.id, 1, 2.5), line(rm2.id, 2, 0.000001)]))
    ok(created.success, "정상 BOM 저장")
    const bomId = created.success ? created.data.id : ""
    const dup = await actions.createBom(input([line(rm1.id, 1)]))
    ok(!dup.success && dup.error.includes("같은 버전"), `같은 품목·버전 중복: ${!dup.success && dup.error}`)

    const upd = await actions.updateBom(bomId, input([line(rm1.id, 1, 3)]))
    ok(upd.success, "미사용 BOM 수정")
    ok((await prisma.bOMItem.count({ where: { bomId } })) === 1, "수정 시 자재 행이 교체됨")
    const updBad = await actions.updateBom(bomId, input([line(rm1.id, 1), line(rm1.id, 2)]))
    ok(!updBad.success && (await prisma.bOMItem.count({ where: { bomId } })) === 1, "잘못된 수정은 기존 자재 행을 지우지 않음")

    // 사용 중 BOM
    const routing = await prisma.routing.create({ data: { tenantId, code: `R-${h.suffix}`.slice(0, 60), name: "r", version: "1", status: "ACTIVE" } })
    await prisma.workOrder.create({
      data: { tenantId, siteId: h.siteId, itemId: fg.id, bomId, routingId: routing.id, orderNo: `WO-${h.suffix}`.slice(0, 60), plannedQty: 10 },
    })
    const renameInUse = await actions.updateBom(bomId, input([line(rm1.id, 1, 3)], "v2.0"))
    ok(!renameInUse.success && renameInUse.error.includes("사용 중"), "사용 중 BOM 의 버전 변경 차단")
    const sameVersionEdit = await actions.updateBom(bomId, input([line(rm1.id, 1, 4)]))
    ok(sameVersionEdit.success, "사용 중 BOM 의 자재 수정은 기존 정책대로 허용")
    const delInUse = await actions.deleteBom(bomId)
    ok(!delInUse.success && delInUse.error.includes("작업지시 1건"), `사용 중 BOM 삭제 차단: ${!delInUse.success && delInUse.error}`)
    ok((await prisma.bOM.count({ where: { id: bomId } })) === 1 && (await prisma.bOMItem.count({ where: { bomId } })) === 1, "차단 시 BOM·자재 행 유지")

    // 미사용 삭제
    const spare = await actions.createBom(input([line(rm2.id, 1)], "v9"))
    ok(spare.success, "삭제 대상 BOM 생성")
    const delOk = await actions.deleteBom(spare.success ? spare.data.id : "")
    ok(delOk.success, "미사용 BOM 삭제")
    const delMissing = await actions.deleteBom("nope")
    ok(!delMissing.success && delMissing.error.includes("찾을 수 없"), "없는 BOM 삭제는 업무 메시지")

    const audits = await prisma.auditLog.findMany({ where: { tenantId, entityType: "BOM" }, select: { action: true } })
    ok(["CREATE", "UPDATE", "DELETE"].every((a) => audits.some((x) => x.action === a)), "감사로그 CREATE/UPDATE/DELETE 기록")

    loginAs(h.users.VIEWER)
    const denied = await actions.createBom(input([line(rm1.id, 1)], "v-viewer"))
    const deniedOutcome = await outcome(async () => denied)
    ok(isDenied(deniedOutcome) || (!denied.success && /권한/.test(denied.error)), "VIEWER 저장 거부")

    // ── A-10 기본 BOM 단일성 ─────────────────────────────────────────────
    const fg2 = await mk("FG2", "FINISHED")
    const in2 = (items: ReturnType<typeof line>[], version: string, isDefault: boolean, status: "ACTIVE" | "INACTIVE" = "ACTIVE") =>
      ({ itemId: fg2.id, version, isDefault, status, bomItems: items })
    loginAs(h.users.ADMIN)
    const d1 = await actions.createBom(in2([line(rm1.id, 1)], "d1", true))
    const d2 = await actions.createBom(in2([line(rm1.id, 1)], "d2", true))
    ok(d1.success && d2.success, "기본 BOM 두 건 연속 저장")
    const defaults1 = await prisma.bOM.findMany({ where: { tenantId, itemId: fg2.id, isDefault: true } })
    ok(defaults1.length === 1 && defaults1[0].version === "d2", "새 기본 BOM 저장 시 이전 기본 지정이 해제됨")
    const inactiveDefault = await actions.createBom(in2([line(rm1.id, 1)], "d3", true, "INACTIVE"))
    ok(!inactiveDefault.success && inactiveDefault.error.includes("ACTIVE"), "사용 중지 상태의 기본 BOM 거부")
    await actions.updateBom(d1.success ? d1.data.id : "", in2([line(rm1.id, 1)], "d1", true))
    const defaults2 = await prisma.bOM.findMany({ where: { tenantId, itemId: fg2.id, isDefault: true } })
    ok(defaults2.length === 1 && defaults2[0].version === "d1", "수정으로 기본 지정 시에도 하나만 유지")
    const concurrentDefaults = await Promise.all(["c1", "c2", "c3", "c4"].map((v) => actions.createBom(in2([line(rm2.id, 1)], v, true))))
    ok(concurrentDefaults.every((r) => r.success), "동시 기본 BOM 저장 모두 성공")
    ok((await prisma.bOM.count({ where: { tenantId, itemId: fg2.id, isDefault: true } })) === 1, "동시 저장 후에도 기본 BOM 은 정확히 1개")

    // ── ECN 대상 BOM 확정 ───────────────────────────────────────────────
    const ecn = require("../src/lib/actions/ecn.actions") as typeof import("../src/lib/actions/ecn.actions")
    const fg3 = await mk("FG3", "FINISHED")
    const ecnFor = async (n: string) => prisma.engineeringChange.create({
      data: { tenantId, ecnNo: `E-${n}-${h.suffix}`.slice(0, 60), title: "t", reason: "r", changeType: "BOM", targetItemId: fg3.id, status: "APPROVED", requestedBy: h.users.ADMIN.profileId },
    })
    const mkBom = (version: string, isDefault: boolean) => prisma.bOM.create({
      data: { tenantId, itemId: fg3.id, version, isDefault, status: "ACTIVE", bomItems: { create: [{ componentItemId: rm1.id, seq: 1, qtyPer: 1, scrapRate: 0 }] } },
    })
    const b1 = await mkBom("1.0", true)
    await mkBom("1.1", true) // 기존 데이터: 기본 BOM 이 2개(자동 수정 금지)
    const e1 = await ecnFor("1")
    const r1 = await outcome(() => ecn.implementECN(e1.id))
    ok(!r1.ok && /기본 BOM이 여러 개/.test(r1.message), "기본 BOM 중복 데이터: ECN 적용 차단(자동 선택 안 함)")
    ok((await prisma.bOM.count({ where: { tenantId, itemId: fg3.id, status: "ACTIVE", isDefault: true } })) === 2, "차단 시 기존 BOM 데이터는 그대로")
    await prisma.bOM.update({ where: { id: b1.id }, data: { isDefault: false } })
    const r2 = await outcome(() => ecn.implementECN(e1.id))
    ok(r2.ok, "기본 BOM 이 하나로 정리되면 ECN 적용 성공")
    const after = await prisma.bOM.findMany({ where: { tenantId, itemId: fg3.id, isDefault: true } })
    ok(after.length === 1 && after[0].status === "ACTIVE" && after[0].version === "2.1", `ECN 후 기본 BOM 은 새 버전 1개 (${after.map((b) => b.version)})`)

    await prisma.engineeringChangeDetail.deleteMany({ where: { engineeringChange: { tenantId } } })
    await prisma.engineeringChange.deleteMany({ where: { tenantId } })
    await prisma.workOrder.deleteMany({ where: { tenantId } })
    await prisma.routing.deleteMany({ where: { tenantId } })
    await prisma.bOMItem.deleteMany({ where: { bom: { tenantId } } })
    await prisma.bOM.deleteMany({ where: { tenantId } })
    await prisma.item.deleteMany({ where: { tenantId: { in: [tenantId, other.id] } } })
    await prisma.tenant.delete({ where: { id: other.id } })
    console.log(`\nbom integrity: ${passed} PASS`)
  } finally {
    await cleanupHarness(h)
    await prisma.$disconnect()
  }
}
main().catch((e) => { console.error(e); process.exit(1) })
