/**
 * 권한 카탈로그 멱등 초기화 (S-14): `npm run db:ensure-permissions [-- --apply] [-- --tenant <id>]`
 *
 * - 기본은 dry-run: 어떤 행이 없는지(역할·리소스·액션별 개수)만 출력하고 아무것도 쓰지 않는다.
 * - --apply: 없는 행만 INSERT 한다(createMany skipDuplicates). 이미 있는 행은 읽지도 수정하지도 않는다 —
 *   고객사가 바꾼 isAllowed 값은 절대 덮어쓰거나 초기화하지 않는다. UPDATE/DELETE 문은 사용하지 않는다.
 * - DATABASE_URL 이 가리키는 DB 한 곳에서만 실행한다. 운영 DB 적용은 별도 승인 후 사람이 직접 실행한다.
 */
import { PrismaClient } from "@prisma/client"
import { buildDefaultPermissionRows } from "../src/lib/auth/permission-catalog"

async function main() {
  const apply = process.argv.includes("--apply")
  const tenantFlag = process.argv.indexOf("--tenant")
  const onlyTenant = tenantFlag >= 0 ? process.argv[tenantFlag + 1] : undefined

  const prisma = new PrismaClient()
  try {
    const tenants = await prisma.tenant.findMany({ where: onlyTenant ? { id: onlyTenant } : undefined, select: { id: true, code: true } })
    if (tenants.length === 0) {
      console.log("대상 테넌트가 없습니다.")
      return
    }
    for (const tenant of tenants) {
      const wanted = buildDefaultPermissionRows(tenant.id)
      const existing = await prisma.rolePermission.findMany({ where: { tenantId: tenant.id }, select: { role: true, resource: true, action: true } })
      const have = new Set(existing.map((r) => `${r.role}|${r.resource}|${r.action}`))
      const missing = wanted.filter((r) => !have.has(`${r.role}|${r.resource}|${r.action}`))
      const byRole = missing.reduce<Record<string, number>>((acc, r) => { acc[r.role] = (acc[r.role] ?? 0) + 1; return acc }, {})
      console.log(`[${tenant.code}] 기존 ${existing.length}행 / 기본값 ${wanted.length}행 / 누락 ${missing.length}행 ${JSON.stringify(byRole)}`)
      if (apply && missing.length > 0) {
        const result = await prisma.rolePermission.createMany({ data: missing, skipDuplicates: true })
        console.log(`  → ${result.count}행 추가 (기존 행은 변경하지 않음)`)
      }
    }
    if (!apply) console.log("\ndry-run 입니다. 실제로 추가하려면 --apply 를 붙이세요.")
  } finally {
    await prisma.$disconnect()
  }
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message.split("\n")[0] : error)
  process.exit(1)
})
