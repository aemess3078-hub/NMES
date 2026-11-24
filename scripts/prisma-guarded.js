#!/usr/bin/env node
/**
 * Wrapper for Prisma commands that can change schema/data directly (`db push`, `migrate dev`).
 * They are allowed ONLY against a local *_test database (see scripts/helpers/local-test-db-guard.js).
 * For shared/production databases use `npm run db:deploy` (applies reviewed migration files only).
 *
 * usage: node scripts/prisma-guarded.js <prisma args...>      e.g.  node scripts/prisma-guarded.js db push
 */
const { assertLocalTestDbOrExit } = require("./helpers/local-test-db-guard")
const { runPrisma } = require("./helpers/prisma-run")

const args = process.argv.slice(2)
if (args.length === 0) {
  console.error("usage: node scripts/prisma-guarded.js <prisma args...>")
  process.exit(2)
}
if (/(^|\s)reset(\s|$)/.test(args.join(" "))) {
  console.error("`prisma migrate reset` is blocked by this wrapper. Recreate the local test database instead.")
  process.exit(2)
}

const info = assertLocalTestDbOrExit()
console.error(`[guarded] prisma ${args.join(" ")}  ->  local test database "${info.db}" (${info.host}:${info.port})`)
const result = runPrisma(args)
process.exit(result.status)
