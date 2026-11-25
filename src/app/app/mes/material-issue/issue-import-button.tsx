"use client"

import { useState } from "react"
import { FileSpreadsheet } from "lucide-react"
import { Button } from "@/components/ui/button"
import { BulkImportDialog } from "@/components/common/bulk-import-dialog"
import { importIssues, previewIssueImport, type IssueImportDoc } from "@/lib/actions/material-issue-excel.actions"
import { formatQuantity } from "@/lib/utils"

const HEADER = ["문서키 *", "작업지시번호 *", "자재코드 *", "창고코드 *", "LOT번호", "출고수량 *"]

async function downloadTemplate() {
  const XLSX = await import("xlsx")
  const wb = XLSX.utils.book_new()
  const ws = XLSX.utils.aoa_to_sheet([
    HEADER,
    ["※예시-1", "WO-20261201-001", "RM-001", "WH-01", "LOT-A", 30],
    ["※예시-1", "WO-20261201-001", "RM-001", "WH-01", "LOT-B", 20],
    ["※예시-1", "WO-20261201-001", "RM-009", "WH-01", "", 5],
  ])
  ws["!cols"] = HEADER.map(() => ({ wch: 18 }))
  XLSX.utils.book_append_sheet(wb, ws, "자재출고")
  const guide = XLSX.utils.aoa_to_sheet([
    ["항목", "필수", "설명"],
    ["문서키", "필수", "출고 1건을 구분하는 키. 같은 키의 행은 한 작업지시에 대한 출고이며 한 번에 처리되고, 한 줄이라도 실패하면 그 문서 전체가 출고되지 않습니다. 이미 등록한 키·내용을 다시 올리면 중복 출고하지 않습니다."],
    ["작업지시번호", "필수", "발행·진행중 상태의 작업지시. 같은 문서키의 행은 작업지시번호가 같아야 합니다."],
    ["자재코드", "필수", "작업지시 BOM 구성품. 필요량(계획수량 × BOM)에서 기출고를 뺀 잔량을 넘을 수 없습니다."],
    ["창고코드", "필수", "작업지시 사업장의 창고 코드."],
    ["LOT번호", "조건부", "LOT 관리 품목은 반드시 입력합니다. 자동으로 FIFO 출고하지 않으며, 비우면 FIFO 기준 제안만 오류 메시지로 알려 드립니다. 한 자재를 여러 LOT에서 출고하려면 LOT마다 행을 추가하세요(다중 LOT 분할 출고). 비관리 품목은 비워 주세요."],
    ["출고수량", "필수", "0보다 큰 숫자(소수 6자리 이내). 해당 LOT·창고의 가용수량을 넘을 수 없습니다."],
    ["한도", "", "한 번에 500행·100문서·2MB 이하."],
  ])
  guide["!cols"] = [{ wch: 14 }, { wch: 8 }, { wch: 100 }]
  XLSX.utils.book_append_sheet(wb, guide, "작성 안내")
  XLSX.writeFile(wb, "자재출고_일괄등록_양식.xlsx")
}

export function IssueImportButton() {
  const [open, setOpen] = useState(false)
  return (
    <>
      <Button variant="outline" onClick={() => setOpen(true)}>
        <FileSpreadsheet className="mr-2 h-4 w-4" />
        엑셀 일괄 출고
      </Button>
      <BulkImportDialog<IssueImportDoc>
        open={open}
        onOpenChange={setOpen}
        title="자재출고 엑셀 일괄 등록"
        description="양식을 내려받아 작성한 뒤 올리면 서버가 검증하고 LOT별 출고 내역을 미리 보여 줍니다. 등록할 때 서버가 다시 검증합니다."
        onDownloadTemplate={downloadTemplate}
        previewAction={previewIssueImport}
        importAction={importIssues}
        resultNoLabel="작업지시번호"
        describeDoc={(doc) =>
          `${doc.orderNo} · ` +
          doc.lines
            .map((l) => `${l.itemCode}${l.lotNo ? ` ${l.lotNo}` : ""}${l.warehouseCode ? `@${l.warehouseCode}` : ""} ${l.qty === null ? "-" : formatQuantity(l.qty)}${l.availableQty !== null ? ` (가용 ${formatQuantity(l.availableQty)})` : ""}`)
            .join(", ")
        }
      />
    </>
  )
}
