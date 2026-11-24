/**
 * S-14: 권한 카탈로그 단일 출처 · 멱등 초기화 테스트 (실제 로컬 PostgreSQL *_test)
 * - 코드에서 쓰는 모든 권한 리소스가 카탈로그에 있다
 * - 시드·서버 액션이 같은 카탈로그를 쓴다(복사본 없음)
 * - ensure 는 없는 행만 추가하고 고객사가 바꾼 값을 덮어쓰지 않으며, 반복 실행해도 같다
 */
import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { readdirSync, readFileSync, statSync } from "node:fs"
import { join } from "node:path"
import { cleanupHarness, loginAs, prisma, seedHarness } from "./helpers/action-test-harness"

let passed = 0
function ok(value: unknown, label: string) { assert.ok(value, label); passed += 1; console.log(`PASS ${label}`) }

function walk(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    const full = join(dir, name)
    if (statSync(full).isDirectory()) walk(full, out)
    else if (/\.(ts|tsx)$/.test(name)) out.push(full)
  }
  return out
}

async function main() {
  const catalog = require("../src/lib/auth/permission-catalog") as typeof import("../src/lib/auth/permission-catalog")
  const root = process.cwd()

  // ── 정적 검증 ────────────────────────────────────────────────────────────────
  const used = new Set<string>()
  for (const file of walk(join(root, "src"))) {
    const text = readFileSync(file, "utf8")
    for (const m of Array.from(text.matchAll(/(?:requireResourcePermission|requireResourceReadAccess|getResourcePermissions|hasCurrentUserResourcePermission)\(\s*["']([A-Z_]+)["']/g))) used.add(m[1])
  }
  const mapSrc = readFileSync(join(root, "src/lib/auth/role-permissions.ts"), "utf8")
  for (const m of Array.from(mapSrc.matchAll(/^\s*(?:"[a-z-]+"|[a-z]+):\s*"([A-Z_]+)",?\s*$/gm))) used.add(m[1])
  ok(used.size > 20, `코드에서 사용하는 권한 리소스 ${used.size}개 수집`)
  const missing = Array.from(used).filter((r) => !catalog.ALL_RESOURCES.includes(r))
  ok(missing.length === 0, `코드가 쓰는 모든 리소스가 카탈로그에 있다 (누락: ${missing.join(", ") || "없음"})`)

  const seedSrc = readFileSync(join(root, "prisma/seed.ts"), "utf8")
  const actionSrc = readFileSync(join(root, "src/lib/actions/permission.actions.ts"), "utf8")
  ok(!/const ALL_RESOURCES\s*=/.test(seedSrc) && /buildDefaultPermissionRows/.test(seedSrc), "시드는 카탈로그를 사용(복사본 없음)")
  ok(!/const ALL_RESOURCES\s*=/.test(actionSrc) && /permission-catalog/.test(actionSrc), "서버 액션은 카탈로그를 사용(복사본 없음)")
  const script = readFileSync(join(root, "scripts/ensure-permissions.ts"), "utf8")
  ok(/createMany/.test(script) && !/\.update\(|\.updateMany\(|\.delete\(|\.deleteMany\(|\.upsert\(/.test(script), "ensure 스크립트는 INSERT(createMany)만 사용하고 UPDATE/DELETE/upsert 를 쓰지 않는다")

  const rows = catalog.buildDefaultPermissionRows("t")
  const keys = rows.map((r) => `${r.role}|${r.resource}|${r.action}`)
  ok(new Set(keys).size === keys.length, "기본 행에 중복이 없다")
  ok(rows.filter((r) => r.role === "VIEWER").every((r) => r.action === "READ"), "VIEWER 기본값은 READ 전용")
  ok(!rows.some((r) => r.role === "MANAGER" && r.resource === "LOT" && r.action === "DELETE") && rows.some((r) => r.role === "MANAGER" && r.resource === "LOT" && r.action === "CREATE"), "MANAGER 의 LOT 기본값은 CREATE 허용·DELETE 없음(기존 정책 유지)")

  // ── 실제 DB: 멱등 초기화 ────────────────────────────────────────────────────
  const h = await seedHarness("p1perm")
  try {
    const where = { tenantId: h.tenantId }
    const total = await prisma.rolePermission.count({ where })
    ok(total === rows.length, `기본 매트릭스 ${total}행 생성(카탈로그 ${rows.length}행)`)

    // 고객사 커스터마이즈: MANAGER ITEM READ 를 끄고, VIEWER 에게 원래 없던 행을 허용으로 추가, 일부 행은 삭제(신규 리소스 시뮬레이션)
    await prisma.rolePermission.updateMany({ where: { ...where, role: "MANAGER", resource: "ITEM", action: "READ" }, data: { isAllowed: false } })
    await prisma.rolePermission.create({ data: { tenantId: h.tenantId, role: "VIEWER", resource: "LOT", action: "CREATE", isAllowed: true } })
    await prisma.rolePermission.deleteMany({ where: { ...where, resource: "ECN", role: { in: ["ADMIN", "MANAGER"] } } })
    const before = await prisma.rolePermission.findMany({ where, orderBy: [{ role: "asc" }, { resource: "asc" }, { action: "asc" }] })
    const expectedMissing = rows.length + 1 - before.length // +1: 위에서 추가한 VIEWER LOT CREATE 는 카탈로그 밖의 고객사 행

    // 셸 인용 문제를 피하려고 node 로 ts-node 를 직접 실행한다.
    const tsNodeBin = join(root, "node_modules", "ts-node", "dist", "bin.js")
    const run = (args: string[]) =>
      execFileSync(process.execPath, [tsNodeBin, "--compiler-options", '{"module":"commonjs"}', "--project", "tsconfig.json", "scripts/ensure-permissions.ts", ...args], {
        cwd: root, encoding: "utf8", env: process.env, stdio: ["ignore", "pipe", "pipe"],
      })

    const dry = run(["--tenant", h.tenantId])
    ok(/dry-run/.test(dry) && (await prisma.rolePermission.count({ where })) === before.length, "dry-run 은 아무것도 쓰지 않는다")
    ok(new RegExp(`누락 ${expectedMissing}행`).test(dry), `dry-run 이 누락 행(${expectedMissing})을 정확히 보고`)

    const applied = run(["--apply", "--tenant", h.tenantId])
    ok(new RegExp(`${expectedMissing}행 추가`).test(applied), "apply: 누락된 행만 추가")
    const after = await prisma.rolePermission.findMany({ where })
    ok(after.length === before.length + expectedMissing, "apply 후 행 수 = 기존 + 누락")
    const byKey = new Map(after.map((r) => [`${r.role}|${r.resource}|${r.action}`, r]))
    ok(byKey.get("MANAGER|ITEM|READ")?.isAllowed === false, "고객사가 끈 MANAGER ITEM READ 는 덮어쓰이지 않는다")
    ok(byKey.get("VIEWER|LOT|CREATE")?.isAllowed === true, "고객사가 추가한 행은 그대로")
    ok(before.every((b) => byKey.get(`${b.role}|${b.resource}|${b.action}`)?.id === b.id && byKey.get(`${b.role}|${b.resource}|${b.action}`)?.isAllowed === b.isAllowed), "기존 행은 ID·값 모두 변경 없음")
    ok(rows.every((r) => byKey.has(`${r.role}|${r.resource}|${r.action}`)), "삭제됐던 기본 행(ECN)이 복원됨")

    const again = run(["--apply", "--tenant", h.tenantId])
    ok(/누락 0행/.test(again) && (await prisma.rolePermission.count({ where })) === after.length, "두 번째 apply 는 아무것도 바꾸지 않는다(멱등)")

    // ensurePermissionMatrix 서버 액션도 같은 동작
    loginAs(h.users.OWNER)
    const { ensurePermissionMatrix } = require("../src/lib/actions/permission.actions") as typeof import("../src/lib/actions/permission.actions")
    await ensurePermissionMatrix(h.tenantId)
    const afterAction = await prisma.rolePermission.findFirstOrThrow({ where: { ...where, role: "MANAGER", resource: "ITEM", action: "READ" } })
    ok(afterAction.isAllowed === false && (await prisma.rolePermission.count({ where })) === after.length, "ensurePermissionMatrix 도 고객사 설정을 덮어쓰지 않고 행을 늘리지 않는다")

    console.log(`\npermission catalog: ${passed} PASS`)
  } finally {
    await cleanupHarness(h)
    await prisma.$disconnect()
  }
}
main().catch((e) => { console.error(e); process.exit(1) })
