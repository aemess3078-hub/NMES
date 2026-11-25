/** 엑셀 일괄 등록 한도(클라이언트·서버 공용, 서버 전용 모듈을 import 하지 않는다). Vercel 요청 크기·실행 시간을 고려해 보수적으로 둔다. */
export const IMPORT_MAX_FILE_BYTES = 2 * 1024 * 1024
export const IMPORT_MAX_ROWS = 500
export const IMPORT_MAX_DOCUMENTS = 100
export const IMPORT_MAX_TEXT_LENGTH = 200
