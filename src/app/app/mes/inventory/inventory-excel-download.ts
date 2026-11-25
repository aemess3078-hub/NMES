import { downloadSafeExcel, type ExcelCell } from "@/lib/excel/safe-export"
import { kstDateStamp } from "@/lib/export-excel"

export type InventoryExcelBalance = {
  siteName?: string
  warehouseCode: string
  warehouseName: string
  lotNo: string | null
  qtyOnHand: number
  qtyAvailable: number
  qtyHold: number
}
export type InventoryExcelGroup = {
  itemCode: string
  itemName: string
  itemType: string
  itemSpec: string | null
  uom: string
  balances: InventoryExcelBalance[]
}

const ITEM_TYPE_LABEL: Record<string, string> = {
  RAW_MATERIAL: "원자재",
  SEMI_FINISHED: "반제품",
  FINISHED: "완제품",
  CONSUMABLE: "소모품",
}

/**
 * 재고현황 엑셀: 화면에 보이는 행(현재 검색·필터·재고 0 포함 조건)을 LOT·창고 단위로 그대로 내려받는다.
 * 수량은 숫자 셀이며 화면과 같은 소수 6자리 정밀도를 유지한다. 내부 식별자(ID)는 넣지 않는다.
 */
export async function downloadInventoryExcel(groups: InventoryExcelGroup[], scopeLines: Array<[string, string]>): Promise<void> {
  const rows: ExcelCell[][] = []
  for (const group of groups) {
    for (const b of group.balances) {
      rows.push([
        group.itemCode,
        group.itemName,
        ITEM_TYPE_LABEL[group.itemType] ?? group.itemType,
        group.itemSpec ?? "",
        group.uom,
        b.siteName ?? "",
        b.warehouseName,
        b.lotNo ?? "",
        b.qtyOnHand,
        b.qtyAvailable,
        b.qtyHold,
      ])
    }
  }
  await downloadSafeExcel({
    filename: `재고현황_${kstDateStamp()}.xlsx`,
    sheetName: "재고현황",
    header: ["품목코드", "품목명", "품목유형", "규격", "단위", "사업장", "창고", "LOT 번호", "현재고", "가용재고", "보류수량"],
    rows,
    numericColumns: [8, 9, 10],
    scope: [...scopeLines, ["행 수", rows.length], ["내려받은 시각", new Date().toLocaleString("ko-KR", { timeZone: "Asia/Seoul" })]],
  })
}
