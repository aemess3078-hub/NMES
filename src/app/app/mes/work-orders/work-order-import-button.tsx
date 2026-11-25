"use client"

import { useState } from "react"
import { FileSpreadsheet } from "lucide-react"
import { Button } from "@/components/ui/button"
import { BulkImportDialog } from "@/components/common/bulk-import-dialog"
import { importWorkOrders, previewWorkOrderImport, type WorkOrderImportDoc } from "@/lib/actions/work-order-excel.actions"
import { formatQuantity } from "@/lib/utils"

const HEADER = ["문서키 *", "품목코드 *", "수량 *", "납기일", "BOM버전", "라우팅코드"]

async function downloadTemplate() {
  const XLSX = await import("xlsx")
  const wb = XLSX.utils.book_new()
  const ws = XLSX.utils.aoa_to_sheet([HEADER, ["※예시-1", "FG-001", 100, "2026-12-01", "", ""], ["※예시-2", "FG-002", 50, "", "2", "RT-002"]])
  ws["!cols"] = HEADER.map(() => ({ wch: 18 }))
  XLSX.utils.book_append_sheet(wb, ws, "작업지시")
  const guide = XLSX.utils.aoa_to_sheet([
    ["항목", "필수", "설명"],
    ["문서키", "필수", "작업지시 1건을 구분하는 키(원하는 값). 한 키에 한 행만 입력하며, 이미 등록한 키를 다시 올리면 중복 등록하지 않고 건너뜁니다."],
    ["품목코드", "필수", "등록된 사용 중 품목. 기본 BOM(없으면 사용 중 BOM 이 하나일 때)과 기본 라우팅(없으면 사용 가능한 라우팅이 하나일 때)을 자동으로 씁니다. 하나로 정할 수 없으면 오류로 알립니다."],
    ["수량", "필수", "0보다 큰 숫자(소수 6자리 이내). 공정별 계획수량은 같은 값으로 만들어집니다."],
    ["납기일", "선택", "YYYY-MM-DD"],
    ["BOM버전 / 라우팅코드", "선택", "비워 두면 기본 BOM(없으면 사용 중 BOM 이 하나일 때)·기본 라우팅(없으면 하나일 때)을 씁니다. 기본으로 정할 수 없으면 오류가 나므로 이 열에 버전·코드를 입력하세요. 해당 품목에 없는 값이면 선택 가능한 목록과 함께 오류로 알립니다."],
    ["번호", "", "작업지시번호·제조번호는 화면 등록과 같은 규칙으로 자동 채번됩니다. 엑셀로 지정하지 않습니다. 상태는 '작성중'으로 등록됩니다."],
    ["한도", "", "한 번에 500행·100문서·2MB 이하. 수식은 계산하지 않고 값만 읽습니다."],
  ])
  guide["!cols"] = [{ wch: 12 }, { wch: 8 }, { wch: 100 }]
  XLSX.utils.book_append_sheet(wb, guide, "작성 안내")
  XLSX.writeFile(wb, "작업지시_일괄등록_양식.xlsx")
}

export function WorkOrderImportButton() {
  const [open, setOpen] = useState(false)
  return (
    <>
      <Button variant="outline" onClick={() => setOpen(true)}>
        <FileSpreadsheet className="mr-2 h-4 w-4" />
        엑셀 일괄 등록
      </Button>
      <BulkImportDialog<WorkOrderImportDoc>
        open={open}
        onOpenChange={setOpen}
        title="작업지시 엑셀 일괄 등록"
        description="양식을 내려받아 작성한 뒤 올리면 서버가 검증하고 미리보기를 보여 줍니다. 문서키마다 작업지시가 1건 만들어집니다."
        onDownloadTemplate={downloadTemplate}
        previewAction={previewWorkOrderImport}
        importAction={importWorkOrders}
        resultNoLabel="작업지시번호"
        describeDoc={(doc) => `${doc.itemName ?? doc.itemCode} · 수량 ${doc.qty === null ? "-" : formatQuantity(doc.qty)}${doc.dueDate ? ` · 납기 ${doc.dueDate}` : ""}${doc.bomVersion ? ` · BOM ${/^v/i.test(doc.bomVersion) ? doc.bomVersion : `v${doc.bomVersion}`}` : ""}${doc.routingCode ? ` · 라우팅 ${doc.routingCode}` : ""}`}
      />
    </>
  )
}
