import Link from "next/link"
import { getTenantId } from "@/lib/auth"
import { isFeatureEnabled } from "@/lib/services/feature.service"
import { getStockCounts } from "@/lib/actions/stock-count.actions"
import { getTransferWarehouses } from "@/lib/actions/stock-transfer.actions"
import { StockCountList } from "./stock-count-list"

export const dynamic = "force-dynamic"

export default async function StockCountPage() {
  const tenantId = await getTenantId()
  const enabled = await isFeatureEnabled(tenantId, "INVENTORY")
  if (!enabled) {
    return (
      <div className="p-6">
        <p className="text-muted-foreground">이 기능은 활성화되어 있지 않습니다.</p>
      </div>
    )
  }
  const [counts, warehouses] = await Promise.all([getStockCounts(), getTransferWarehouses()])
  return (
    <div className="space-y-6">
      <div className="flex items-center justify-between">
        <div>
          <h1 className="text-[26px] font-semibold tracking-tight text-foreground">재고실사</h1>
          <p className="mt-1 text-[15px] text-muted-foreground">
            창고(또는 선택 품목)의 장부수량을 기준으로 실제수량을 입력하고, 관리자가 확정하면 차이수량만 재고조정 거래로 반영합니다. 실사 중에도 입출고·이동은 계속할 수 있습니다.
          </p>
        </div>
        <Link href="/app/mes/inventory" className="text-[14px] text-primary underline-offset-4 hover:underline">
          재고현황으로
        </Link>
      </div>
      <StockCountList counts={counts} warehouses={warehouses} />
    </div>
  )
}
