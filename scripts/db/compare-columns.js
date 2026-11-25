#!/usr/bin/env node
/**
 * 업그레이드 전후 "기존 컬럼" 값 비교 (로컬 테스트 DB 전용).
 *   node scripts/db/compare-columns.js capture --out <file>      기존(업그레이드 전) 모든 테이블의 컬럼 목록 + 컬럼별 행 해시를 저장
 *   node scripts/db/compare-columns.js compare --before <file>   업그레이드 후 DB 에서 같은 컬럼만으로 다시 해시해 비교
 *
 * verify-migrations.js 의 snapshot/compare 는 행 전체 해시라서 기존 테이블에 새 컬럼(예: Item.safetyStock)이 생기면 "값이 바뀜"으로 보인다.
 * 이 도구는 업그레이드 전에 있던 컬럼만 골라 비교하므로, 새 컬럼 추가는 허용하되 **기존 컬럼 값·행 수·ID 가 하나라도 달라지면 실패**한다.
 */
const fs = require("node:fs")
const crypto = require("node:crypto")
const { assertLocalTestDbOrExit } = require("../helpers/local-test-db-guard")
assertLocalTestDbOrExit()
const { PrismaClient } = require("@prisma/client")

const cmd = process.argv[2]
const arg = (n) => { const i = process.argv.indexOf(`--${n}`); return i >= 0 ? process.argv[i + 1] : undefined }
const q = (s) => `"${String(s).replace(/"/g, '""')}"`

async function main() {
  const prisma = new PrismaClient()
  try {
    const tables = (await prisma.$queryRawUnsafe(`SELECT table_name FROM information_schema.tables WHERE table_schema='public' AND table_type='BASE TABLE' AND table_name <> '_prisma_migrations' ORDER BY 1`)).map((r) => r.table_name)
    if (cmd === "capture") {
      const out = {}
      for (const t of tables) {
        const cols = (await prisma.$queryRawUnsafe(`SELECT column_name FROM information_schema.columns WHERE table_schema='public' AND table_name=$1 ORDER BY ordinal_position`, t)).map((r) => r.column_name)
        out[t] = { cols, ...(await hashTable(prisma, t, cols)) }
      }
      fs.writeFileSync(arg("out"), JSON.stringify(out))
      console.log(`captured tables=${tables.length} rows=${Object.values(out).reduce((s, x) => s + x.rows, 0)}`)
      return
    }
    if (cmd === "compare") {
      const before = JSON.parse(fs.readFileSync(arg("before"), "utf8"))
      let bad = 0
      let checkedRows = 0
      for (const [t, b] of Object.entries(before)) {
        if (!tables.includes(t)) { console.error(`TABLE LOST: ${t}`); bad++; continue }
        const after = await hashTable(prisma, t, b.cols)
        checkedRows += b.rows
        if (after.rows !== b.rows || after.hash !== b.hash) { console.error(`CHANGED: ${t} rows ${b.rows}->${after.rows}${after.hash !== b.hash ? " (existing column values differ)" : ""}`); bad++ }
      }
      const newTables = tables.filter((t) => !before[t])
      console.log(`compared tables=${Object.keys(before).length} rows=${checkedRows} new tables=${newTables.length}`)
      console.log(bad === 0 ? "EXISTING COLUMNS UNCHANGED" : `COMPARE FAILED (${bad})`)
      process.exitCode = bad === 0 ? 0 : 1
      return
    }
    console.error("usage: capture --out f | compare --before f")
    process.exitCode = 2
  } finally {
    await prisma.$disconnect()
  }
}

async function hashTable(prisma, table, cols) {
  const list = cols.map(q).join(", ")
  const rows = await prisma.$queryRawUnsafe(`SELECT md5(COALESCE(string_agg(t::text, '|' ORDER BY t::text), '')) AS h, count(*)::int AS n FROM (SELECT ${list} FROM ${q(table)}) t`)
  return { rows: rows[0].n, hash: rows[0].h }
}

main().catch((e) => { console.error(e.message); process.exit(1) })
