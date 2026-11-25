"use client"

import { useState } from "react"
import { FileSpreadsheet } from "lucide-react"
import { Button } from "@/components/ui/button"
import { BulkImportDialog } from "@/components/common/bulk-import-dialog"
import { importOpeningStock, previewOpeningStockImport, type OpeningStockDoc } from "@/lib/actions/opening-stock-excel.actions"
import { formatQuantity } from "@/lib/utils"

const HEADER = ["문서키 *", "품목코드 *", "창고코드 *", "LOT번호", "수량 *"]

async function downloadTemplate() {
  const XLSX = await import("xlsx")
  const wb = XLSX.utils.book_new()
  const ws = XLSX.utils.aoa_to_sheet([HEADER, ["※예시-1", "FG-001", "WH-01", "", 120], ["※예시-1", "FG-002", "WH-01", "LOT-20261201-A", 40]])
  ws["!cols"] = HEADER.map(() => ({ wch: 20 }))
  XLSX.utils.book_append_sheet(wb, ws, "기초재고")
  const guide = XLSX.utils.aoa_to_sheet([
    ["항목", "필수", "설명"],
    ["사용 권한", "", "개발자 또는 소유자만 등록할 수 있습니다."],
    ["문서키", "필수", "등록 1건을 구분하는 키. 같은 키의 행은 한 번에 등록되고, 한 줄이라도 오류가 있으면 그 문서는 등록되지 않습니다. 이미 등록한 키·내용을 다시 올리면 중복 등록하지 않습니다."],
    ["품목코드 / 창고코드", "필수", "등록된 사용 중 품목과 창고."],
    ["LOT번호", "조건부", "LOT 관리 품목은 필수(이미 있는 LOT번호는 불가). LOT 비관리 품목은 비워 주세요."],
    ["수량", "필수", "0보다 큰 숫자(소수 6자리 이내)."],
    ["중요", "", "이미 해당 창고에서 재고 거래(이전 기초재고 포함)가 있는 품목은 등록할 수 없습니다. 현재고를 덮어쓰지 않으며, 틀리게 등록했다면 재고실사로 차이를 조정하세요."],
    ["한도", "", "한 번에 500행·100문서·2MB 이하."],
  ])
  guide["!cols"] = [{ wch: 18 }, { wch: 8 }, { wch: 100 }]
  XLSX.utils.book_append_sheet(wb, guide, "작성 안내")
  XLSX.writeFile(wb, "기초재고_일괄등록_양식.xlsx")
}

export function OpeningStockImportButton() {
  const [open, setOpen] = useState(false)
  return (
    <>
      <Button variant="outline" size="sm" className="h-9 text-[14px]" onClick={() => setOpen(true)}>
        <FileSpreadsheet className="mr-2 h-4 w-4" />
        기초재고 엑셀 등록
      </Button>
      <BulkImportDialog<OpeningStockDoc>
        open={open}
        onOpenChange={setOpen}
        title="기초재고 엑셀 등록"
        description="개발자·소유자 전용입니다. 현재고를 덮어쓰지 않고 입고 거래로 기록하며, 이미 재고 거래가 있는 품목·창고는 등록되지 않습니다."
        onDownloadTemplate={downloadTemplate}
        previewAction={previewOpeningStockImport}
        importAction={importOpeningStock}
        resultNoLabel="문서키"
        describeDoc={(doc) =>
          doc.lines
            .map((l) => `${l.itemCode}${l.lotNo ? ` (${l.lotNo})` : ""}@${l.warehouseCode} ${l.qty === null ? "-" : formatQuantity(l.qty)}`)
            .join(", ")
        }
      />
    </>
  )
}
