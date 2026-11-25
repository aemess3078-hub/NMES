import { getCurrentUser, getTenantId } from "@/lib/auth"
import { canAccessFullUserManagement } from "@/lib/developer"
import { isFeatureEnabled } from "@/lib/services/feature.service"
import { getStockFilters, getStockPage } from "@/lib/actions/inventory-stock-search.actions"
import { parseStockSearchParams } from "@/lib/inventory/stock-search-params"
import Link from "next/link"
import { InventoryDataTable } from "./inventory-data-table"
import { OpeningStockImportButton } from "./opening-stock-import-button"

export const dynamic = "force-dynamic"

export default async function InventoryPage({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const tenantId = await getTenantId()
  const state = parseStockSearchParams(await searchParams)
  const enabled = await isFeatureEnabled(tenantId, "INVENTORY")

  if (!enabled) {
    return (
      <div className="p-6">
        <p className="text-muted-foreground">이 기능은 활성화되어 있지 않습니다.</p>
      </div>
    )
  }

  const currentUser = await getCurrentUser()
  const canImportOpeningStock = canAccessFullUserManagement(currentUser)
  const [result, filters] = await Promise.all([
    getStockPage({ scope: "ALL", q: state.q, siteId: state.siteId, warehouseId: state.warehouseId, includeZero: state.includeZero, itemTypes: state.itemTypes, page: state.page, sort: state.sort, dir: state.dir }),
    getStockFilters(),
  ])

  return (
    <div className="space-y-6">
      <div className="flex items-center justify-between">
        <div>
          <h1 className="text-[26px] font-semibold tracking-tight text-foreground">
            재고현황
          </h1>
          <p className="text-[15px] text-muted-foreground mt-1">
            전체 품목의 재고현황을 조회합니다. 품목 행을 클릭하면 LOT/창고별 상세 재고가 펼쳐집니다.
          </p>
        </div>
        <div className="flex items-center gap-4">
          {canImportOpeningStock && <OpeningStockImportButton />}
          <Link href="/app/mes/inventory/stock-count" className="text-[14px] text-primary underline-offset-4 hover:underline">
            재고실사
          </Link>
          <Link href="/app/mes/inventory/transfers" className="text-[14px] text-primary underline-offset-4 hover:underline">
            재고이동 이력
          </Link>
        </div>
      </div>
      <InventoryDataTable result={result} state={{ ...state, page: result.page }} sites={filters.sites} warehouses={filters.warehouses} />
    </div>
  )
}
