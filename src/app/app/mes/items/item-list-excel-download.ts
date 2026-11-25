import { downloadSafeExcel, type ExcelCell } from "@/lib/excel/safe-export"
import { kstDateStamp } from "@/lib/export-excel"

export type ItemListExcelRow = {
  code: string
  name: string
  itemType: string
  spec: string | null
  uom: string
  isLotTracked: boolean
  safetyStock?: string | number | null
  status: string
  categoryName?: string | null
  itemGroupName?: string | null
  defaultWarehouseName?: string | null
}

const ITEM_TYPE_LABEL: Record<string, string> = { RAW_MATERIAL: "원자재", SEMI_FINISHED: "반제품", FINISHED: "완제품", CONSUMABLE: "소모품" }

/** 품목 목록 엑셀: 화면의 현재 검색·필터 결과 전체(페이지 구분 없음). 내부 ID 는 넣지 않고, 텍스트 셀은 수식으로 해석되지 않게 저장한다. */
export async function downloadItemListExcel(rows: ItemListExcelRow[], scope: Array<[string, string]>): Promise<void> {
  const cells: ExcelCell[][] = rows.map((r) => [
    r.code, r.name, ITEM_TYPE_LABEL[r.itemType] ?? r.itemType, r.spec ?? "", r.uom, r.isLotTracked ? "Y" : "N", r.status === "ACTIVE" ? "Y" : "N",
    Number(r.safetyStock ?? 0),
    r.categoryName ?? "", r.itemGroupName ?? "", r.defaultWarehouseName ?? "",
  ])
  await downloadSafeExcel({
    filename: `품목목록_${kstDateStamp()}.xlsx`,
    sheetName: "품목",
    header: ["품목코드", "품목명", "품목유형", "규격", "단위", "LOT관리", "사용", "안전재고", "품목분류", "품목군", "기본창고"],
    rows: cells,
    scope: [...scope, ["행 수", rows.length], ["내려받은 시각", new Date().toLocaleString("ko-KR", { timeZone: "Asia/Seoul" })]],
  })
}
