import Link from "next/link"
import { getTenantId } from "@/lib/auth"
import { isFeatureEnabled } from "@/lib/services/feature.service"
import { getStockTransferHistory } from "@/lib/actions/stock-transfer.actions"
import { TransferHistoryTable } from "./transfer-history-table"

export const dynamic = "force-dynamic"

export default async function StockTransferHistoryPage() {
  const tenantId = await getTenantId()
  const enabled = await isFeatureEnabled(tenantId, "INVENTORY")
  if (!enabled) {
    return (
      <div className="p-6">
        <p className="text-muted-foreground">이 기능은 활성화되어 있지 않습니다.</p>
      </div>
    )
  }
  const rows = await getStockTransferHistory({ limit: 200 })
  return (
    <div className="space-y-6">
      <div className="flex items-center justify-between">
        <div>
          <h1 className="text-[26px] font-semibold tracking-tight text-foreground">재고이동 이력</h1>
          <p className="mt-1 text-[15px] text-muted-foreground">
            창고 간 이동과 취소(역거래) 이력을 조회합니다. 이동 취소는 기존 거래를 지우지 않고 반대 방향 거래를 추가합니다.
          </p>
        </div>
        <Link href="/app/mes/inventory" className="text-[14px] text-primary underline-offset-4 hover:underline">
          재고현황으로
        </Link>
      </div>
      <TransferHistoryTable rows={rows} />
    </div>
  )
}
