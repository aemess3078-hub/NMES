"use client"

import { useState } from "react"
import { FileSpreadsheet } from "lucide-react"
import { Button } from "@/components/ui/button"
import { BulkImportDialog } from "@/components/common/bulk-import-dialog"
import { importSalesOrders, previewSalesOrderImport, type SalesOrderImportDoc } from "@/lib/actions/sales-order-excel.actions"
import { formatQuantity } from "@/lib/utils"

const HEADER = ["문서키 *", "고객코드 *", "수주일 *", "납기일 *", "품목코드 *", "수량 *", "단가", "품목납기", "비고"]

async function downloadTemplate() {
  const XLSX = await import("xlsx")
  const wb = XLSX.utils.book_new()
  // 양식 시트: 1행 헤더. 문서키가 ※ 로 시작하는 행은 등록에서 제외되므로 예시를 그대로 두어도 등록되지 않는다.
  const ws = XLSX.utils.aoa_to_sheet([
    HEADER,
    ["※예시-1", "CUST-001", "2026-11-01", "2026-12-01", "FG-001", 100, 1500, "", "예시 행(등록되지 않음)"],
    ["※예시-1", "CUST-001", "2026-11-01", "2026-12-01", "FG-002", 50, "", "2026-12-10", "같은 문서키 = 한 수주의 여러 품목"],
  ])
  ws["!cols"] = HEADER.map(() => ({ wch: 16 }))
  XLSX.utils.book_append_sheet(wb, ws, "수주")
  const guide = XLSX.utils.aoa_to_sheet([
    ["항목", "필수", "설명"],
    ["문서키", "필수", "같은 수주의 행을 묶는 키(원하는 값). 같은 키의 행은 한 수주의 품목이 됩니다. 이미 등록한 키를 다시 올리면 중복 등록하지 않고 건너뜁니다."],
    ["고객코드", "필수", "등록된 고객 코드. 같은 문서키의 모든 행에 같은 값"],
    ["수주일 / 납기일", "필수", "YYYY-MM-DD. 납기일은 수주일보다 빠를 수 없음"],
    ["품목코드", "필수", "등록된 사용 중 품목 코드. 한 수주에 같은 품목을 두 번 넣을 수 없음"],
    ["수량", "필수", "0보다 큰 숫자(소수 6자리 이내)"],
    ["단가 / 품목납기 / 비고", "선택", "비워 두면 입력하지 않음"],
    ["한도", "", "한 번에 500행·100문서·2MB 이하. 수식은 계산하지 않고 값만 읽습니다."],
    ["등록 규칙", "", "등록은 화면의 수주 등록과 같은 규칙을 거칩니다(번호 채번, 자동 확정, 권한, 감사로그)."],
  ])
  guide["!cols"] = [{ wch: 22 }, { wch: 8 }, { wch: 90 }]
  XLSX.utils.book_append_sheet(wb, guide, "작성 안내")
  XLSX.writeFile(wb, "수주_일괄등록_양식.xlsx")
}

export function SalesOrderImportButton() {
  const [open, setOpen] = useState(false)
  return (
    <>
      <Button variant="outline" onClick={() => setOpen(true)}>
        <FileSpreadsheet className="mr-2 h-4 w-4" />
        엑셀 일괄 등록
      </Button>
      <BulkImportDialog<SalesOrderImportDoc>
        open={open}
        onOpenChange={setOpen}
        title="수주 엑셀 일괄 등록"
        description="양식을 내려받아 작성한 뒤 올리면 서버가 검증하고 미리보기를 보여 줍니다. 같은 문서키의 행은 한 수주의 품목으로 등록됩니다."
        onDownloadTemplate={downloadTemplate}
        previewAction={previewSalesOrderImport}
        importAction={importSalesOrders}
        resultNoLabel="수주번호"
        describeDoc={(doc) => `${doc.customerName ?? doc.customerCode} · 수주일 ${doc.orderDate ?? "-"} · 납기 ${doc.deliveryDate ?? "-"} · 품목 ${doc.items.map((i) => `${i.itemCode} ${formatQuantity(i.qty)}`).join(", ") || "-"}`}
      />
    </>
  )
}

