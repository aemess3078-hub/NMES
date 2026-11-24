#!/usr/bin/env node
/**
 * Migration verification harness for LOCAL TEST databases only (NMES 2.0 Phase 0).
 * Every command first runs the local test DB guard (scripts/helpers/local-test-db-guard.js) and exits with code 2
 * before any connection is made when the target is not a localhost *_test database.
 * Child processes receive a sanitized environment (no inherited Supabase / customer variables).
 *
 * Commands
 *   fresh                       database must be empty -> `prisma migrate deploy` -> every migration finished, none failed/rolled back
 *   diff                        `prisma migrate diff` (database -> schema.prisma); only the allow-listed LotRule differences may remain
 *   checksums                   sha256 of every migration.sql on disk == _prisma_migrations.checksum of applied rows
 *   snapshot --out <file>       per-table row count + id hash + full-row content hash, and migration rows (name, checksum, state)
 *   compare --before <f> --after <f> [--allow-new-tables]
 *                               no table lost rows / ids changed; original migration rows and checksums unchanged
 *   forget --names a,b          TEST ONLY: delete the named rows (must contain "nmes2_") from _prisma_migrations so they are pending again
 *   state                       print migration table summary
 */
const fs = require("node:fs")
const path = require("node:path")
const crypto = require("node:crypto")
const { assertLocalTestDbOrExit } = require("../helpers/local-test-db-guard")
const { runPrisma, redact } = require("../helpers/prisma-run")

const ROOT = path.resolve(__dirname, "..", "..")
const MIGRATIONS_DIR = path.join(ROOT, "prisma", "migrations")
const ALLOWED_DIFF_OBJECTS = ["LotRule"] // legacy table intentionally preserved (data preservation policy)

const info = assertLocalTestDbOrExit()

function sanitizedEnv() {
  const keep = ["PATH", "Path", "SystemRoot", "SYSTEMROOT", "TEMP", "TMP", "HOME", "USERPROFILE", "APPDATA", "LOCALAPPDATA", "COMSPEC", "NODE_OPTIONS"]
  const env = {}
  for (const key of keep) if (process.env[key] !== undefined) env[key] = process.env[key]
  env.DATABASE_URL = process.env.DATABASE_URL
  env.DIRECT_URL = process.env.DIRECT_URL || process.env.DATABASE_URL
  env.NMES_TEST_DB_CONFIRM = process.env.NMES_TEST_DB_CONFIRM
  return env
}

function arg(name) {
  const i = process.argv.indexOf(`--${name}`)
  if (i === -1) return undefined
  const next = process.argv[i + 1]
  return next && !next.startsWith("--") ? next : true
}

function migrationDirs() {
  return fs
    .readdirSync(MIGRATIONS_DIR, { withFileTypes: true })
    .filter((d) => d.isDirectory())
    .map((d) => d.name)
    .sort()
}

function sha256File(file) {
  return crypto.createHash("sha256").update(fs.readFileSync(file)).digest("hex")
}

function client() {
  const { PrismaClient } = require("@prisma/client")
  return new PrismaClient({ datasourceUrl: process.env.DATABASE_URL })
}

async function migrationRows(prisma) {
  const [{ has }] = await prisma.$queryRaw`SELECT (to_regclass('"_prisma_migrations"') IS NOT NULL) AS has`
  if (!has) return []
  const rows = await prisma.$queryRawUnsafe(
    `SELECT migration_name AS name, checksum, (finished_at IS NOT NULL) AS finished, (rolled_back_at IS NOT NULL) AS rolled_back FROM "_prisma_migrations" ORDER BY migration_name`,
  )
  return rows.map((r) => ({ name: r.name, checksum: r.checksum, finished: !!r.finished, rolledBack: !!r.rolled_back }))
}

async function tableSnapshot(prisma) {
  const tables = await prisma.$queryRawUnsafe(
    `SELECT table_name AS t FROM information_schema.tables WHERE table_schema = current_schema() AND table_type = 'BASE TABLE' AND table_name <> '_prisma_migrations' ORDER BY 1`,
  )
  const out = {}
  for (const { t } of tables) {
    const hasId = await prisma.$queryRawUnsafe(
      `SELECT 1 AS x FROM information_schema.columns WHERE table_schema = current_schema() AND table_name = '${t.replace(/'/g, "''")}' AND column_name = 'id'`,
    )
    const q = hasId.length
      ? `SELECT count(*)::int AS n, coalesce(md5(string_agg("id"::text, ',' ORDER BY "id"::text)), '') AS h FROM "${t.replace(/"/g, '""')}"`
      : `SELECT count(*)::int AS n, '' AS h FROM "${t.replace(/"/g, '""')}"`
    const [r] = await prisma.$queryRawUnsafe(q)
    // 행 전체(모든 업무 필드 값) 내용 해시: 행 수·ID 가 같아도 값이 바뀌었다면 잡아낸다 (Phase 1).
    const quoted = `"${t.replace(/"/g, '""')}"`
    const [c] = await prisma.$queryRawUnsafe(`SELECT coalesce(md5(string_agg(x::text, '|' ORDER BY x::text)), '') AS ch FROM ${quoted} x`)
    out[t] = { rows: Number(r.n), idHash: r.h, contentHash: c.ch }
  }
  return out
}

async function cmdFresh() {
  const prisma = client()
  try {
    const [{ n }] = await prisma.$queryRawUnsafe(`SELECT count(*)::int AS n FROM information_schema.tables WHERE table_schema = current_schema()`)
    if (Number(n) !== 0) {
      console.error(`REFUSED: "${info.db}" is not empty (${n} tables). 'fresh' needs an empty database.`)
      return 1
    }
  } finally {
    await prisma.$disconnect()
  }
  const result = runPrisma(["migrate", "deploy"], { env: sanitizedEnv(), quiet: true })
  const tail = result.stdout.trim().split(/\r?\n/).slice(-3).join("\n")
  console.log(tail)
  if (result.status !== 0) {
    console.error(result.stderr.trim().split(/\r?\n/).slice(0, 12).join("\n"))
    console.error("FRESH FAILED")
    return 1
  }
  const prisma2 = client()
  try {
    const rows = await migrationRows(prisma2)
    const dirs = migrationDirs()
    const bad = rows.filter((r) => !r.finished || r.rolledBack)
    const missing = dirs.filter((d) => !rows.some((r) => r.name === d && r.finished && !r.rolledBack))
    console.log(`migration dirs=${dirs.length} rows=${rows.length} failed/rolled-back=${bad.length} not-applied=${missing.length}`)
    if (bad.length || missing.length || rows.length !== dirs.length) {
      console.error("FRESH FAILED: history does not match the migration directory.")
      return 1
    }
    console.log("FRESH OK")
    return 0
  } finally {
    await prisma2.$disconnect()
  }
}

function parseDiffScript(sql) {
  // returns list of statements with the object they touch
  return sql
    .split(/\r?\n(?=-- )/)
    .map((s) => s.trim())
    .filter((s) => s && !/^-- This is an empty migration\./.test(s))
}

async function cmdDiff() {
  const result = runPrisma(["migrate", "diff", "--from-url", process.env.DATABASE_URL, "--to-schema-datamodel", "prisma/schema.prisma", "--script"], {
    env: sanitizedEnv(),
    quiet: true,
  })
  if (result.status !== 0) {
    console.error(result.stderr || result.stdout)
    return 1
  }
  const statements = parseDiffScript(result.stdout)
  const unexpected = statements.filter((s) => !ALLOWED_DIFF_OBJECTS.some((o) => new RegExp(`"${o}"|"${o}_`).test(s)))
  const allowed = statements.length - unexpected.length
  console.log(`diff statements=${statements.length} allow-listed=${allowed} unexpected=${unexpected.length}`)
  for (const s of unexpected) console.error(s.split(/\r?\n/).slice(0, 4).join("\n") + "\n")
  if (unexpected.length) {
    console.error("DIFF FAILED: schema.prisma and the database differ beyond the allow-list.")
    return 1
  }
  console.log(`DIFF OK (allow-list: ${ALLOWED_DIFF_OBJECTS.join(", ")})`)
  return 0
}

async function cmdChecksums() {
  const prisma = client()
  try {
    const rows = (await migrationRows(prisma)).filter((r) => r.finished && !r.rolledBack)
    let mismatches = 0
    let compared = 0
    for (const r of rows) {
      const file = path.join(MIGRATIONS_DIR, r.name, "migration.sql")
      if (!fs.existsSync(file)) {
        console.error(`MISSING FILE for applied migration ${r.name}`)
        mismatches += 1
        continue
      }
      compared += 1
      if (sha256File(file) !== r.checksum) {
        console.error(`CHECKSUM MISMATCH ${r.name}`)
        mismatches += 1
      }
    }
    console.log(`checksums compared=${compared} mismatches=${mismatches}`)
    if (mismatches) {
      console.error("CHECKSUMS FAILED")
      return 1
    }
    console.log("CHECKSUMS OK")
    return 0
  } finally {
    await prisma.$disconnect()
  }
}

async function cmdSnapshot() {
  const out = arg("out")
  if (!out || out === true) {
    console.error("--out <file> is required")
    return 2
  }
  const prisma = client()
  try {
    const snapshot = { database: info.db, takenAt: new Date().toISOString(), tables: await tableSnapshot(prisma), migrations: await migrationRows(prisma) }
    fs.writeFileSync(out, JSON.stringify(snapshot, null, 2))
    const total = Object.values(snapshot.tables).reduce((a, t) => a + t.rows, 0)
    console.log(`snapshot written: tables=${Object.keys(snapshot.tables).length} rows=${total} migrations=${snapshot.migrations.length}`)
    return 0
  } finally {
    await prisma.$disconnect()
  }
}

async function cmdCompare() {
  const before = JSON.parse(fs.readFileSync(arg("before"), "utf8"))
  const after = JSON.parse(fs.readFileSync(arg("after"), "utf8"))
  const problems = []
  for (const [t, b] of Object.entries(before.tables)) {
    const a = after.tables[t]
    if (!a) problems.push(`table lost: ${t}`)
    else if (a.rows !== b.rows || a.idHash !== b.idHash) problems.push(`data changed: ${t} (${b.rows} -> ${a.rows} rows, id hash ${a.idHash === b.idHash ? "same" : "DIFFERENT"})`)
    else if (b.contentHash !== undefined && a.contentHash !== b.contentHash) problems.push(`row values changed: ${t} (same rows and ids, but business field values differ)`)
  }
  if (!arg("allow-new-tables")) {
    for (const t of Object.keys(after.tables)) if (!before.tables[t]) problems.push(`unexpected new table: ${t}`)
  }
  for (const m of before.migrations) {
    const a = after.migrations.find((x) => x.name === m.name)
    if (!a) problems.push(`migration row lost: ${m.name}`)
    else if (a.checksum !== m.checksum) problems.push(`migration checksum changed: ${m.name}`)
    else if (a.finished !== m.finished || a.rolledBack !== m.rolledBack) problems.push(`migration state changed: ${m.name}`)
  }
  const added = after.migrations.filter((m) => !before.migrations.some((x) => x.name === m.name)).map((m) => m.name)
  console.log(`tables before=${Object.keys(before.tables).length} after=${Object.keys(after.tables).length}; migration rows before=${before.migrations.length} after=${after.migrations.length}`)
  if (added.length) console.log(`newly recorded migrations: ${added.join(", ")}`)
  if (problems.length) {
    for (const p of problems) console.error(p)
    console.error("COMPARE FAILED")
    return 1
  }
  console.log("COMPARE OK (all pre-existing rows, ids, field values, migration rows and checksums unchanged)")
  return 0
}

async function cmdForget() {
  const names = String(arg("names") || "").split(",").map((s) => s.trim()).filter(Boolean)
  if (!names.length || names.some((n) => !n.includes("nmes2_"))) {
    console.error("REFUSED: --names must be a comma list of nmes2_ repair migrations only.")
    return 2
  }
  const prisma = client()
  try {
    for (const n of names) await prisma.$executeRawUnsafe(`DELETE FROM "_prisma_migrations" WHERE migration_name = $1`, n)
    console.log(`forgot ${names.length} migration row(s) (test database "${info.db}")`)
    return 0
  } finally {
    await prisma.$disconnect()
  }
}

async function cmdState() {
  const prisma = client()
  try {
    const rows = await migrationRows(prisma)
    console.log(`rows=${rows.length} finished=${rows.filter((r) => r.finished && !r.rolledBack).length} failed=${rows.filter((r) => !r.finished).length} rolledBack=${rows.filter((r) => r.rolledBack).length}`)
    for (const r of rows.filter((x) => !x.finished || x.rolledBack)) console.log(`  not-ok: ${r.name} finished=${r.finished} rolledBack=${r.rolledBack}`)
    return 0
  } finally {
    await prisma.$disconnect()
  }
}

const commands = { fresh: cmdFresh, diff: cmdDiff, checksums: cmdChecksums, snapshot: cmdSnapshot, compare: cmdCompare, forget: cmdForget, state: cmdState }
const name = process.argv[2]
if (!commands[name]) {
  console.error(`usage: node scripts/db/verify-migrations.js <${Object.keys(commands).join("|")}> [options]`)
  process.exit(2)
}
console.log(`[verify] ${name} -> local test database "${info.db}" (${info.host}:${info.port})`)
commands[name]().then(
  (code) => process.exit(code),
  (error) => {
    console.error(redact(error && error.message ? error.message : String(error)))
    process.exit(3)
  },
)
