"use client"

import { useMemo } from "react"
import {
  getAuditChanges,
  getAuditSummary,
  maskAuditData,
  type AuditChangeMode,
  type AuditChangeRow,
  type AuditFormatInput,
  type AuditValueView,
} from "@/lib/audit-log-format"

// ─── 값 표시 (긴 값 줄바꿈 / 배열·객체는 요약 + 펼치기) ──────────────────────────

export function AuditValueRenderer({ value, emphasize }: { value: AuditValueView | null; emphasize?: boolean }) {
  if (!value) return <span className="text-muted-foreground">-</span>

  const textClass = `break-words whitespace-pre-wrap ${emphasize ? "font-medium text-slate-900" : "text-slate-600"}`
  if (!value.lines || value.lines.length === 0) {
    return <span className={textClass}>{value.text}</span>
  }

  return (
    <details>
      <summary className={`cursor-pointer ${textClass}`}>{value.text}</summary>
      <ul className="mt-1 space-y-0.5 pl-3 text-[13px] text-slate-600">
        {value.lines.map((line, i) => (
          <li key={i} className="list-disc break-words">
            {line}
          </li>
        ))}
      </ul>
    </details>
  )
}

// ─── 변경 내용 표 (항목 / 변경 전 / 변경 후) ────────────────────────────────────

export function AuditChangeTable({ rows, mode }: { rows: AuditChangeRow[]; mode: AuditChangeMode }) {
  if (rows.length === 0) {
    return (
      <p className="text-[13px] text-muted-foreground">
        {mode === "none" ? "기록된 변경 내용이 없습니다." : "표시할 변경된 항목이 없습니다."}
      </p>
    )
  }

  return (
    <div className="overflow-x-auto rounded-lg border">
      <table className="w-full min-w-[360px] table-fixed border-collapse text-[13px]">
        <thead>
          <tr className="border-b bg-muted/30 text-left text-[12px] font-semibold text-muted-foreground">
            <th className="w-[28%] px-3 py-2">항목</th>
            <th className="w-[36%] px-3 py-2">변경 전</th>
            <th className="w-[36%] px-3 py-2">변경 후</th>
          </tr>
        </thead>
        <tbody>
          {rows.map((row) => (
            <tr key={row.key} className="border-b last:border-0 align-top">
              <td className="px-3 py-2 font-medium text-slate-700 break-words">{row.label}</td>
              <td className="px-3 py-2">
                <AuditValueRenderer value={row.before} />
              </td>
              <td className={`px-3 py-2 ${mode === "update" ? "bg-blue-50/60" : ""}`}>
                <AuditValueRenderer value={row.after} emphasize />
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  )
}

// ─── 감사로그 상세 (요약 + 변경 내용 + 원본 데이터) ─────────────────────────────

export function AuditLogDetail({ input }: { input: AuditFormatInput }) {
  const summary = useMemo(() => getAuditSummary(input), [input])
  const { mode, rows } = useMemo(() => getAuditChanges(input), [input])
  const raw = useMemo(
    () => ({ before: maskAuditData(input.beforeData), after: maskAuditData(input.afterData) }),
    [input.beforeData, input.afterData],
  )

  return (
    <div className="w-[380px] max-w-full space-y-3 py-1">
      <p className="text-[14px] leading-relaxed text-slate-800">{summary}</p>

      <div className="space-y-1.5">
        <div className="text-[12px] font-semibold text-muted-foreground">변경 내용</div>
        <AuditChangeTable rows={rows} mode={mode} />
      </div>

      {/* 개발/장애 대응용 원본 — 기본은 접어 둔다. 민감 key/값은 마스킹된다. */}
      <details className="rounded-lg border bg-slate-50/50 px-3 py-2">
        <summary className="cursor-pointer text-[12px] text-slate-500 hover:text-slate-800">원본 데이터 보기</summary>
        <div className="mt-2 grid gap-2">
          {(["before", "after"] as const).map((side) => (
            <div key={side}>
              <div className="mb-1 text-[12px] font-medium text-muted-foreground">
                {side === "before" ? "변경 전 JSON" : "변경 후 JSON"}
              </div>
              <pre className="max-h-48 overflow-auto rounded-md bg-white p-2 text-[12px] leading-relaxed text-slate-700">
                {raw[side] === null || raw[side] === undefined ? "—" : JSON.stringify(raw[side], null, 2)}
              </pre>
            </div>
          ))}
        </div>
      </details>
    </div>
  )
}
