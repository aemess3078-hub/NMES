"use client"

import { ReasonDialog } from "@/components/common/reason-dialog"
import { AttachmentSection } from "@/components/common/attachments/attachment-section"
import { useMemo, useState, useTransition } from "react"
import { useRouter } from "next/navigation"
import { FileSpreadsheet, Plus, Search } from "lucide-react"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog"
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select"
import { BulkImportDialog, type BulkImportResult, type BulkPreview, type BulkPreviewDoc } from "@/components/common/bulk-import-dialog"
import { downloadSafeExcel } from "@/lib/excel/safe-export"
import type { ActionResult } from "@/lib/errors/action-result"
import {
  cancelScheduledCalibration, changeInstrumentStatus, createInstrument, exportInstruments, getInstrumentDetail, importInstruments,
  previewInstrumentImport, recordCalibrationResult, scheduleCalibration, updateInstrument,
  type InstrumentDetail, type InstrumentInput, type InstrumentRow,
} from "@/lib/actions/instrument.actions"

const STATUS_LABEL = { ACTIVE: "사용중", SUSPENDED: "사용중지", DISPOSED: "폐기" } as const
const RESULT_LABEL = { PASS: "합격", FAIL: "불합격", CONDITIONAL: "조건부 합격" } as const
const CAL_STATUS_LABEL = { SCHEDULED: "예정", COMPLETED: "완료", CANCELLED: "취소" } as const

function DueBadge({ row }: { row: InstrumentRow }) {
  if (row.status !== "ACTIVE") return <Badge variant="outline" className="text-[13px]">{STATUS_LABEL[row.status]}</Badge>
  if (row.dueStatus === "OVERDUE") return <Badge className="bg-red-100 text-[13px] text-red-700">기한 초과 {Math.abs(row.daysToDue ?? 0)}일</Badge>
  if (row.dueStatus === "DUE_SOON") return <Badge className="bg-amber-100 text-[13px] text-amber-800">임박 D-{row.daysToDue}</Badge>
  if (row.dueStatus === "OK") return <Badge className="bg-emerald-100 text-[13px] text-emerald-700">정상</Badge>
  return <Badge variant="outline" className="text-[13px]">교정일 미설정</Badge>
}

const EMPTY: InstrumentInput = { assetNo: "", name: "", modelName: "", manufacturer: "", serialNo: "", measurementRange: "", accuracy: "", location: "", department: "", custodianName: "", calibrationCycleMonths: "", lastCalibratedOn: "", note: "" }

const TEMPLATE_HEADER = ["관리번호 *", "계측기명 *", "모델명", "제조사", "제조번호", "측정범위", "정밀도", "사용위치", "사용부서", "담당자", "교정주기(개월)", "최근교정일", "차기교정예정일", "비고"]

async function downloadTemplate() {
  const XLSX = await import("xlsx")
  const wb = XLSX.utils.book_new()
  const ws = XLSX.utils.aoa_to_sheet([TEMPLATE_HEADER, ["CAL-001", "버니어 캘리퍼스", "CD-15", "미투토요", "SN-001", "0~150mm", "±0.02mm", "검사실", "품질", "김검사", 12, "2026-06-30", "", ""]])
  ws["!cols"] = TEMPLATE_HEADER.map(() => ({ wch: 16 }))
  XLSX.utils.book_append_sheet(wb, ws, "계측기")
  const guide = XLSX.utils.aoa_to_sheet([
    ["항목", "필수", "설명"],
    ["관리번호", "필수", "계측기 고유 번호. 이미 등록된 번호·파일 안 중복은 오류입니다."],
    ["계측기명", "필수", ""],
    ["교정주기(개월)", "선택", "1~120 의 정수. 최근교정일이 있으면 차기교정예정일을 자동 계산합니다."],
    ["최근교정일 / 차기교정예정일", "선택", "YYYY-MM-DD"],
    ["등록 방식", "", "마스터 데이터이므로 한 줄이라도 오류가 있으면 전체가 등록되지 않습니다. 같은 파일을 다시 올리면 중복 등록하지 않고 이미 등록으로 표시합니다."],
    ["한도", "", "한 번에 500행·2MB 이하."],
  ])
  guide["!cols"] = [{ wch: 24 }, { wch: 8 }, { wch: 90 }]
  XLSX.utils.book_append_sheet(wb, guide, "작성 안내")
  XLSX.writeFile(wb, "계측기_일괄등록_양식.xlsx")
}

type ImportDoc = BulkPreviewDoc & { name: string }
async function previewAdapter(rows: Record<string, unknown>[]): Promise<ActionResult<BulkPreview<ImportDoc>>> {
  const r = await previewInstrumentImport(rows)
  if (!r.success) return r
  const all = r.data.alreadyImported
  const docs: ImportDoc[] = r.data.rows.map((x) => ({
    documentKey: x.assetNo || `${x.rowNum}행`, name: x.name, issues: x.issues,
    status: x.status === "NEW" ? "VALID" : x.status === "EXISTING" && all ? "DUPLICATE" : "INVALID",
  }))
  return { success: true, data: { docs, fileIssues: [], summary: { total: docs.length, valid: docs.filter((d) => d.status === "VALID").length, invalid: docs.filter((d) => d.status === "INVALID").length, duplicate: docs.filter((d) => d.status === "DUPLICATE").length, rowCount: docs.length } } }
}
async function importAdapter(input: { rows: Record<string, unknown>[] }): Promise<ActionResult<BulkImportResult>> {
  const r = await importInstruments({ rows: input.rows })
  if (!r.success) return r
  return {
    success: true,
    data: r.data.alreadyImported
      ? { outcomes: [{ documentKey: "계측기 파일", status: "SKIPPED_DUPLICATE", message: "이미 등록된 파일입니다." }], created: 0, skipped: 1, failed: 0 }
      : { outcomes: [{ documentKey: "계측기 파일", status: "CREATED", orderNo: `${r.data.created}건` }], created: 1, skipped: 0, failed: 0 },
  }
}

export function InstrumentClient({ initialRows, role }: { initialRows: InstrumentRow[]; role: string }) {
  const router = useRouter()
  const rows = initialRows
  const [q, setQ] = useState("")
  const [status, setStatus] = useState<string>("ALL")
  const [due, setDue] = useState<string>("ALL")
  const [formOpen, setFormOpen] = useState<null | { id?: string; values: InstrumentInput }>(null)
  const [detail, setDetail] = useState<InstrumentDetail | null>(null)
  const [importOpen, setImportOpen] = useState(false)
  const [message, setMessage] = useState<string | null>(null)
  const [pending, start] = useTransition()
  const canWrite = role === "OWNER" || role === "ADMIN" || role === "MANAGER"

  const filtered = useMemo(() => {
    const kw = q.trim().toLowerCase()
    return rows.filter((r) => (status === "ALL" || r.status === status) && (due === "ALL" || r.dueStatus === due) && (!kw || [r.assetNo, r.name, r.modelName, r.manufacturer, r.serialNo, r.location, r.department, r.custodianName].some((v) => (v ?? "").toLowerCase().includes(kw))))
  }, [rows, q, status, due])
  const counts = useMemo(() => ({ overdue: rows.filter((r) => r.dueStatus === "OVERDUE").length, soon: rows.filter((r) => r.dueStatus === "DUE_SOON").length }), [rows])

  async function openDetail(id: string) {
    setDetail(await getInstrumentDetail(id))
  }
  function save() {
    if (!formOpen) return
    setMessage(null)
    start(async () => {
      const r = formOpen.id ? await updateInstrument(formOpen.id, formOpen.values) : await createInstrument(formOpen.values)
      if (!r.success) return setMessage(r.error)
      setFormOpen(null)
      router.refresh()
    })
  }
  async function download() {
    const r = await exportInstruments()
    if (!r.success) return setMessage(r.error)
    await downloadSafeExcel({
      filename: "계측기_대장.xlsx", sheetName: "계측기",
      header: ["관리번호", "계측기명", "모델명", "제조사", "제조번호", "측정범위", "정밀도", "사용위치", "사용부서", "담당자", "상태", "교정주기(개월)", "최근교정일", "차기교정예정일", "교정기한", "비고"],
      rows: r.data.rows.map((x) => [x.assetNo, x.name, x.modelName ?? "", x.manufacturer ?? "", x.serialNo ?? "", x.measurementRange ?? "", x.accuracy ?? "", x.location ?? "", x.department ?? "", x.custodianName ?? "", STATUS_LABEL[x.status], x.calibrationCycleMonths, x.lastCalibratedOn ?? "", x.nextDueOn ?? "", x.status !== "ACTIVE" ? "-" : x.dueStatus === "OVERDUE" ? "기한 초과" : x.dueStatus === "DUE_SOON" ? "임박" : x.dueStatus === "OK" ? "정상" : "미설정", x.note ?? ""]),
      numericColumns: [11], numberFormat: "0",
      scope: [["내려받은 범위", "전체 계측기(폐기·사용중지 포함)"], ["행 수", r.data.rows.length]],
    })
  }

  const set = (k: keyof InstrumentInput, v: string) => setFormOpen((f) => (f ? { ...f, values: { ...f.values, [k]: v } } : f))

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center gap-3">
        <div className="relative">
          <Search className="pointer-events-none absolute left-2.5 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground" />
          <Input className="h-9 w-[280px] pl-9 text-[14px]" placeholder="관리번호 · 계측기명 · 제조사 · 위치 검색" value={q} onChange={(e) => setQ(e.target.value)} aria-label="계측기 검색" />
        </div>
        <Select value={status} onValueChange={setStatus}>
          <SelectTrigger className="w-[130px]" aria-label="상태"><SelectValue /></SelectTrigger>
          <SelectContent><SelectItem value="ALL">상태 전체</SelectItem>{Object.entries(STATUS_LABEL).map(([k, v]) => <SelectItem key={k} value={k}>{v}</SelectItem>)}</SelectContent>
        </Select>
        <Select value={due} onValueChange={setDue}>
          <SelectTrigger className="w-[150px]" aria-label="교정기한"><SelectValue /></SelectTrigger>
          <SelectContent><SelectItem value="ALL">교정기한 전체</SelectItem><SelectItem value="OVERDUE">기한 초과</SelectItem><SelectItem value="DUE_SOON">임박</SelectItem><SelectItem value="OK">정상</SelectItem><SelectItem value="NONE">미설정</SelectItem></SelectContent>
        </Select>
        <span className="text-[14px] text-muted-foreground" data-testid="instrument-summary">전체 {rows.length}대 · <span className="text-red-600">기한 초과 {counts.overdue}</span> · <span className="text-amber-700">임박 {counts.soon}</span></span>
        <div className="ml-auto flex gap-2">
          <Button variant="outline" size="sm" className="h-9 text-[14px]" onClick={download}>엑셀 다운로드</Button>
          {canWrite && <Button variant="outline" size="sm" className="h-9 text-[14px]" onClick={() => setImportOpen(true)}><FileSpreadsheet className="mr-1.5 h-4 w-4" />엑셀 등록</Button>}
          {canWrite && <Button size="sm" className="h-9 text-[14px]" onClick={() => { setMessage(null); setFormOpen({ values: { ...EMPTY } }) }}><Plus className="mr-1.5 h-4 w-4" />계측기 등록</Button>}
        </div>
      </div>
      {message && !formOpen && <p className="text-[14px] text-red-600" role="alert">{message}</p>}

      <div className="overflow-x-auto rounded-lg border">
        <table className="w-full min-w-[900px] text-[14px]">
          <thead><tr className="border-b bg-muted/30 text-left text-[13px] text-muted-foreground">
            <th className="px-3 py-2">관리번호</th><th className="px-3 py-2">계측기명</th><th className="px-3 py-2">사용위치 / 담당</th><th className="px-3 py-2">교정주기</th><th className="px-3 py-2">최근 교정일</th><th className="px-3 py-2">차기 교정예정일</th><th className="px-3 py-2">교정기한</th>
          </tr></thead>
          <tbody>
            {filtered.length === 0 && <tr><td colSpan={7} className="px-3 py-8 text-center text-muted-foreground">조건에 맞는 계측기가 없습니다.</td></tr>}
            {filtered.map((r) => (
              <tr key={r.id} className="cursor-pointer border-b last:border-0 hover:bg-muted/20" onClick={() => openDetail(r.id)}>
                <td className="px-3 py-2 font-mono">{r.assetNo}</td>
                <td className="px-3 py-2"><div className="font-medium">{r.name}</div><div className="text-[13px] text-muted-foreground">{[r.manufacturer, r.modelName].filter(Boolean).join(" · ")}</div></td>
                <td className="px-3 py-2">{r.location ?? "-"}<div className="text-[13px] text-muted-foreground">{r.custodianName ?? ""}</div></td>
                <td className="px-3 py-2">{r.calibrationCycleMonths ? `${r.calibrationCycleMonths}개월` : "-"}</td>
                <td className="px-3 py-2 tabular-nums">{r.lastCalibratedOn ?? "-"}</td>
                <td className="px-3 py-2 tabular-nums">{r.nextDueOn ?? "-"}</td>
                <td className="px-3 py-2"><DueBadge row={r} /></td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>

      <BulkImportDialog<ImportDoc>
        open={importOpen} onOpenChange={setImportOpen} title="계측기 엑셀 등록"
        description="양식을 내려받아 작성한 뒤 올리면 서버가 검증합니다. 한 줄이라도 오류가 있으면 전체가 등록되지 않으며, 같은 파일을 다시 올려도 중복 등록되지 않습니다."
        onDownloadTemplate={downloadTemplate} previewAction={previewAdapter} importAction={importAdapter} resultNoLabel="등록 건수"
        describeDoc={(d) => d.name}
      />

      <Dialog open={!!formOpen} onOpenChange={(o) => !o && setFormOpen(null)}>
        <DialogContent className="max-w-2xl">
          <DialogHeader><DialogTitle className="text-[18px]">{formOpen?.id ? "계측기 수정" : "계측기 등록"}</DialogTitle></DialogHeader>
          {formOpen && (
            <div className="grid grid-cols-2 gap-3">
              {([["assetNo", "관리번호 *"], ["name", "계측기명 *"], ["modelName", "모델명"], ["manufacturer", "제조사"], ["serialNo", "제조번호"], ["measurementRange", "측정 범위"], ["accuracy", "정밀도"], ["location", "사용위치"], ["department", "사용부서"], ["custodianName", "담당자"], ["calibrationCycleMonths", "교정주기(개월)"]] as const).map(([k, label]) => (
                <div key={k} className="space-y-1"><Label className="text-[13px]">{label}</Label><Input className="h-9 text-[14px]" value={String(formOpen.values[k] ?? "")} onChange={(e) => set(k, e.target.value)} aria-label={label} /></div>
              ))}
              {!formOpen.id && <div className="space-y-1"><Label className="text-[13px]">최근 교정일 (YYYY-MM-DD)</Label><Input className="h-9 text-[14px]" value={String(formOpen.values.lastCalibratedOn ?? "")} onChange={(e) => set("lastCalibratedOn", e.target.value)} aria-label="최근 교정일" /></div>}
              <div className="col-span-2 space-y-1"><Label className="text-[13px]">비고</Label><Input className="h-9 text-[14px]" value={String(formOpen.values.note ?? "")} onChange={(e) => set("note", e.target.value)} aria-label="비고" /></div>
              {formOpen.id && <p className="col-span-2 text-[13px] text-muted-foreground">최근 교정일·차기 교정예정일은 교정 결과 등록으로만 바뀝니다.</p>}
              {message && <p className="col-span-2 text-[14px] text-red-600" role="alert">{message}</p>}
            </div>
          )}
          <DialogFooter><Button variant="outline" onClick={() => setFormOpen(null)}>취소</Button><Button onClick={save} disabled={pending}>저장</Button></DialogFooter>
        </DialogContent>
      </Dialog>

      <DetailDialog detail={detail} canWrite={canWrite} onClose={() => { setDetail(null); router.refresh() }} onEdit={(d) => { setDetail(null); setMessage(null); setFormOpen({ id: d.id, values: { assetNo: d.assetNo, name: d.name, modelName: d.modelName, manufacturer: d.manufacturer, serialNo: d.serialNo, measurementRange: d.measurementRange, accuracy: d.accuracy, location: d.location, department: d.department, custodianName: d.custodianName, calibrationCycleMonths: d.calibrationCycleMonths ?? "", note: d.note } }) }} reload={async (id) => setDetail(await getInstrumentDetail(id))} />
    </div>
  )
}

function DetailDialog({ detail, canWrite, onClose, onEdit, reload }: { detail: InstrumentDetail | null; canWrite: boolean; onClose: () => void; onEdit: (d: InstrumentDetail) => void; reload: (id: string) => Promise<void> }) {
  const [sched, setSched] = useState("")
  const [certOpenId, setCertOpenId] = useState<string | null>(null)
  const [cancelCalId, setCancelCalId] = useState<string | null>(null)
  const [res, setRes] = useState({ calibratedOn: "", result: "PASS", agency: "", certificateNo: "", performedBy: "", nextDueOn: "", note: "", calibrationId: "" })
  const [reason, setReason] = useState("")
  const [err, setErr] = useState<string | null>(null)
  const [pending, start] = useTransition()
  if (!detail) return null
  const run = (fn: () => Promise<ActionResult<unknown>>) => {
    setErr(null)
    start(async () => {
      const r = await fn()
      if (!r.success) return setErr(r.error)
      await reload(detail.id)
    })
  }
  const scheduled = detail.calibrations.filter((c) => c.status === "SCHEDULED")
  return (
    <Dialog open onOpenChange={(o) => !o && onClose()}>
      <DialogContent className="max-h-[90vh] max-w-3xl overflow-y-auto">
        <DialogHeader><DialogTitle className="text-[18px]">[{detail.assetNo}] {detail.name}</DialogTitle></DialogHeader>
        <div className="flex flex-wrap items-center gap-2 text-[14px]"><DueBadge row={detail} /><span className="text-muted-foreground">상태: {STATUS_LABEL[detail.status]} · 최근 교정 {detail.lastCalibratedOn ?? "-"} · 차기 예정 {detail.nextDueOn ?? "-"} · 주기 {detail.calibrationCycleMonths ?? "-"}개월</span>
          {canWrite && detail.status !== "DISPOSED" && <Button size="sm" variant="outline" className="ml-auto" onClick={() => onEdit(detail)}>정보 수정</Button>}</div>
        {err && <p className="text-[14px] text-red-600" role="alert">{err}</p>}

        {canWrite && detail.status !== "DISPOSED" && (
          <div className="grid gap-4 rounded-lg border p-3 md:grid-cols-2">
            <div className="space-y-2">
              <p className="text-[14px] font-medium">교정 일정 등록</p>
              <Input className="h-9" placeholder="교정 예정일 YYYY-MM-DD" value={sched} onChange={(e) => setSched(e.target.value)} aria-label="교정 예정일" />
              <Button size="sm" disabled={pending || !sched} onClick={() => run(() => scheduleCalibration(detail.id, sched))}>일정 등록</Button>
            </div>
            <div className="space-y-2">
              <p className="text-[14px] font-medium">교정 결과 등록</p>
              <select className="h-9 w-full rounded-md border px-2 text-[14px]" value={res.calibrationId} onChange={(e) => setRes({ ...res, calibrationId: e.target.value })} aria-label="예정 일정 선택">
                <option value="">(예정 일정 없이 새로 기록)</option>
                {scheduled.map((c) => <option key={c.id} value={c.id}>예정 {c.scheduledOn}</option>)}
              </select>
              <div className="grid grid-cols-2 gap-2">
                <Input className="h-9" placeholder="교정일 YYYY-MM-DD" value={res.calibratedOn} onChange={(e) => setRes({ ...res, calibratedOn: e.target.value })} aria-label="교정일" />
                <select className="h-9 rounded-md border px-2 text-[14px]" value={res.result} onChange={(e) => setRes({ ...res, result: e.target.value })} aria-label="교정 결과">
                  {Object.entries(RESULT_LABEL).map(([k, v]) => <option key={k} value={k}>{v}</option>)}
                </select>
                <Input className="h-9" placeholder="교정기관" value={res.agency} onChange={(e) => setRes({ ...res, agency: e.target.value })} aria-label="교정기관" />
                <Input className="h-9" placeholder="성적서 번호" value={res.certificateNo} onChange={(e) => setRes({ ...res, certificateNo: e.target.value })} aria-label="성적서 번호" />
              </div>
              <Button size="sm" disabled={pending || !res.calibratedOn} onClick={() => run(() => recordCalibrationResult(detail.id, { calibrationId: res.calibrationId || null, calibratedOn: res.calibratedOn, result: res.result as "PASS", agency: res.agency, certificateNo: res.certificateNo, performedBy: res.performedBy, nextDueOn: res.nextDueOn || null }))}>결과 등록</Button>
              {res.result === "FAIL" && <p className="text-[13px] text-muted-foreground">불합격이면 차기 교정예정일을 연장하지 않습니다.</p>}
            </div>
          </div>
        )}

        <div>
          <p className="mb-1 text-[14px] font-medium">교정 이력</p>
          <table className="w-full text-[13px]"><thead><tr className="border-b text-left text-muted-foreground"><th className="py-1">상태</th><th>예정일</th><th>교정일</th><th>결과</th><th>교정기관</th><th>성적서</th><th>차기 예정</th><th /></tr></thead>
            <tbody>
              {detail.calibrations.length === 0 && <tr><td colSpan={8} className="py-3 text-center text-muted-foreground">교정 이력이 없습니다.</td></tr>}
              {detail.calibrations.map((c) => (
                <tr key={c.id} className="border-b last:border-0"><td className="py-1">{CAL_STATUS_LABEL[c.status]}</td><td>{c.scheduledOn ?? "-"}</td><td>{c.calibratedOn ?? "-"}</td><td>{c.result ? RESULT_LABEL[c.result] : "-"}</td><td>{c.agency ?? "-"}</td><td>{c.certificateNo ?? "-"}</td><td>{c.nextDueOn ?? "-"}</td>
                  <td className="whitespace-nowrap">
                    {c.status !== "CANCELLED" && <Button size="sm" variant="ghost" onClick={() => setCertOpenId(certOpenId === c.id ? null : c.id)}>{certOpenId === c.id ? "성적서 닫기" : "성적서 파일"}</Button>}
                    {canWrite && c.status === "SCHEDULED" && <Button size="sm" variant="ghost" onClick={() => setCancelCalId(c.id)}>취소</Button>}
                  </td></tr>
              ))}
            </tbody></table>
          {certOpenId && (
            <div className="mt-3 rounded-lg border p-3">
              <p className="mb-2 text-[14px] font-medium">교정성적서 파일</p>
              <AttachmentSection entityType="INSTRUMENT_CALIBRATION" entityId={certOpenId} />
            </div>
          )}
        </div>

        {canWrite && detail.status !== "DISPOSED" && (
          <div className="space-y-2 rounded-lg border p-3">
            <p className="text-[14px] font-medium">상태 변경 (삭제 대신 이력으로 보존)</p>
            <Input className="h-9" placeholder="사유 (사용중지·폐기는 필수)" value={reason} onChange={(e) => setReason(e.target.value)} aria-label="상태 변경 사유" />
            <div className="flex gap-2">
              {detail.status === "SUSPENDED" ? <Button size="sm" variant="outline" disabled={pending} onClick={() => run(() => changeInstrumentStatus(detail.id, "ACTIVE", reason))}>사용 재개</Button> : <Button size="sm" variant="outline" disabled={pending} onClick={() => run(() => changeInstrumentStatus(detail.id, "SUSPENDED", reason))}>사용중지</Button>}
              <Button size="sm" variant="outline" className="text-red-700" disabled={pending} onClick={() => { if (window.confirm("폐기하면 되돌릴 수 없고 예정된 교정은 취소됩니다. 계속할까요?")) run(() => changeInstrumentStatus(detail.id, "DISPOSED", reason)) }}>폐기</Button>
            </div>
          </div>
        )}

        <div>
          <p className="mb-1 text-[14px] font-medium">상태 변경 이력</p>
          <ul className="space-y-0.5 text-[13px] text-muted-foreground">
            {detail.statusHistory.map((h) => <li key={h.id}>{new Date(h.changedAt).toLocaleString("ko-KR", { timeZone: "Asia/Seoul" })} · {h.fromStatus ? STATUS_LABEL[h.fromStatus] : "(신규)"} → {STATUS_LABEL[h.toStatus]}{h.reason ? ` · ${h.reason}` : ""} · {h.changedByName ?? "-"}</li>)}
          </ul>
        </div>
        <ReasonDialog
          open={cancelCalId !== null}
          onOpenChange={(open) => { if (!open) setCancelCalId(null) }}
          title="교정 일정 취소"
          description="취소한 일정은 이력에 남고 다시 되살릴 수 없습니다."
          placeholder="취소 사유"
          confirmLabel="일정 취소"
          onConfirm={async (why) => {
            const r = await cancelScheduledCalibration(cancelCalId as string, why)
            if (!r.success) return r.error
            await reload(detail.id)
            return null
          }}
        />
      </DialogContent>
    </Dialog>
  )
}
