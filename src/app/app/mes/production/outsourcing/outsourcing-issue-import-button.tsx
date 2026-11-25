"use client"

import { useState } from "react"
import { FileSpreadsheet } from "lucide-react"
import { Button } from "@/components/ui/button"
import { BulkImportDialog } from "@/components/common/bulk-import-dialog"
import { importOutsourceIssues, previewOutsourceIssueImport, type OutsourceIssueImportDoc } from "@/lib/actions/outsourcing-excel.actions"
import { formatQuantity } from "@/lib/utils"

const HEADER = ["문서키 *", "외주발주번호 *", "제조번호 *", "공정순서", "출고수량 *"]

async function downloadTemplate() {
  const XLSX = await import("xlsx")
  const wb = XLSX.utils.book_new()
  const ws = XLSX.utils.aoa_to_sheet([HEADER, ["※예시-1", "OS-20261201-001", "M-0001", 2, 100], ["※예시-1", "OS-20261201-001", "M-0002", 2, 50]])
  ws["!cols"] = HEADER.map(() => ({ wch: 20 }))
  XLSX.utils.book_append_sheet(wb, ws, "외주출고")
  const guide = XLSX.utils.aoa_to_sheet([
    ["항목", "필수", "설명"],
    ["문서키", "필수", "외주출고 1건을 구분하는 키. 같은 키의 행은 한 외주발주에 대한 출고이며 한 번에 등록되고, 한 줄이라도 실패하면 그 문서 전체가 등록되지 않습니다. 이미 등록한 키를 다시 올리면 중복 등록하지 않습니다."],
    ["외주발주번호", "필수", "등록된 외주발주(입고완료·종료·취소 제외). 같은 문서키의 행은 같은 번호여야 합니다."],
    ["제조번호", "필수", "출고할 재공(대기·진행·재작업 상태)의 제조번호."],
    ["공정순서", "선택", "같은 제조번호에 재공이 여러 개일 때 공정 순서로 특정합니다. 특정되지 않으면 오류로 알립니다."],
    ["출고수량", "필수", "재공 수량과 같아야 합니다(외주출고는 재공 전량 단위)."],
    ["한도", "", "한 번에 500행·100문서·2MB 이하."],
  ])
  guide["!cols"] = [{ wch: 14 }, { wch: 8 }, { wch: 100 }]
  XLSX.utils.book_append_sheet(wb, guide, "작성 안내")
  XLSX.writeFile(wb, "외주출고_일괄등록_양식.xlsx")
}

export function OutsourcingIssueImportButton() {
  const [open, setOpen] = useState(false)
  return (
    <>
      <Button size="sm" variant="outline" className="h-9 text-[13px] mr-2" onClick={() => setOpen(true)}>
        <FileSpreadsheet className="h-4 w-4 mr-1.5" />
        외주출고 엑셀 등록
      </Button>
      <BulkImportDialog<OutsourceIssueImportDoc>
        open={open}
        onOpenChange={setOpen}
        title="외주출고 엑셀 일괄 등록"
        description="양식을 내려받아 작성한 뒤 올리면 서버가 검증하고 미리보기를 보여 줍니다. 문서키마다 외주발주 1건에 대한 출고가 한 번에 등록됩니다."
        onDownloadTemplate={downloadTemplate}
        previewAction={previewOutsourceIssueImport}
        importAction={importOutsourceIssues}
        resultNoLabel="외주발주번호"
        describeDoc={(doc) => `${doc.orderNo}${doc.supplierName ? ` · ${doc.supplierName}` : ""} · 재공 ${doc.lines.length}건 · 합계 ${formatQuantity(doc.lines.reduce((s, l) => s + (l.qty ?? 0), 0))}`}
      />
    </>
  )
}
