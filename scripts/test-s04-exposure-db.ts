/**
 * S-04 노출 점검(Phase 8-A): 운영 빌드에서는 "use server" 모듈의 모든 export 가 외부 호출 가능한 액션이 된다.
 * 로컬 *_test DB 전용.
 *   E1 가드 없는 export 액션은 공개 의도 목록뿐이다(소스 검사, 새 액션이 가드 없이 추가되면 실패)
 *   E2 *.internal.ts 는 "use server" 가 아니며 클라이언트 컴포넌트가 가져오지 않는다
 *   E3 서버 전용으로 옮긴 함수는 더 이상 액션 모듈의 export 가 아니다
 *   E4 로그아웃 상태에서 모든 액션 호출은 데이터 없이 거부·빈 응답이다(무인증 호출 차단)
 *   E5 권한이 없는 하위 역할은 리소스 READ 가드에서 거부된다
 */
// actions 모듈과 internal 모듈을 구분해서 읽어야 하므로 소스 합치기 preload 를 끈다.
process.env.NMES_RAW_SOURCE_READ = "1"
import assert from "node:assert/strict"
import { readdirSync, readFileSync } from "node:fs"
import { join } from "node:path"
import { cleanupHarness, loginAs, prisma, seedHarness } from "./helpers/action-test-harness"

let pass = 0
async function t(name: string, fn: () => Promise<void>) {
  try { await fn(); pass++; console.log(`PASS ${name}`) } catch (e) { console.error(`FAIL ${name}:`, e instanceof Error ? e.message || e.stack : e); process.exitCode = 1 }
}

const ACTION_DIR = join(process.cwd(), "src/lib/actions")
const GUARD = /require[A-Z]\w*\(|getCurrentUser\(|getSession|canRead|verify\w*\(|assertTenant|getAuthContext|resolvePopAuthContext|getPopWorkerSession|requireLogin|assertCanAccess|ensure\w*Access\(/
// 공개 의도(로그인 전 화면·키오스크 H-20)라 가드를 두지 않는 액션
const PUBLIC_BY_DESIGN = new Set(["checkAIStatus", "createSignupRequest", "checkSignupPopPinAvailability", "getEquipmentMonitorLive", "getProductionKPIs"])

function actionFiles(): string[] {
  return readdirSync(ACTION_DIR).filter((f) => f.endsWith(".actions.ts") && /^["']use server["']/m.test(readFileSync(join(ACTION_DIR, f), "utf8").slice(0, 200)))
}
function exportedActions(file: string): Array<{ name: string; body: string }> {
  const src = readFileSync(join(ACTION_DIR, file), "utf8")
  const re = /export async function (\w+)\s*\(/g
  const hits: Array<[string, number]> = []
  let m: RegExpExecArray | null
  while ((m = re.exec(src))) hits.push([m[1], m.index])
  return hits.map(([name, i], k) => ({ name, body: src.slice(i, k + 1 < hits.length ? hits[k + 1][1] : src.length) }))
}
function walk(dir: string, acc: string[] = []): string[] {
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    if (e.name === "node_modules" || e.name === ".next") continue
    const p = join(dir, e.name)
    if (e.isDirectory()) walk(p, acc)
    else if (/\.(ts|tsx)$/.test(e.name)) acc.push(p)
  }
  return acc
}

async function main() {
  const H = await seedHarness("s4x")
  await t("E1 가드 없는 export 액션은 공개 의도 목록뿐이다", async () => {
    const bad: string[] = []
    for (const f of actionFiles()) for (const a of exportedActions(f)) if (!GUARD.test(a.body) && !PUBLIC_BY_DESIGN.has(a.name)) bad.push(`${f}:${a.name}`)
    assert.deepEqual(bad, [], `가드 없는 액션: ${bad.join(", ")}`)
  })
  await t("E2 internal 모듈은 use server 가 아니고 클라이언트 컴포넌트가 가져오지 않는다", async () => {
    const internals = readdirSync(ACTION_DIR).filter((f) => f.endsWith(".internal.ts"))
    assert.ok(internals.length > 20, `internal 모듈 수 ${internals.length}`)
    for (const f of internals) assert.ok(!/^["']use server["']/m.test(readFileSync(join(ACTION_DIR, f), "utf8").slice(0, 300)), `${f} 에 use server`)
    const offenders: string[] = []
    for (const file of walk(join(process.cwd(), "src"))) {
      const text = readFileSync(file, "utf8")
      if (/^["']use client["']/.test(text.trimStart().slice(0, 40)) && /lib\/actions\/[\w-]+\.internal/.test(text)) offenders.push(file)
    }
    assert.deepEqual(offenders, [], `클라이언트가 internal 을 가져옴: ${offenders.join(", ")}`)
  })
  await t("E3 서버 전용으로 옮긴 함수는 액션 모듈에서 사라졌다(런타임 확인)", async () => {
    let checked = 0
    for (const f of readdirSync(ACTION_DIR).filter((x) => x.endsWith(".internal.ts"))) {
      const base = f.replace(/\.internal\.ts$/, "")
      const internalNames = exportedActions(f.replace(".internal.ts", ".internal.ts")).map((a) => a.name)
      const actionsPath = join(ACTION_DIR, `${base}.actions.ts`)
      const actionsSrc = readFileSync(actionsPath, "utf8")
      for (const n of internalNames) {
        assert.ok(!new RegExp(`export async function ${n}\\b`).test(actionsSrc), `${base}.actions 가 ${n} 를 여전히 export`)
        checked++
      }
    }
    assert.ok(checked >= 90, `이동 함수 ${checked}개 확인`)
  })
  await t("E4 로그아웃 상태: 모든 가드 있는 액션 호출은 데이터를 돌려주지 않는다", async () => {
    loginAs(null)
    let called = 0
    const leaks: string[] = []
    for (const f of actionFiles()) {
      const mod = require(join(ACTION_DIR, f)) as Record<string, (...a: unknown[]) => Promise<unknown>>
      for (const a of exportedActions(f)) {
        if (PUBLIC_BY_DESIGN.has(a.name) || !GUARD.test(a.body) || typeof mod[a.name] !== "function") continue
        called++
        let result: unknown
        let threw = false
        try { result = await mod[a.name](undefined, undefined, undefined) } catch { threw = true }
        if (threw) continue
        const empty = result == null || result === false || (Array.isArray(result) && result.length === 0)
        const failed = typeof result === "object" && result !== null && ("success" in result || "ok" in result || "error" in result) && ((result as { success?: boolean }).success === false || (result as { ok?: boolean }).ok === false || "error" in (result as object))
        if (!empty && !failed) leaks.push(`${f}:${a.name}`)
      }
    }
    assert.ok(called > 300, `호출한 액션 ${called}개`)
    assert.deepEqual(leaks, [], `무인증 호출이 데이터를 돌려줌: ${leaks.join(", ")}`)
  })
  await t("E5 읽기 권한을 막은 하위 역할은 리소스 READ 가드에서 거부된다", async () => {
    await prisma.rolePermission.deleteMany({ where: { tenantId: H.tenantId, role: "VIEWER", resource: "PROJECT_ORDER" } })
    await prisma.rolePermission.create({ data: { tenantId: H.tenantId, role: "VIEWER", resource: "PROJECT_ORDER", action: "READ", isAllowed: false } })
    loginAs(H.users.VIEWER)
    const po = require("../src/lib/actions/project-order.actions") as typeof import("../src/lib/actions/project-order.actions")
    await assert.rejects(() => po.getProjectOrderSalesOrders(), (e: Error) => !/UNAUTHORIZED/.test(e.message) && e.message.length > 0)
    await assert.rejects(() => po.getProjectOrders(), (e: Error) => e.message.length > 0)
    loginAs(H.users.OWNER)
    assert.ok(Array.isArray(await po.getProjectOrderSalesOrders()))
  })
  await cleanupHarness(H)
  console.log(`\n${pass} passed`)
  await prisma.$disconnect()
}
main().catch((e) => { console.error(e); process.exit(1) })
