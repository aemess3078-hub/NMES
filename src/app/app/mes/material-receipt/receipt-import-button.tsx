"use client"

import { useState } from "react"
import { FileSpreadsheet } from "lucide-react"
import { Button } from "@/components/ui/button"
import { BulkImportDialog } from "@/components/common/bulk-import-dialog"
import { importReceipts, previewReceiptImport, type ReceiptImportDoc } from "@/lib/actions/receiving-excel.actions"

const HEADER = ["문서키 *", "발주번호 *", "품목코드 *", "입고수량 *", "합격수량", "불합격수량", "창고코드 *", "LOT번호"]

async function downloadTemplate() {
  const XLSX = await import("xlsx")
  const wb = XLSX.utils.book_new()
  const ws = XLSX.utils.aoa_to_sheet([
    HEADER,
    ["※예시-1", "PO-20261201-001", "RM-001", 100, "", "", "WH-01", "SUP-LOT-0001"],
    ["※예시-1", "PO-20261201-001", "RM-002", 50, 48, 2, "WH-01", ""],
  ])
  ws["!cols"] = HEADER.map(() => ({ wch: 18 }))
  XLSX.utils.book_append_sheet(wb, ws, "자재입고")
  const guide = XLSX.utils.aoa_to_sheet([
    ["항목", "필수", "설명"],
    ["문서키", "필수", "입고 1건을 구분하는 키. 같은 키의 행은 한 발주에 대한 입고입니다. 이미 등록한 키·내용을 다시 올리면 중복 입고하지 않고, 중간에 끊겼다면 남은 줄만 이어서 처리합니다."],
    ["발주번호", "필수", "발주완료·부분입고 상태의 일반 발주(외주발주 제외). 같은 문서키의 행은 발주번호가 같아야 합니다."],
    ["품목코드", "필수", "발주에 포함된 품목. 같은 품목이 발주에 여러 줄이면 화면에서 입고해 주세요."],
    ["입고수량", "필수", "0보다 큰 숫자(소수 6자리 이내). 발주 잔여수량을 넘을 수 없습니다."],
    ["합격수량 / 불합격수량", "선택", "비우면 합격 = 입고수량. 합격 + 불합격 = 입고수량이어야 합니다."],
    ["창고코드", "필수", "발주 사업장의 창고 코드."],
    ["LOT번호", "조건부", "LOT 관리 품목: 직접 입력(공급사 LOT) 또는 비우면 자동 채번. 직접 입력 필수 품목은 반드시 입력. 이미 등록된 LOT번호·파일 안 중복은 오류입니다. LOT 비관리 품목은 비워 주세요."],
    ["한도", "", "한 번에 500행·100문서·2MB 이하."],
  ])
  guide["!cols"] = [{ wch: 18 }, { wch: 8 }, { wch: 100 }]
  XLSX.utils.book_append_sheet(wb, guide, "작성 안내")
  XLSX.writeFile(wb, "자재입고_일괄등록_양식.xlsx")
}

export function ReceiptImportButton() {
  const [open, setOpen] = useState(false)
  return (
    <>
      <Button variant="outline" onClick={() => setOpen(true)}>
        <FileSpreadsheet className="mr-2 h-4 w-4" />
        엑셀 일괄 입고
      </Button>
      <BulkImportDialog<ReceiptImportDoc>
        open={open}
        onOpenChange={setOpen}
        title="자재입고 엑셀 일괄 등록"
        description="양식을 내려받아 작성한 뒤 올리면 서버가 검증하고 미리보기를 보여 줍니다. 문서키마다 한 발주의 입고가 처리되며, 화면 입고와 같은 검증(잔량·LOT·창고)을 거칩니다."
        onDownloadTemplate={downloadTemplate}
        previewAction={previewReceiptImport}
        importAction={importReceipts}
        resultNoLabel="발주번호"
        describeDoc={(doc) =>
          `${doc.orderNo}${doc.supplierName ? ` · ${doc.supplierName}` : ""} · ` +
          doc.lines
            .map((l) => `${l.itemCode} ${l.receivedQty ?? "-"}${l.lotMode === "MANUAL" ? ` (LOT ${l.lotNo})` : l.lotMode === "AUTO" ? " (LOT 자동)" : ""}${l.done ? " [처리됨]" : ""}`)
            .join(", ")
        }
      />
    </>
  )
}
