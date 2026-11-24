#!/usr/bin/env node
/**
 * EXPLICIT baseline procedure for the P3005 situation: the database already has the legacy schema but no migration
 * history (_prisma_migrations missing or empty). Marks the first 20 legacy migrations as applied WITHOUT running them.
 *
 * This is the same list the old automatic fallback in scripts/db-migrate.js used. It is now a separate, deliberate step:
 *   npm run db:baseline                                            dry-run (default): checks and prints, changes nothing
 *   npm run db:baseline -- --apply --confirm-database=<db name>    performs `prisma migrate resolve --applied` x20
 *
 * Refuses to run when:
 *   - _prisma_migrations already contains any row (this is not a P3005 situation; never use it to bypass a failure)
 *   - the public schema has no tables (use `npm run db:deploy` on an empty database instead)
 *   - --confirm-database does not equal the connected database name
 * It stops at the first failing `resolve` (no "already resolved, skipping").
 * Credentials are never printed.
 */
const { runPrisma, redact } = require("./helpers/prisma-run")

const LEGACY_BASELINE = [
  "20260326000001_init_mes_core",
  "20260326132253_phase2a_plan_code_permission",
  "20260327010732_phase2c_feature_engine",
  "20260327094242_phase2d_equipment_integration",
  "20260327231739_phase2d_sales_shipment",
  "20260327233520_phase2d_purchase",
  "20260328000308_phase2d_ai_usage",
  "20260328012355_phase2d_quotation",
  "20260328014057_phase2d_costing",
  "20260328021858_phase2d_ecn",
  "20260328060000_add_inventory_balance_unique",
  "20260328061000_fix_inventory_balance_constraint",
  "20260328070000_add_warehouse_zone",
  "20260328090000_refactor_routing_item_separation",
  "20260328120951_add_inventory_transaction_note",
  "20260328150000_inventory_balance_to_warehouse",
  "20260519000000_add_auth_tables",
  "20260520000000_fix_inventory_balance_lot_unique",
  "20260520000001_add_tag_current_value",
  "20260521000000_medical_traceability",
]

function arg(name) {
  const hit = process.argv.find((a) => a === `--${name}` || a.startsWith(`--${name}=`))
  if (!hit) return undefined
  return hit.includes("=") ? hit.slice(hit.indexOf("=") + 1) : true
}

async function main() {
  const url = process.env.DATABASE_URL
  if (!url) {
    console.error("DATABASE_URL is not set.")
    return 1
  }
  const { PrismaClient } = require("@prisma/client")
  const prisma = new PrismaClient({ datasourceUrl: url })
  try {
    const [{ db }] = await prisma.$queryRaw`SELECT current_database() AS db`
    const [{ tables }] = await prisma.$queryRaw`SELECT count(*)::int AS tables FROM information_schema.tables WHERE table_schema = current_schema() AND table_name <> '_prisma_migrations'`
    const [{ has_hist }] = await prisma.$queryRaw`SELECT (to_regclass('"_prisma_migrations"') IS NOT NULL) AS has_hist`
    let rows = 0
    if (has_hist) rows = Number((await prisma.$queryRawUnsafe(`SELECT count(*)::int AS n FROM "_prisma_migrations"`))[0].n)

    console.log(`Connected database: ${db}`)
    console.log(`Tables in schema  : ${tables}`)
    console.log(`Migration history : ${has_hist ? `${rows} row(s)` : "table missing"}`)

    if (rows > 0) {
      console.error("REFUSED: _prisma_migrations already has rows. This is not a P3005 situation; baseline is not a way around a failed migration.")
      return 1
    }
    if (tables === 0) {
      console.error("REFUSED: the database has no tables. Run `npm run db:deploy` on an empty database instead.")
      return 1
    }

    console.log(`\nWould mark ${LEGACY_BASELINE.length} migrations as applied (without executing them):`)
    for (const name of LEGACY_BASELINE) console.log(`  - ${name}`)

    if (!arg("apply")) {
      console.log("\nDRY-RUN: nothing was changed. To apply: npm run db:baseline -- --apply --confirm-database=" + db)
      return 0
    }
    if (arg("confirm-database") !== db) {
      console.error(`REFUSED: --confirm-database must equal the connected database name (${db}).`)
      return 1
    }

    for (const name of LEGACY_BASELINE) {
      const result = runPrisma(["migrate", "resolve", "--applied", name], { quiet: true })
      if (result.status !== 0) {
        console.error(`STOPPED: resolve failed for ${name}.`)
        console.error(redact(result.stderr || result.stdout))
        return 1
      }
      console.log(`  resolved: ${name}`)
    }
    console.log("\nBaseline recorded. Next: npm run db:deploy")
    return 0
  } finally {
    await prisma.$disconnect()
  }
}

main().then(
  (code) => process.exit(code),
  (error) => {
    console.error(redact(error && error.message ? error.message : String(error)))
    process.exit(3)
  },
)
