/** 엑셀 일괄 등록 한도(클라이언트·서버 공용, 서버 전용 모듈을 import 하지 않는다). Vercel 요청 크기·실행 시간을 고려해 보수적으로 둔다. */
export const IMPORT_MAX_FILE_BYTES = 2 * 1024 * 1024
export const IMPORT_MAX_ROWS = 500
export const IMPORT_MAX_DOCUMENTS = 100
export const IMPORT_MAX_TEXT_LENGTH = 200

// ── A-25: 서버 입력 크기 제한(클라이언트 검사와 무관하게 서버가 직접 검사) ─────────────────────────
/** 한 셀(문자열)의 최대 길이. 설명·비고 같은 긴 칸도 이 한도를 넘지 않는다. */
export const IMPORT_MAX_CELL_LENGTH = 2000
/** 한 행이 가질 수 있는 최대 칼럼 수. */
export const IMPORT_MAX_COLUMNS = 80
/** 요청 전체(JSON 직렬화 기준) 최대 크기. 서버 액션 본문 한도(next.config 의 bodySizeLimit)보다 작게 둔다. */
export const IMPORT_MAX_PAYLOAD_BYTES = 3 * 1024 * 1024

function scanStrings(value: unknown, depth: number): string | null {
  if (typeof value === "string") return value.length > IMPORT_MAX_CELL_LENGTH ? `한 칸에는 최대 ${IMPORT_MAX_CELL_LENGTH}자까지 입력할 수 있습니다.` : null
  if (depth <= 0 || value === null || typeof value !== "object") return null
  const entries = Array.isArray(value) ? value : Object.values(value as Record<string, unknown>)
  for (const entry of entries) {
    const found = scanStrings(entry, depth - 1)
    if (found) return found
  }
  return null
}

/**
 * 서버에 도착한 일괄 등록 데이터의 형태·크기를 검사한다. 통과하면 null, 아니면 사용자 안내 문구.
 * 마스터 엑셀(품목·BOM·라우팅)은 기존 전체 보류 구조를 유지하고, 이 검사는 입구에서만 동작한다.
 */
export function checkImportPayload(rows: unknown, maxRows: number): string | null {
  if (!Array.isArray(rows)) return "업로드 데이터를 읽을 수 없습니다. 파일을 다시 선택해 주세요."
  if (rows.length === 0) return "데이터 행이 없습니다."
  if (rows.length > maxRows) return `한 번에 최대 ${maxRows}행까지 등록할 수 있습니다. (현재 ${rows.length}행) 파일을 나누어 올려 주세요.`
  for (const row of rows) {
    if (typeof row !== "object" || row === null || Array.isArray(row)) return "업로드 데이터 형식이 올바르지 않습니다."
    if (Object.keys(row as Record<string, unknown>).length > IMPORT_MAX_COLUMNS) return `한 행에는 최대 ${IMPORT_MAX_COLUMNS}개 칸까지 허용됩니다.`
  }
  const cell = scanStrings(rows, 4)
  if (cell) return cell
  let size = 0
  try {
    size = JSON.stringify(rows).length
  } catch {
    return "업로드 데이터 형식이 올바르지 않습니다."
  }
  if (size > IMPORT_MAX_PAYLOAD_BYTES) return `업로드 데이터가 너무 큽니다. (최대 ${Math.round(IMPORT_MAX_PAYLOAD_BYTES / 1024 / 1024)}MB) 파일을 나누어 올려 주세요.`
  return null
}
