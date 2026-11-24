#!/usr/bin/env node
/**
 * Applies pending Prisma migrations (`prisma migrate deploy`) and STOPS on any failure.
 *
 * Behaviour (changed in NMES 2.0 Phase 0):
 *   - A failing migration is never "baselined". The previous version treated ANY non-zero exit as P3005 and ran
 *     `prisma migrate resolve --applied` for the first 20 migrations, which could record migrations that were never executed.
 *   - Prisma output is printed with connection strings redacted, followed by the name of the failed migration.
 *   - P3005 (database is not empty and has no migration history) is reported, but the baseline is NOT run automatically.
 *     Use the explicit, separate procedure instead:  npm run db:baseline   (dry-run by default).
 *   - `prisma migrate resolve` is never invoked from this script. Recovery from a failed migration is a manual,
 *     reviewed step (see docs/NMES2-PHASE0-MIGRATION.md).
 *
 * Exit codes: 0 success, 1 failure (including P3005), 3 unexpected runner error.
 */
const { runPrisma } = require("./helpers/prisma-run")

function main() {
  console.log("> prisma migrate deploy")
  let result
  try {
    result = runPrisma(["migrate", "deploy"])
  } catch (error) {
    console.error(`db:deploy could not start Prisma: ${error.message}`)
    return 3
  }
  if (result.error) {
    console.error(`db:deploy could not start Prisma: ${result.error}`)
    return 3
  }
  if (result.status === 0) return 0

  const output = `${result.stdout}\n${result.stderr}`
  const failed = /Migration name:\s*(\S+)/.exec(output)?.[1]
  const code = /\b(P\d{4})\b/.exec(output)?.[1]

  console.error("")
  console.error("db:deploy FAILED — no baseline or resolve was performed. Nothing was marked as applied.")
  if (code) console.error(`  Prisma error code : ${code}`)
  if (failed) console.error(`  Failed migration  : ${failed}`)

  if (code === "P3005") {
    console.error("  Cause             : the database is not empty but has no migration history (_prisma_migrations).")
    console.error("  Next step         : do NOT guess. Review `npm run db:baseline` (dry-run) and run it explicitly only for")
    console.error("                      a database whose schema is known to match the legacy migrations.")
  } else if (code === "P3009" || code === "P3018" || failed) {
    console.error("  Next step         : read the error above, fix the cause in a NEW migration (never edit an applied one),")
    console.error("                      then recover with the reviewed procedure in docs/NMES2-PHASE0-MIGRATION.md.")
  }
  return 1
}

process.exit(main())
