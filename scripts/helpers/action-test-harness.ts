/**
 * 서버 액션을 실제 로컬 PostgreSQL(`*_test`)에 대해 호출하는 테스트 하네스.
 *
 * - local-test-db-guard 로 로컬 *_test DB 가 아니면 즉시 종료한다.
 * - `next/headers`(cookies/headers)·`next/cache` 를 스텁으로 대체하고, `loginAs()` 로 세션 쿠키를 바꿔 가며
 *   역할별 호출을 재현한다. 토큰은 실제 로그인과 같은 signAuthToken 으로 만든다(테스트 전용 JWT_SECRET).
 * - 합성 테스트 데이터만 사용한다. 운영 인증정보·운영 DB 접근 없음.
 */
import Module from "node:module"
import { register } from "tsconfig-paths"

// eslint-disable-next-line @typescript-eslint/no-require-imports
const { assertLocalTestDbOrExit } = require("./local-test-db-guard") as { assertLocalTestDbOrExit: () => void }
assertLocalTestDbOrExit()

process.env.JWT_SECRET ||= "test-only-jwt-secret-for-action-harness-0123456789"
process.env.POP_PIN_SECRET ||= "test-only-pin-secret-0123456789"
process.env.POP_WORKER_SESSION_SECRET ||= "test-only-pop-session-secret-0123456789"
process.env.DEFAULT_TENANT_ID ||= "tenant-harness"
// 동시성 테스트가 풀 대기 때문에 실패하지 않도록 연결 수를 넉넉히 둔다(로컬 테스트 DB 전용).
process.env.PRISMA_CONNECTION_LIMIT ||= "16"
process.env.PRISMA_POOL_TIMEOUT ||= "60"

register({ baseUrl: process.cwd(), paths: { "@/*": ["src/*"] } })

const session = { token: undefined as string | undefined, extra: {} as Record<string, string>, ip: "127.0.0.1" }
const revalidated: string[] = []

type ModuleLoader = (request: string, parent: unknown, isMain: boolean) => unknown
const moduleInternals = Module as unknown as { _load: ModuleLoader }
const originalLoad = moduleInternals._load
moduleInternals._load = function patchedLoad(request: string, parent: unknown, isMain: boolean) {
  if (request === "next/headers") {
    return {
      cookies: async () => ({
        get: (name: string) => {
          if (name === "nmes-session" && session.token) return { name, value: session.token }
          if (session.extra[name]) return { name, value: session.extra[name] }
          return undefined
        },
        set: () => undefined,
        delete: () => undefined,
        getAll: () => [],
      }),
      headers: async () => new Headers({ "x-forwarded-for": session.ip }),
    }
  }
  if (request === "next/cache") {
    return {
      revalidatePath: (path: string) => { revalidated.push(path) },
      revalidateTag: () => undefined,
      unstable_cache: <T extends (...args: never[]) => unknown>(fn: T) => fn,
    }
  }
  return originalLoad(request, parent, isMain)
}

// 하네스 설정 이후에 앱 모듈을 불러온다.
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { prisma } = require("../../src/lib/db/prisma") as typeof import("../../src/lib/db/prisma")
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { signAuthToken } = require("../../src/lib/jwt") as typeof import("../../src/lib/jwt")

export { prisma }
export const harnessRevalidated = revalidated

export type RoleKey = "DEVELOPER" | "OWNER" | "ADMIN" | "MANAGER" | "OPERATOR" | "VIEWER"
export const ALL_ROLE_KEYS: RoleKey[] = ["DEVELOPER", "OWNER", "ADMIN", "MANAGER", "OPERATOR", "VIEWER"]

export type HarnessUser = { key: RoleKey; profileId: string; loginId: string; role: string; name: string }
export type Harness = {
  tenantId: string
  siteId: string
  users: Record<RoleKey, HarnessUser>
  suffix: string
}

export function loginAs(user: HarnessUser | null) {
  session.token = user
    ? signAuthToken({ profileId: user.profileId, tenantId: currentTenant, loginId: user.loginId, name: user.name, role: user.role, mustChangePw: false })
    : undefined
}
export function setRawToken(token: string | undefined) { session.token = token }
export function setClientIp(ip: string) { session.ip = ip }
export function setCookie(name: string, value: string | undefined) {
  if (value === undefined) delete session.extra[name]
  else session.extra[name] = value
}

let currentTenant = ""

/** 합성 테넌트·사업장·역할별 사용자(개발자 'test' 포함)를 만들고 기본 권한 행을 채운다. */
export async function seedHarness(label: string): Promise<Harness> {
  const suffix = `${label}-${Date.now()}-${Math.floor(Math.random() * 100000)}`
  const tenant = await prisma.tenant.create({ data: { code: `T-${suffix}`.slice(0, 60), name: `Harness ${suffix}` } })
  currentTenant = tenant.id
  const site = await prisma.site.create({ data: { tenantId: tenant.id, code: "S1", name: "Harness Site" } })

  const defs: Array<{ key: RoleKey; role: "OWNER" | "ADMIN" | "MANAGER" | "OPERATOR" | "VIEWER"; loginId: string }> = [
    { key: "DEVELOPER", role: "OWNER", loginId: "test" }, // 개발자 계정은 loginId 'test' + OWNER 로 부트스트랩된다
    { key: "OWNER", role: "OWNER", loginId: `owner-${suffix}` },
    { key: "ADMIN", role: "ADMIN", loginId: `admin-${suffix}` },
    { key: "MANAGER", role: "MANAGER", loginId: `manager-${suffix}` },
    { key: "OPERATOR", role: "OPERATOR", loginId: `operator-${suffix}` },
    { key: "VIEWER", role: "VIEWER", loginId: `viewer-${suffix}` },
  ]
  const users = {} as Record<RoleKey, HarnessUser>
  for (const def of defs) {
    const profile = await prisma.profile.create({
      data: { email: `${def.key.toLowerCase()}-${suffix}@harness.invalid`, name: `${def.key} user` },
    })
    // 개발자 loginId 'test' 는 (tenantId, loginId) 유니크이므로 테넌트마다 한 번만 만든다.
    await prisma.userCredential.create({
      data: { tenantId: tenant.id, loginId: def.loginId, profileId: profile.id, passwordHash: "x", mustChangePw: false },
    })
    await prisma.tenantUser.create({ data: { tenantId: tenant.id, profileId: profile.id, siteId: site.id, role: def.role } })
    users[def.key] = { key: def.key, profileId: profile.id, loginId: def.loginId, role: def.role, name: `${def.key} user` }
  }

  // 기본 권한 매트릭스 (실제 운영 초기화와 동일한 함수)
  loginAs(users.OWNER)
  const { ensurePermissionMatrix } = require("../../src/lib/actions/permission.actions") as typeof import("../../src/lib/actions/permission.actions")
  await ensurePermissionMatrix(tenant.id)
  loginAs(null)

  return { tenantId: tenant.id, siteId: site.id, users, suffix }
}

/** 호출이 거부되는지(UNAUTHORIZED/FORBIDDEN/권한 없음 메시지) 판정한다. */
export async function outcome<T>(fn: () => Promise<T>): Promise<{ ok: true; value: T } | { ok: false; message: string }> {
  try {
    return { ok: true, value: await fn() }
  } catch (error) {
    return { ok: false, message: error instanceof Error ? error.message : String(error) }
  }
}

export function isDenied(result: { ok: boolean; message?: string }): boolean {
  if (result.ok) return false
  return /UNAUTHORIZED|FORBIDDEN|권한|인증이 필요/.test(result.message ?? "")
}

export async function cleanupHarness(h: Harness) {
  const tenantId = h.tenantId
  const profileIds = Object.values(h.users).map((u) => u.profileId)
  const extraCredentials = await prisma.userCredential.findMany({ where: { tenantId }, select: { profileId: true } }).catch(() => [])
  for (const c of extraCredentials) if (!profileIds.includes(c.profileId)) profileIds.push(c.profileId)
  await prisma.tagCurrentValue.deleteMany({ where: { tag: { connection: { equipment: { tenantId } } } } }).catch(() => undefined)
  await prisma.dataTag.deleteMany({ where: { connection: { equipment: { tenantId } } } }).catch(() => undefined)
  await prisma.equipmentConnection.deleteMany({ where: { equipment: { tenantId } } }).catch(() => undefined)
  await prisma.edgeGateway.deleteMany({ where: { tenantId } }).catch(() => undefined)
  await prisma.equipment.deleteMany({ where: { tenantId } }).catch(() => undefined)
  await prisma.workCenter.deleteMany({ where: { site: { tenantId } } }).catch(() => undefined)
  await prisma.supportRequest.deleteMany({ where: { tenantId } }).catch(() => undefined)
  await prisma.auditLog.deleteMany({ where: { tenantId } }).catch(() => undefined)
  await prisma.rolePermission.deleteMany({ where: { tenantId } }).catch(() => undefined)
  await prisma.numberingSequence.deleteMany({ where: { rule: { tenantId } } }).catch(() => undefined)
  await prisma.numberingRule.deleteMany({ where: { tenantId } }).catch(() => undefined)
  await prisma.loginHistory.deleteMany({ where: { profileId: { in: profileIds } } }).catch(() => undefined)
  await prisma.tenantUser.deleteMany({ where: { tenantId } }).catch(() => undefined)
  await prisma.userCredential.deleteMany({ where: { tenantId } }).catch(() => undefined)
  await prisma.profile.deleteMany({ where: { id: { in: profileIds } } }).catch(() => undefined)
  await prisma.site.deleteMany({ where: { tenantId } }).catch(() => undefined)
  await prisma.tenant.delete({ where: { id: tenantId } }).catch(() => undefined)
}
