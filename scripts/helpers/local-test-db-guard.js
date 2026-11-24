/**
 * Local test database guard (NMES 2.0 Phase 0).
 *
 * Every script that creates, resets or writes test data MUST call `assertLocalTestDb()` before it opens a
 * database connection. The guard accepts ONLY:
 *   - NMES_TEST_DB_CONFIRM=YES_LOCAL_TEST_DB   (explicit opt-in)
 *   - DATABASE_URL (and DIRECT_URL, when set) pointing to localhost / 127.0.0.1 / [::1]
 *   - a database whose name ends with `_test`
 *   - no query parameter that can redirect the connection (host, hostaddr, service, options, sslrootcert ...)
 *   - no managed-database host name (supabase, neon, rds, azure, ...)
 *   - DIRECT_URL, when set, must point at the same host/port/database
 *
 * Messages never print credentials. Plain CommonJS so that node scripts and ts-node scripts can both require it.
 */

const CONFIRM_ENV = "NMES_TEST_DB_CONFIRM"
const CONFIRM_VALUE = "YES_LOCAL_TEST_DB"
const LOCAL_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]", "::1"])
const MANAGED_HOST_PATTERN = /(supabase|neon\.tech|rds\.amazonaws|azure|cloud\.google|gcp|render\.com|railway|heroku|aiven|digitalocean|planetscale|vercel)/i
const REDIRECT_PARAMS = ["host", "hostaddr", "service", "options", "sslrootcert", "sslcert", "sslkey", "passfile", "dbname", "user", "password"]
const DB_NAME_PATTERN = /^[A-Za-z0-9_]+_test$/

function mask(value) {
  return String(value ?? "").replace(/(postgres(?:ql)?:\/\/)([^@\s/]*)@/gi, "$1<redacted>@")
}

function parseUrl(label, raw, errors) {
  if (!raw) {
    errors.push(`${label} is not set.`)
    return null
  }
  let url
  try {
    url = new URL(raw)
  } catch {
    errors.push(`${label} is not a valid URL.`)
    return null
  }
  if (url.protocol !== "postgresql:" && url.protocol !== "postgres:") {
    errors.push(`${label} must be a postgresql:// URL.`)
    return null
  }
  const host = url.hostname.toLowerCase()
  if (!LOCAL_HOSTS.has(host)) errors.push(`${label} host must be localhost, 127.0.0.1 or [::1] (got a non-local host).`)
  if (MANAGED_HOST_PATTERN.test(host)) errors.push(`${label} points to a managed database host; refused.`)
  const db = decodeURIComponent(url.pathname.replace(/^\//, ""))
  if (!DB_NAME_PATTERN.test(db)) errors.push(`${label} database name must end with "_test" (letters, digits and underscores only).`)
  for (const key of url.searchParams.keys()) {
    if (REDIRECT_PARAMS.includes(key.toLowerCase())) errors.push(`${label} must not contain the "${key}" query parameter.`)
  }
  return { host, port: url.port || "5432", db }
}

/**
 * @param {Record<string, string | undefined>} [env]
 * @returns {{ ok: boolean, errors: string[], info: { host: string, port: string, db: string } | null }}
 */
function evaluateLocalTestDb(env = process.env) {
  const errors = []
  if (env[CONFIRM_ENV] !== CONFIRM_VALUE) errors.push(`${CONFIRM_ENV}=${CONFIRM_VALUE} is required.`)
  const main = parseUrl("DATABASE_URL", env.DATABASE_URL, errors)
  if (env.DIRECT_URL) {
    const direct = parseUrl("DIRECT_URL", env.DIRECT_URL, errors)
    if (main && direct && (main.host !== direct.host || main.port !== direct.port || main.db !== direct.db)) {
      errors.push("DIRECT_URL must point to the same host, port and database as DATABASE_URL.")
    }
  }
  return { ok: errors.length === 0, errors, info: main }
}

/** Throws when the environment is not a local *_test database. Never prints credentials. */
function assertLocalTestDb(env = process.env) {
  const result = evaluateLocalTestDb(env)
  if (!result.ok) {
    const error = new Error(`Local test DB guard refused to continue:\n  - ${result.errors.map(mask).join("\n  - ")}`)
    error.code = "LOCAL_TEST_DB_GUARD"
    throw error
  }
  return result.info
}

/** For CLI scripts: prints the refusal and exits with code 2 BEFORE any connection is attempted. */
function assertLocalTestDbOrExit(env = process.env) {
  try {
    return assertLocalTestDb(env)
  } catch (error) {
    console.error(error.message)
    process.exit(2)
  }
}

module.exports = { evaluateLocalTestDb, assertLocalTestDb, assertLocalTestDbOrExit, mask, CONFIRM_ENV, CONFIRM_VALUE }
