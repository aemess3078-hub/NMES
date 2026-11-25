/**
 * 엑셀 다운로드 공용 규칙 (클라이언트 전용 — 브라우저 파일 다운로드).
 *  - 문자열 셀이 = + - @ 탭 으로 시작하면 앞에 작은따옴표를 붙여 수식으로 해석되지 않게 한다(엑셀 수식 삽입 방지).
 *  - 수량·금액은 문자열이 아니라 숫자 셀로 저장한다. 화면과 같은 소수 자릿수를 숫자 서식으로 유지한다(반올림해 잃지 않는다).
 *  - 첫 시트 아래에 "조회 범위" 시트를 붙여, 현재 검색·필터 조건과 건수(선택 페이지/전체 결과)를 파일 안에 남긴다.
 */
export type ExcelCell = string | number | null

export function sanitizeTextCell(value: string): string {
  return /^[=+\-@\t\r]/.test(value) ? `'${value}` : value
}

export function toSafeCell(value: ExcelCell): string | number {
  if (value === null || value === undefined) return ""
  if (typeof value === "number") return Number.isFinite(value) ? value : ""
  return sanitizeTextCell(value)
}

export type ExcelDownloadInput = {
  filename: string
  sheetName: string
  header: string[]
  rows: ExcelCell[][]
  /** 숫자 서식을 줄 열 번호(0부터) */
  numericColumns?: number[]
  /** 숫자 서식(예: "#,##0.######") */
  numberFormat?: string
  /** 조회 범위 시트에 넣을 [항목, 값] 목록 */
  scope?: Array<[string, string | number]>
}

export async function downloadSafeExcel(input: ExcelDownloadInput): Promise<void> {
  const XLSX = await import("xlsx")
  const aoa: (string | number)[][] = [input.header.map((h) => sanitizeTextCell(h)), ...input.rows.map((r) => r.map(toSafeCell))]
  const ws = XLSX.utils.aoa_to_sheet(aoa)
  const format = input.numberFormat ?? "#,##0.######"
  for (const col of input.numericColumns ?? []) {
    for (let r = 1; r < aoa.length; r++) {
      const cell = ws[XLSX.utils.encode_cell({ r, c: col })]
      if (cell && cell.t === "n") cell.z = format
    }
  }
  ws["!cols"] = input.header.map((h, i) => ({ wch: Math.max(10, Math.min(36, String(h).length * 2 + 2, ...input.rows.slice(0, 50).map((row) => String(row[i] ?? "").length + 2))) }))
  const wb = XLSX.utils.book_new()
  XLSX.utils.book_append_sheet(wb, ws, input.sheetName)
  if (input.scope && input.scope.length > 0) {
    const scopeSheet = XLSX.utils.aoa_to_sheet([["항목", "값"], ...input.scope.map(([k, v]) => [sanitizeTextCell(String(k)), typeof v === "number" ? v : sanitizeTextCell(String(v))])])
    scopeSheet["!cols"] = [{ wch: 18 }, { wch: 60 }]
    XLSX.utils.book_append_sheet(wb, scopeSheet, "조회 범위")
  }
  XLSX.writeFile(wb, input.filename)
}
