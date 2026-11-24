/**
 * Runs the project-local Prisma CLI (no npx lookup), captures output and redacts connection strings.
 * Shared by scripts/db-migrate.js, scripts/db-baseline.js, scripts/prisma-guarded.js and scripts/db/verify-migrations.js.
 */
const { spawnSync } = require("node:child_process")
const { existsSync } = require("node:fs")
const { dirname, join } = require("node:path")

function resolvePrismaCli() {
  const pkg = require.resolve("prisma/package.json")
  const cli = join(dirname(pkg), "build", "index.js")
  if (!existsSync(cli)) {
    throw new Error("Local Prisma CLI was not found. Run `npm ci` first.")
  }
  return cli
}

/** Remove credentials from any text: URLs with user:password and the literal values of DB env vars. */
function redact(text, env = process.env) {
  let out = String(text ?? "").replace(/(postgres(?:ql)?:\/\/)([^@\s/]*)@/gi, "$1<redacted>@")
  for (const key of ["DATABASE_URL", "DIRECT_URL", "SHADOW_DATABASE_URL"]) {
    const value = env[key]
    if (value) out = out.split(value).join("<redacted-url>")
  }
  const password = env.PGPASSWORD
  if (password) out = out.split(password).join("<redacted>")
  return out
}

/**
 * @param {string[]} args prisma arguments, e.g. ["migrate", "deploy"]
 * @param {{ env?: Record<string,string|undefined>, cwd?: string, quiet?: boolean }} [options]
 */
function runPrisma(args, options = {}) {
  const env = options.env ?? process.env
  const result = spawnSync(process.execPath, [resolvePrismaCli(), ...args], {
    cwd: options.cwd ?? process.cwd(),
    env,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    maxBuffer: 64 * 1024 * 1024,
  })
  const stdout = redact(result.stdout, env)
  const stderr = redact(result.stderr, env)
  if (!options.quiet) {
    if (stdout) process.stdout.write(stdout.endsWith("\n") ? stdout : stdout + "\n")
    if (stderr) process.stderr.write(stderr.endsWith("\n") ? stderr : stderr + "\n")
  }
  return { status: result.status ?? 1, stdout, stderr, error: result.error ? redact(result.error.message, env) : null }
}

module.exports = { runPrisma, redact, resolvePrismaCli }
