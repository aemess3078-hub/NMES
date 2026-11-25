/**
 * D-04 교정성적서 첨부 — 기존 첨부 구조(Attachment + 업로드 API + 비공개 저장소)를 사용한다. (로컬 *_test DB 전용)
 *
 * 실제 Supabase 에는 접속하지 않는다. 이 테스트가 127.0.0.1 에 저장소 API 흉내용 HTTP 서버를 띄우고
 * 저장소 환경변수를 그 주소로 지정한다(테스트 프로세스 안에서만 유효).
 */
import assert from "node:assert/strict"
import http from "node:http"
import type { AddressInfo } from "node:net"
import { cleanupHarness, loginAs, prisma, seedHarness } from "./helpers/action-test-harness"

const objects = new Map<string, Buffer>()
const storageLog: string[] = []
const server = http.createServer((req, res) => {
  const url = req.url ?? ""
  const chunks: Buffer[] = []
  req.on("data", (c) => chunks.push(c))
  req.on("end", () => {
    storageLog.push(`${req.method} ${url}`)
    if (req.method === "GET" && url.startsWith("/storage/v1/bucket/attachments")) { res.writeHead(200); res.end("{}"); return }
    const m = url.match(/^\/storage\/v1\/object\/(sign\/)?attachments\/(.+)$/)
    if (!m) { res.writeHead(404); res.end("{}"); return }
    const key = decodeURIComponent(m[2])
    if (req.method === "POST" && m[1]) { res.writeHead(200, { "content-type": "application/json" }); res.end(JSON.stringify({ signedURL: `/object/sign/attachments/${key}?token=t` })); return }
    if (req.method === "POST") { objects.set(key, Buffer.concat(chunks)); res.writeHead(200); res.end("{}"); return }
    if (req.method === "DELETE") { objects.delete(key); res.writeHead(200); res.end("{}"); return }
    res.writeHead(405); res.end("{}")
  })
})

let pass = 0
async function t(name: string, fn: () => Promise<void>) {
  try { await fn(); pass++; console.log(`PASS ${name}`) } catch (e) { console.error(`FAIL ${name}:`, e instanceof Error ? e.message || e.stack : e); process.exitCode = 1 }
}

async function main() {
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r))
  const port = (server.address() as AddressInfo).port
  process.env.NEXT_PUBLIC_SUPABASE_URL = `http://127.0.0.1:${port}`
  process.env.SUPABASE_SERVICE_ROLE_KEY = "local-mock-key"

  const { NextRequest } = require("next/server") as typeof import("next/server")
  const upload = require("../src/app/api/upload/attachment/route") as typeof import("../src/app/api/upload/attachment/route")
  const att = require("../src/lib/actions/attachment.actions") as typeof import("../src/lib/actions/attachment.actions")
  const ia = require("../src/lib/actions/instrument.actions") as typeof import("../src/lib/actions/instrument.actions")

  const H = await seedHarness("ic")
  loginAs(H.users.MANAGER)
  const created = await ia.createInstrument({ assetNo: "CERT-1", name: "마이크로미터", calibrationCycleMonths: 12, lastCalibratedOn: "2026-01-10" } as never)
  assert.ok(created.success, JSON.stringify(created))
  const instrumentId = created.success ? created.data.id : ""
  const sched = await ia.scheduleCalibration(instrumentId, "2026-12-20", "정기")
  assert.ok(sched.success, JSON.stringify(sched))
  const calibration = await prisma.instrumentCalibration.findFirstOrThrow({ where: { instrumentId, status: "SCHEDULED" } })

  const send = async (entityId: string, fileName = "성적서.pdf", body = "PDF-BYTES", entityType = "INSTRUMENT_CALIBRATION") => {
    const fd = new FormData()
    fd.set("file", new File([body], fileName, { type: "application/pdf" }))
    fd.set("entityType", entityType)
    fd.set("entityId", entityId)
    fd.set("description", "KOLAS 성적서")
    const res = await upload.POST(new NextRequest("http://localhost/api/upload/attachment", { method: "POST", body: fd }))
    return { status: res.status, json: (await res.json()) as { id?: string; error?: string } }
  }

  await t("C1 교정 기록에 성적서(PDF) 업로드 → 저장소 객체·Attachment 행·감사로그", async () => {
    const r = await send(calibration.id)
    assert.equal(r.status, 200, JSON.stringify(r.json))
    const row = await prisma.attachment.findFirstOrThrow({ where: { id: r.json.id! } })
    assert.equal(row.entityType, "INSTRUMENT_CALIBRATION")
    assert.equal(row.entityId, calibration.id)
    assert.ok(objects.has(row.storagePath))
    assert.equal(objects.get(row.storagePath)!.toString(), "PDF-BYTES")
    assert.equal(await prisma.auditLog.count({ where: { tenantId: H.tenantId, entityType: "Attachment", entityId: row.id, action: "CREATE" } }), 1)
  })
  await t("C2 목록·다운로드 링크(비공개 서명 URL)·표시 라벨", async () => {
    const rows = await att.getAttachments({ entityType: "INSTRUMENT_CALIBRATION", entityId: calibration.id })
    assert.equal(rows.length, 1)
    assert.equal(rows[0].fileName, "성적서.pdf")
    assert.match(rows[0].entityLabel ?? "", /CERT-1/)
    const dl = await att.getAttachmentDownloadUrl(rows[0].id)
    assert.match(dl.url, /sign\/attachments\//)
  })
  await t("C3 잘못된 요청 거부: 다른 테넌트/없는 교정 ID, 허용되지 않는 확장자, 크기 초과, 취소된 교정", async () => {
    assert.equal((await send("no-such-id")).status, 400)
    assert.equal((await send(calibration.id, "run.exe")).status, 400)
    const big = "x".repeat(21 * 1024 * 1024)
    assert.equal((await send(calibration.id, "big.pdf", big)).status, 400)
    const other = await prisma.tenant.create({ data: { id: `other-${H.suffix}`, code: `other-${H.suffix}`, name: "other" } })
    const foreign = await prisma.measuringInstrument.create({ data: { tenantId: other.id, assetNo: "F-1", name: "타 테넌트", calibrationCycleMonths: 12 } })
    const foreignCal = await prisma.instrumentCalibration.create({ data: { tenantId: other.id, instrumentId: foreign.id, status: "SCHEDULED", scheduledOn: new Date("2026-12-30") } })
    assert.equal((await send(foreignCal.id)).status, 400)
    await prisma.instrumentCalibration.delete({ where: { id: foreignCal.id } })
    await prisma.measuringInstrument.delete({ where: { id: foreign.id } })
    await prisma.tenant.delete({ where: { id: other.id } })
    const c2 = await ia.scheduleCalibration(instrumentId, "2027-01-15", "취소 대상")
    assert.ok(c2.success)
    const cancelRow = await prisma.instrumentCalibration.findFirstOrThrow({ where: { instrumentId, scheduledOn: new Date("2027-01-15") } })
    await ia.cancelScheduledCalibration(cancelRow.id, "일정 변경")
    assert.equal((await send(cancelRow.id)).status, 400)
    assert.equal(await prisma.attachment.count({ where: { tenantId: H.tenantId, entityType: "INSTRUMENT_CALIBRATION" } }), 1, "거부된 요청은 행을 만들지 않는다")
  })
  await t("C4 권한: VIEWER 는 업로드 불가(403)·읽기 가능, OPERATOR 는 INSTRUMENT_CALIBRATION CREATE 권한이 없으면 업로드 불가", async () => {
    loginAs(H.users.VIEWER)
    assert.equal((await send(calibration.id)).status, 403)
    const rows = await att.getAttachments({ entityType: "INSTRUMENT_CALIBRATION", entityId: calibration.id })
    assert.equal(rows.length, 1)
    loginAs(H.users.OPERATOR)
    assert.notEqual((await send(calibration.id)).status, 200)
    loginAs(H.users.MANAGER)
  })
  await t("C5 교정 완료 후 성적서 삭제는 막히고(증빙 보존), 완료 전에는 삭제되며 저장소 객체도 지워진다", async () => {
    const extra = await send(calibration.id, "잘못올림.pdf", "WRONG")
    assert.equal(extra.status, 200)
    const extraRow = await prisma.attachment.findFirstOrThrow({ where: { id: extra.json.id! } })
    // 스케줄 상태(완료 전)에서는 삭제 가능 — 단, DELETE 권한 필요(MANAGER 는 INSTRUMENT_CALIBRATION DELETE 없음 → 개발자/관리자로 전환)
    loginAs(H.users.ADMIN)
    const del = await att.deleteAttachment(extraRow.id)
    assert.equal(del.ok, true, JSON.stringify(del))
    assert.equal(objects.has(extraRow.storagePath), false)
    loginAs(H.users.MANAGER)
    const rec = await ia.recordCalibrationResult(instrumentId, { calibrationId: calibration.id, calibratedOn: "2026-11-20", result: "PASS", agency: "KOLAS", certificateNo: "C-1", performedBy: "교정사" })
    assert.ok(rec.success, JSON.stringify(rec))
    const keep = await prisma.attachment.findFirstOrThrow({ where: { entityId: calibration.id } })
    loginAs(H.users.ADMIN)
    const blocked = await att.deleteAttachment(keep.id)
    assert.equal(blocked.ok, false)
    assert.match(blocked.error ?? "", /완료된 교정/)
    assert.equal(objects.has(keep.storagePath), true)
  })
  await t("C6 첨부 목록 화면용 유형 목록에 새 유형이 포함되고 라벨이 한글이다", async () => {
    const h = require("../src/lib/actions/attachment.helpers") as typeof import("../src/lib/actions/attachment.helpers")
    assert.ok(h.ATTACHMENT_ENTITY_TYPES.includes("INSTRUMENT_CALIBRATION" as never))
    assert.equal(h.getAttachmentEntityTypeLabel("INSTRUMENT_CALIBRATION"), "계측기 교정성적서")
    assert.equal(h.getAttachmentPermissionResource("INSTRUMENT_CALIBRATION"), "INSTRUMENT_CALIBRATION")
  })

  await prisma.attachment.deleteMany({ where: { tenantId: H.tenantId } })
  await prisma.instrumentStatusHistory.deleteMany({ where: { tenantId: H.tenantId } })
  await prisma.instrumentCalibration.deleteMany({ where: { tenantId: H.tenantId } })
  await prisma.measuringInstrument.deleteMany({ where: { tenantId: H.tenantId } })
  await cleanupHarness(H)
  await prisma.$disconnect()
  server.close()
  console.log(`\n${pass} passed (storage calls: ${storageLog.length}, all to 127.0.0.1)`)
}
main().catch((e) => { console.error(e); server.close(); process.exit(1) })
