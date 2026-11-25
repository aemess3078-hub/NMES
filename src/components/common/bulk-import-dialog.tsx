"use client"

/**
 * 업무 문서 엑셀 일괄 등록 공용 대화상자.
 * 흐름: 양식 다운로드 → 파일 선택(.xlsx, 2MB 이하) → 서버 검증·미리보기 → 오류 행 확인 → 사용자 확정 → 등록 결과.
 *  - 오류가 있는 문서가 있으면 "정상 문서만 등록"을 체크한 경우에만 정상 문서를 등록한다(문서 단위 부분 성공).
 *  - 파일은 브라우저에서 읽어 행 데이터만 서버로 보낸다. 수식은 계산하지 않고 저장된 값만 읽는다. 서버가 등록 시 다시 검증한다.
 */
import { useRef, useState, useTransition } from "react"
import { useRouter } from "next/navigation"
import { Download, FileSpreadsheet, Upload } from "lucide-react"
import { Button } from "@/components/ui/button"
import { Badge } from "@/components/ui/badge"
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog"
import type { ActionResult } from "@/lib/errors/action-result"
import { IMPORT_MAX_FILE_BYTES, IMPORT_MAX_ROWS } from "@/lib/excel/import-limits"

export type BulkRowIssue = { rowNum: number; column: string; message: string }
export type BulkPreviewDoc = { documentKey: string; status: "VALID" | "INVALID" | "DUPLICATE"; issues: BulkRowIssue[]; existingOrderNo?: string | null }
export type BulkPreview<D extends BulkPreviewDoc> = {
  docs: D[]
  fileIssues: BulkRowIssue[]
  summary: { total: number; valid: number; invalid: number; duplicate: number; rowCount: number }
}
export type BulkOutcome = { documentKey: string; status: "CREATED" | "SKIPPED_DUPLICATE" | "FAILED" | "EXCLUDED"; orderNo?: string; message?: string }
export type BulkImportResult = { outcomes: BulkOutcome[]; created: number; skipped: number; failed: number }

type Row = Record<string, unknown>

async function readSheetRows(file: File): Promise<Row[] | string> {
  if (!file.name.toLowerCase().endsWith(".xlsx")) return ".xlsx 파일만 업로드할 수 있습니다."
  if (file.size > IMPORT_MAX_FILE_BYTES) return `파일 크기는 ${Math.round(IMPORT_MAX_FILE_BYTES / 1024 / 1024)}MB 이하만 허용됩니다.`
  const XLSX = await import("xlsx")
  const buffer = await file.arrayBuffer()
  // 수식은 계산하지 않고(cellFormula 읽기 생략) 저장된 값만 읽는다. 외부 참조는 따라가지 않는다.
  const wb = XLSX.read(buffer, { type: "array", cellFormula: false, cellHTML: false, cellDates: true })
  const sheetName = wb.SheetNames[0]
  if (!sheetName) return "엑셀 파일에 시트가 없습니다."
  const rows = XLSX.utils.sheet_to_json<Row>(wb.Sheets[sheetName], { defval: "", raw: true })
  if (rows.length === 0) return "데이터 행이 없습니다. 양식의 예시 행을 지우고 실제 데이터를 입력해 주세요."
  if (rows.length > IMPORT_MAX_ROWS) return `한 번에 최대 ${IMPORT_MAX_ROWS}행까지 등록할 수 있습니다. (현재 ${rows.length}행) 파일을 나누어 올려 주세요.`
  return rows.map((row, index) => {
    const out: Row = {}
    for (const [key, value] of Object.entries(row)) out[key] = value instanceof Date ? value.toISOString().slice(0, 10) : value
    out.__rowNum = index + 2 // 헤더가 1행
    return out
  })
}

const OUTCOME_LABEL: Record<BulkOutcome["status"], { label: string; variant: "default" | "secondary" | "outline" | "destructive" }> = {
  CREATED: { label: "등록됨", variant: "default" },
  SKIPPED_DUPLICATE: { label: "이미 등록(건너뜀)", variant: "secondary" },
  FAILED: { label: "등록 실패", variant: "destructive" },
  EXCLUDED: { label: "오류로 제외", variant: "outline" },
}

export function BulkImportDialog<D extends BulkPreviewDoc>({
  open,
  onOpenChange,
  title,
  description,
  onDownloadTemplate,
  previewAction,
  importAction,
  describeDoc,
  resultNoLabel,
}: {
  open: boolean
  onOpenChange: (open: boolean) => void
  title: string
  description: string
  onDownloadTemplate: () => Promise<void>
  previewAction: (rows: Row[]) => Promise<ActionResult<BulkPreview<D>>>
  importAction: (input: { rows: Row[]; acceptPartial?: boolean }) => Promise<ActionResult<BulkImportResult>>
  describeDoc: (doc: D) => string
  resultNoLabel: string
}) {
  const router = useRouter()
  const inputRef = useRef<HTMLInputElement>(null)
  const [rows, setRows] = useState<Row[] | null>(null)
  const [fileName, setFileName] = useState("")
  const [preview, setPreview] = useState<BulkPreview<D> | null>(null)
  const [result, setResult] = useState<BulkImportResult | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [acceptPartial, setAcceptPartial] = useState(false)
  const [isPending, startTransition] = useTransition()

  function reset() {
    setRows(null)
    setFileName("")
    setPreview(null)
    setResult(null)
    setError(null)
    setAcceptPartial(false)
    if (inputRef.current) inputRef.current.value = ""
  }

  function close(next: boolean) {
    if (!next) {
      reset()
      if (result && result.created > 0) router.refresh()
    }
    onOpenChange(next)
  }

  async function onFile(file: File | undefined) {
    if (!file) return
    setError(null)
    setPreview(null)
    setResult(null)
    setAcceptPartial(false)
    const parsed = await readSheetRows(file)
    if (typeof parsed === "string") {
      setError(parsed)
      setRows(null)
      return
    }
    setRows(parsed)
    setFileName(file.name)
    startTransition(async () => {
      const response = await previewAction(parsed)
      if (!response.success) return setError(response.error)
      setPreview(response.data)
    })
  }

  function register() {
    if (!rows) return
    setError(null)
    startTransition(async () => {
      const response = await importAction({ rows, acceptPartial })
      if (!response.success) return setError(response.error)
      setResult(response.data)
    })
  }

  const hasProblems = !!preview && (preview.summary.invalid > 0 || preview.fileIssues.length > 0)
  const registrable = !!preview && preview.summary.valid > 0 && (!hasProblems || acceptPartial)

  return (
    <Dialog open={open} onOpenChange={close}>
      <DialogContent className="max-h-[90vh] max-w-3xl overflow-y-auto">
        <DialogHeader>
          <DialogTitle className="text-[18px]">{title}</DialogTitle>
        </DialogHeader>
        <div className="space-y-4 text-[14px]">
          <p className="text-muted-foreground">{description}</p>
          {!result && (
            <div className="flex flex-wrap items-center gap-2">
              <Button type="button" variant="outline" size="sm" onClick={() => void onDownloadTemplate()}>
                <Download className="mr-1.5 h-4 w-4" />
                양식 다운로드
              </Button>
              <Button type="button" size="sm" onClick={() => inputRef.current?.click()} disabled={isPending}>
                <Upload className="mr-1.5 h-4 w-4" />
                엑셀 파일 선택
              </Button>
              <input ref={inputRef} type="file" accept=".xlsx" className="hidden" onChange={(e) => void onFile(e.target.files?.[0])} />
              {fileName && (
                <span className="flex items-center gap-1 text-muted-foreground">
                  <FileSpreadsheet className="h-4 w-4" />
                  {fileName}
                </span>
              )}
            </div>
          )}
          {error && <p className="rounded-md border border-red-200 bg-red-50 px-3 py-2 text-[13px] text-red-700">{error}</p>}
          {isPending && !result && <p className="text-muted-foreground">처리 중...</p>}

          {preview && !result && (
            <div className="space-y-3">
              <div className="flex flex-wrap gap-2 text-[13px]">
                <Badge variant="outline">행 {preview.summary.rowCount}</Badge>
                <Badge variant="outline">문서 {preview.summary.total}</Badge>
                <Badge>등록 가능 {preview.summary.valid}</Badge>
                <Badge variant="secondary">이미 등록 {preview.summary.duplicate}</Badge>
                <Badge variant={preview.summary.invalid > 0 ? "destructive" : "outline"}>오류 {preview.summary.invalid}</Badge>
              </div>
              {preview.fileIssues.length > 0 && (
                <ul className="space-y-1 rounded-md border border-red-200 bg-red-50 px-3 py-2 text-[13px] text-red-700">
                  {preview.fileIssues.map((issue, i) => (
                    <li key={i}>{issue.rowNum > 0 ? `${issue.rowNum}행 · ` : ""}{issue.column}: {issue.message}</li>
                  ))}
                </ul>
              )}
              <div className="max-h-[320px] overflow-y-auto rounded-md border">
                <table className="w-full text-[13px]">
                  <thead className="sticky top-0 bg-muted/60 text-left text-muted-foreground">
                    <tr>
                      <th className="px-3 py-2 font-medium">문서키</th>
                      <th className="px-3 py-2 font-medium">내용</th>
                      <th className="px-3 py-2 font-medium">상태</th>
                    </tr>
                  </thead>
                  <tbody>
                    {preview.docs.map((doc) => (
                      <tr key={doc.documentKey} className="border-t align-top">
                        <td className="px-3 py-2 font-medium">{doc.documentKey}</td>
                        <td className="px-3 py-2">
                          {describeDoc(doc)}
                          {doc.issues.length > 0 && (
                            <ul className="mt-1 space-y-0.5 text-red-600">
                              {doc.issues.map((issue, i) => (
                                <li key={i}>{issue.rowNum}행 · {issue.column}: {issue.message}</li>
                              ))}
                            </ul>
                          )}
                        </td>
                        <td className="px-3 py-2 whitespace-nowrap">
                          {doc.status === "VALID" ? <Badge>등록 가능</Badge> : doc.status === "DUPLICATE" ? <Badge variant="secondary">이미 등록{doc.existingOrderNo ? ` (${doc.existingOrderNo})` : ""}</Badge> : <Badge variant="destructive">오류</Badge>}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
              {hasProblems && (
                <label className="flex items-start gap-2 rounded-md border border-amber-300 bg-amber-50 px-3 py-2 text-[13px] text-amber-900">
                  <input type="checkbox" className="mt-0.5" checked={acceptPartial} onChange={(e) => setAcceptPartial(e.target.checked)} />
                  <span>오류가 있는 문서는 제외하고 <b>정상 문서만 등록</b>하겠습니다. (문서 단위로 처리되며, 제외된 문서는 수정해서 다시 올릴 수 있습니다.)</span>
                </label>
              )}
            </div>
          )}

          {result && (
            <div className="space-y-3">
              <div className="flex flex-wrap gap-2 text-[13px]">
                <Badge>등록 {result.created}</Badge>
                <Badge variant="secondary">건너뜀 {result.skipped}</Badge>
                <Badge variant={result.failed > 0 ? "destructive" : "outline"}>실패 {result.failed}</Badge>
              </div>
              <div className="max-h-[320px] overflow-y-auto rounded-md border">
                <table className="w-full text-[13px]">
                  <thead className="sticky top-0 bg-muted/60 text-left text-muted-foreground">
                    <tr>
                      <th className="px-3 py-2 font-medium">문서키</th>
                      <th className="px-3 py-2 font-medium">결과</th>
                      <th className="px-3 py-2 font-medium">{resultNoLabel}</th>
                      <th className="px-3 py-2 font-medium">안내</th>
                    </tr>
                  </thead>
                  <tbody>
                    {result.outcomes.map((o) => (
                      <tr key={o.documentKey} className="border-t align-top">
                        <td className="px-3 py-2 font-medium">{o.documentKey}</td>
                        <td className="px-3 py-2"><Badge variant={OUTCOME_LABEL[o.status].variant}>{OUTCOME_LABEL[o.status].label}</Badge></td>
                        <td className="px-3 py-2">{o.orderNo ?? "-"}</td>
                        <td className="px-3 py-2 text-muted-foreground">{o.message ?? ""}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </div>
          )}
        </div>
        <DialogFooter>
          <Button variant="outline" onClick={() => close(false)}>
            {result ? "닫기" : "취소"}
          </Button>
          {!result && (
            <Button onClick={register} disabled={isPending || !registrable}>
              {isPending ? "처리 중..." : hasProblems ? "정상 문서만 등록" : "등록"}
            </Button>
          )}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
