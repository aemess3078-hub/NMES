/**
 * 엑셀 일괄 등록 공통 규칙 (순수 함수, DB·'use server' 없음).
 *
 *  - 파일 크기·행 수는 보수적으로 제한한다(Vercel 요청 크기·실행 시간 기준). 한 요청에서 무제한 처리하지 않는다.
 *  - 셀 값은 읽기만 한다. 수식은 계산·실행하지 않고(캐시된 값만), 외부 참조를 따라가지 않는다. 텍스트는 길이를 제한한다.
 *  - 문서 단위 처리: 같은 문서키의 행은 하나의 업무 문서(예: 수주 헤더 + 품목들)로 묶이며, 검증·등록·실패·재시도가 문서 단위다.
 *  - 오류에는 시트의 행 번호와 열 이름을 붙인다. 내부 오류·DB 정보는 이 계층에서 만들지 않는다.
 */
import { createHash } from "node:crypto"

import { IMPORT_MAX_DOCUMENTS, IMPORT_MAX_FILE_BYTES, IMPORT_MAX_ROWS, IMPORT_MAX_TEXT_LENGTH } from "./import-limits"
export { IMPORT_MAX_DOCUMENTS, IMPORT_MAX_FILE_BYTES, IMPORT_MAX_ROWS, IMPORT_MAX_TEXT_LENGTH }

export type RawImportRow = Record<string, unknown>
export type RowIssue = { rowNum: number; column: string; message: string }

/** 클라이언트가 시트 행 번호를 `__rowNum` 으로 붙여 보낸다. 없으면 헤더(1행) 다음부터 센다. */
export function rowNumberOf(row: RawImportRow, index: number): number {
  const n = Number(row.__rowNum)
  return Number.isInteger(n) && n > 0 ? n : index + 2
}

/** 헤더 이름 정규화: 공백·'*'·괄호 안내 제거. "문서키 *" → "문서키" */
export function normalizeHeader(header: string): string {
  return header.replace(/\(.*?\)/g, "").replace(/[\s*＊]/g, "")
}

export function normalizeRow(row: RawImportRow): RawImportRow {
  const out: RawImportRow = {}
  for (const [key, value] of Object.entries(row)) {
    if (key === "__rowNum") out[key] = value
    else out[normalizeHeader(key)] = value
  }
  return out
}

export function cellText(value: unknown): string {
  if (value === null || value === undefined) return ""
  if (typeof value === "number") return Number.isFinite(value) ? String(value) : ""
  if (typeof value === "boolean") return value ? "Y" : "N"
  if (value instanceof Date) return Number.isNaN(value.getTime()) ? "" : value.toISOString().slice(0, 10)
  return String(value).trim()
}

/** 0보다 큰 유한 수(소수 6자리 이내). 형식이 잘못되면 null */
export function parsePositiveQty(value: unknown): number | null {
  const text = cellText(value).replace(/,/g, "")
  if (!text || !/^\d+(\.\d{1,6})?$/.test(text)) return null
  const n = Number(text)
  return Number.isFinite(n) && n > 0 ? n : null
}

/** 0 이상의 유한 수(금액). 비어 있으면 undefined, 형식이 잘못되면 null */
export function parseOptionalAmount(value: unknown): number | undefined | null {
  const text = cellText(value).replace(/,/g, "")
  if (!text) return undefined
  if (!/^\d+(\.\d{1,6})?$/.test(text)) return null
  return Number(text)
}

/** YYYY-MM-DD / YYYY/MM/DD / YYYY.MM.DD / 엑셀 날짜 일련번호 → 실제 존재하는 날짜의 YYYY-MM-DD, 아니면 null */
export function parseDateCell(value: unknown): string | null {
  let y: number, m: number, d: number
  if (value instanceof Date) {
    if (Number.isNaN(value.getTime())) return null
    y = value.getUTCFullYear(); m = value.getUTCMonth() + 1; d = value.getUTCDate()
  } else if (typeof value === "number" && Number.isFinite(value)) {
    if (value < 20000 || value > 80000) return null // 엑셀 일련번호 범위(1954~2119)
    const ms = Math.round((value - 25569) * 86400 * 1000)
    const date = new Date(ms)
    y = date.getUTCFullYear(); m = date.getUTCMonth() + 1; d = date.getUTCDate()
  } else {
    const match = cellText(value).match(/^(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})$/)
    if (!match) return null
    y = Number(match[1]); m = Number(match[2]); d = Number(match[3])
  }
  const check = new Date(Date.UTC(y, m - 1, d))
  if (check.getUTCFullYear() !== y || check.getUTCMonth() !== m - 1 || check.getUTCDate() !== d) return null
  return `${String(y).padStart(4, "0")}-${String(m).padStart(2, "0")}-${String(d).padStart(2, "0")}`
}

/** 요청 전체 한도 검사. 통과하면 null, 아니면 사용자 안내 문구. */
export function checkImportLimits(rows: unknown): string | null {
  if (!Array.isArray(rows)) return "업로드 데이터를 읽을 수 없습니다. 파일을 다시 선택해 주세요."
  if (rows.length === 0) return "데이터 행이 없습니다."
  if (rows.length > IMPORT_MAX_ROWS) return `한 번에 최대 ${IMPORT_MAX_ROWS}행까지 등록할 수 있습니다. (현재 ${rows.length}행) 파일을 나누어 올려 주세요.`
  for (const row of rows) {
    if (typeof row !== "object" || row === null || Array.isArray(row)) return "업로드 데이터 형식이 올바르지 않습니다."
  }
  return null
}

export type DocumentGroup = { key: string; rows: Array<{ rowNum: number; row: RawImportRow }> }

/** 문서키로 행을 묶는다(파일 안의 첫 등장 순서 유지). 문서키가 비어 있는 행은 emptyKeyRows 로 돌려준다. */
export function groupByDocumentKey(rows: RawImportRow[]): { groups: DocumentGroup[]; emptyKeyRows: number[] } {
  const groups = new Map<string, DocumentGroup>()
  const emptyKeyRows: number[] = []
  rows.forEach((raw, index) => {
    const row = normalizeRow(raw)
    const rowNum = rowNumberOf(row, index)
    const key = cellText(row["문서키"]).slice(0, IMPORT_MAX_TEXT_LENGTH)
    // 안내/예시 행(※ 로 시작)과 완전히 빈 행은 건너뛴다
    const hasContent = Object.entries(row).some(([k, v]) => k !== "__rowNum" && cellText(v) !== "")
    if (!hasContent || key.startsWith("※")) return
    if (!key) {
      emptyKeyRows.push(rowNum)
      return
    }
    const group = groups.get(key) ?? { key, rows: [] }
    group.rows.push({ rowNum, row })
    groups.set(key, group)
  })
  return { groups: Array.from(groups.values()), emptyKeyRows }
}

export function hashContent(value: unknown): string {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex")
}
