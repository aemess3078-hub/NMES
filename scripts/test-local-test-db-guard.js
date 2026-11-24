/* Unit test for scripts/helpers/local-test-db-guard.js (no database connection is made). */
const { evaluateLocalTestDb, assertLocalTestDb, mask } = require("./helpers/local-test-db-guard")

let failed = 0
let passed = 0
function check(name, cond) {
  if (cond) passed += 1
  else {
    failed += 1
    console.error(`FAIL ${name}`)
  }
}

const OK = "postgresql://tester:s3cret@127.0.0.1:54329/nmes_v2_fresh_test?schema=public"
const base = { NMES_TEST_DB_CONFIRM: "YES_LOCAL_TEST_DB", DATABASE_URL: OK, DIRECT_URL: OK }
const bad = (over) => evaluateLocalTestDb({ ...base, ...over })

// allowed
check("A1 local 127.0.0.1 *_test", evaluateLocalTestDb(base).ok)
check("A2 localhost", evaluateLocalTestDb({ ...base, DATABASE_URL: OK.replace("127.0.0.1", "localhost"), DIRECT_URL: OK.replace("127.0.0.1", "localhost") }).ok)
check("A3 DIRECT_URL unset is fine", evaluateLocalTestDb({ NMES_TEST_DB_CONFIRM: "YES_LOCAL_TEST_DB", DATABASE_URL: OK }).ok)
check("A4 info has db name", evaluateLocalTestDb(base).info.db === "nmes_v2_fresh_test")

// refused
check("R1 no confirm flag", !bad({ NMES_TEST_DB_CONFIRM: undefined }).ok)
check("R2 wrong confirm value", !bad({ NMES_TEST_DB_CONFIRM: "yes" }).ok)
check("R3 missing DATABASE_URL", !bad({ DATABASE_URL: undefined }).ok)
check("R4 remote host", !bad({ DATABASE_URL: OK.replace("127.0.0.1", "db.example.com"), DIRECT_URL: undefined }).ok)
check("R5 supabase pooler", !bad({ DATABASE_URL: "postgresql://u:p@aws-0-ap-northeast-2.pooler.supabase.com:6543/postgres_test", DIRECT_URL: undefined }).ok)
check("R6 db name without _test", !bad({ DATABASE_URL: OK.replace("nmes_v2_fresh_test", "nmes_v2_fresh"), DIRECT_URL: undefined }).ok)
check("R7 host override param", !bad({ DATABASE_URL: OK + "&host=prod.example.com", DIRECT_URL: undefined }).ok)
check("R8 hostaddr override param", !bad({ DATABASE_URL: OK + "&hostaddr=10.0.0.5", DIRECT_URL: undefined }).ok)
check("R9 DIRECT_URL remote", !bad({ DIRECT_URL: "postgresql://u:p@db.example.com:5432/nmes_v2_fresh_test" }).ok)
check("R10 DIRECT_URL other db", !bad({ DIRECT_URL: OK.replace("nmes_v2_fresh_test", "nmes_v2_upgrade_test") }).ok)
check("R11 not a URL", !bad({ DATABASE_URL: "not a url", DIRECT_URL: undefined }).ok)
check("R12 wrong protocol", !bad({ DATABASE_URL: "mysql://u:p@127.0.0.1:3306/x_test", DIRECT_URL: undefined }).ok)
check("R13 prod-looking name with _test suffix on remote host", !bad({ DATABASE_URL: "postgresql://u:p@prod-db.internal:5432/mes_test", DIRECT_URL: undefined }).ok)

// credentials never printed
let message = ""
try {
  assertLocalTestDb({ ...base, DATABASE_URL: "postgresql://admin:TopSecret99@db.example.com:5432/prod", DIRECT_URL: undefined })
} catch (error) {
  message = String(error.message)
}
check("S1 guard throws", message.length > 0)
check("S2 password not in message", !message.includes("TopSecret99") && !message.includes("admin:"))
check("S3 mask() hides user:password", !mask("postgresql://admin:TopSecret99@h/db").includes("TopSecret99"))

console.log(`test-local-test-db-guard: ${passed} passed, ${failed} failed`)
process.exit(failed === 0 ? 0 : 1)
