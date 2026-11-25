"use client"

import { useMemo, useState } from "react"
import { AlertTriangle } from "lucide-react"
import { DataTable } from "@/components/common/data-table"
import { getGroupedInventoryColumns } from "./columns"
import type { GroupedInventoryStock } from "@/lib/actions/inventory.actions"
import { exportStockResult } from "@/lib/actions/inventory-stock-search.actions"
import type { StockPageResult } from "@/lib/inventory/stock-query.server"
import { StockPager, StockSearchToolbar, StockTotalsNote, type StockFilterState } from "./stock-search-toolbar"
import { downloadInventoryExcel } from "./inventory-excel-download"
import { useUserRole } from "@/lib/contexts/user-role-context"
import { StockAdjustmentDialog } from "./stock-adjustment-dialog"
import { StockTransferDialog } from "./stock-transfer-dialog"
import { formatQuantity } from "@/lib/utils"

interface Site {
  id: string
  code: string
  name: string
}

// ── LOT/창고별 상세 (행 아래 inline 펼침) ──────────────────────────────────────

function InventoryDetailContent({ item }: { item: GroupedInventoryStock }) {
  const role = useUserRole()
  const canAdjust = role === "OWNER" || role === "ADMIN" || role === "MANAGER"

  // item.balances 는 이미 site/warehouse 필터 적용 후 전달된 데이터
  const unlottedRows = item.isLotTracked
    ? item.balances.filter((b) => !b.lotId && b.qtyOnHand > 0)
    : []
  const displayRows = item.isLotTracked
    ? item.balances.filter((b) => b.lotId)
    : item.balances

  return (
    <div className="border-l-2 border-blue-300 bg-blue-50/30 px-4 py-3">
      <p className="mb-2 text-[13px] font-semibold text-foreground">
        [{item.itemCode}] {item.itemName} &middot;{" "}
        {item.isLotTracked ? "LOT별 재고" : "창고별 재고"}
      </p>

      {/* LOT 미지정 경고 — LOT 관리 품목에만 표시 */}
      {unlottedRows.length > 0 && (
        <div className="mb-3 flex items-start gap-2 rounded-lg border border-amber-300 bg-amber-50 px-3 py-2.5">
          <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-amber-600" />
          <div>
            <p className="text-[13px] font-semibold text-amber-800">LOT 미지정 재고 있음</p>
            <p className="text-[12px] text-amber-700">
              이 품목은 LOT 관리 대상이지만 LOT가 지정되지 않은 재고가 있어 출고 대상에서 제외됩니다.
            </p>
            {unlottedRows.map((b) => (
              <p key={b.balanceId} className="mt-1 font-mono text-[12px] text-amber-700">
                [{b.warehouseCode}] {b.warehouseName} — 현재고{" "}
                {formatQuantity(b.qtyOnHand)} {item.uom}
              </p>
            ))}
          </div>
        </div>
      )}

      {/* 비LOT 품목 안내 */}
      {!item.isLotTracked && (
        <p className="mb-2 text-[12px] text-muted-foreground">
          LOT 관리를 사용하지 않는 품목입니다. 창고별 재고만 표시됩니다.
        </p>
      )}

      {/* 상세 테이블 */}
      {displayRows.length > 0 ? (
        <div className="overflow-x-auto rounded-lg border bg-white">
          <table className="w-full min-w-[560px] text-[13px]">
            <thead>
              <tr className="border-b bg-muted/30">
                <th className="px-3 py-2 text-left font-medium text-muted-foreground">
                  LOT 번호
                </th>
                <th className="px-3 py-2 text-left font-medium text-muted-foreground">
                  창고 / 사이트
                </th>
                <th className="px-3 py-2 text-right font-medium text-muted-foreground">
                  현재고
                </th>
                <th className="px-3 py-2 text-right font-medium text-muted-foreground">
                  가용재고
                </th>
                <th className="px-3 py-2 text-right font-medium text-muted-foreground">
                  보류재고
                </th>
                {canAdjust && (
                  <th className="px-3 py-2 text-right font-medium text-muted-foreground">
                    조정
                  </th>
                )}
              </tr>
            </thead>
            <tbody>
              {displayRows.map((b) => (
                <tr key={b.balanceId} className="border-b last:border-0 hover:bg-muted/10">
                  <td className="px-3 py-2 font-mono">
                    {item.isLotTracked ? (
                      <span className="text-blue-700">{b.lotNo ?? "-"}</span>
                    ) : (
                      <span className="text-muted-foreground">LOT 미적용</span>
                    )}
                  </td>
                  <td className="px-3 py-2">
                    <div className="font-medium">
                      [{b.warehouseCode}] {b.warehouseName}
                    </div>
                    <div className="text-[12px] text-muted-foreground">{b.siteName}</div>
                  </td>
                  <td className="px-3 py-2 text-right tabular-nums font-semibold">
                    {formatQuantity(b.qtyOnHand)}
                  </td>
                  <td
                    className={`px-3 py-2 text-right tabular-nums font-semibold ${
                      b.qtyAvailable <= 0 ? "text-red-600" : "text-emerald-700"
                    }`}
                  >
                    {formatQuantity(b.qtyAvailable)}
                  </td>
                  <td className="px-3 py-2 text-right tabular-nums text-muted-foreground">
                    {b.qtyHold > 0 ? formatQuantity(b.qtyHold) : "-"}
                  </td>
                  {canAdjust && (
                    <td className="px-3 py-2 text-right">
                      <div className="flex items-center justify-end gap-2">
                        <StockTransferDialog
                              target={{
                                balanceId: b.balanceId,
                                itemId: item.itemId,
                                itemCode: item.itemCode,
                                itemName: item.itemName,
                                uom: item.uom,
                                siteName: b.siteName,
                                warehouseId: b.warehouseId,
                                warehouseCode: b.warehouseCode,
                                warehouseName: b.warehouseName,
                                lotNo: b.lotNo,
                                qtyOnHand: b.qtyOnHand,
                                qtyAvailable: b.qtyAvailable,
                              }}
                            />
                        <StockAdjustmentDialog
                        target={{
                          balanceId: b.balanceId,
                          itemId: item.itemId,
                          itemCode: item.itemCode,
                          itemName: item.itemName,
                          uom: item.uom,
                          siteId: b.siteId,
                          siteName: b.siteName,
                          warehouseId: b.warehouseId,
                          warehouseCode: b.warehouseCode,
                          warehouseName: b.warehouseName,
                          lotId: b.lotId,
                          lotNo: b.lotNo,
                          qtyOnHand: b.qtyOnHand,
                        }}
                      />
                      </div>
                    </td>
                  )}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ) : (
        unlottedRows.length === 0 && (
          <p className="py-3 text-center text-[14px] text-muted-foreground">
            재고 상세가 없습니다.
          </p>
        )
      )}
    </div>
  )
}

// ── 메인 테이블 컴포넌트 ──────────────────────────────────────────────────
// 검색·필터·정렬·페이지는 서버가 처리한다(URL 쿼리). 이 컴포넌트는 서버가 내려준 한 페이지를 보여 주고 조건 변경을 URL 에 반영한다.

interface InventoryDataTableProps {
  result: StockPageResult
  state: StockFilterState
  sites: Site[]
  warehouses: Array<{ id: string; name: string; siteId: string }>
}

const ITEM_TYPE_OPTIONS = [
  { label: "원자재", value: "RAW_MATERIAL" },
  { label: "반제품", value: "SEMI_FINISHED" },
  { label: "완제품", value: "FINISHED" },
  { label: "소모품", value: "CONSUMABLE" },
]

export function InventoryDataTable({ result, state, sites, warehouses }: InventoryDataTableProps) {
  const columns = useMemo(() => getGroupedInventoryColumns().map((c) => ({ ...c, enableSorting: false })), [])
  const [exporting, setExporting] = useState(false)
  const [exportError, setExportError] = useState<string | null>(null)

  async function handleExport() {
    setExporting(true)
    setExportError(null)
    try {
      const response = await exportStockResult({
        scope: "ALL", q: state.q, siteId: state.siteId, warehouseId: state.warehouseId, includeZero: state.includeZero, itemTypes: state.itemTypes, sort: state.sort as never, dir: state.dir,
      })
      if (!response.success) return setExportError(response.error)
      await downloadInventoryExcel(
        response.data.groups.map((g) => ({ itemCode: g.itemCode, itemName: g.itemName, itemType: g.itemType, itemSpec: g.itemSpec, uom: g.uom, balances: g.balances })),
        [
          ["내려받은 범위", "조회 조건에 맞는 전체 결과 (현재 페이지만이 아님)"],
          ["검색어", state.q || "(없음)"],
          ["사업장", state.siteId === "all" || !state.siteId ? "전체" : (sites.find((x) => x.id === state.siteId)?.name ?? state.siteId)],
          ["창고", state.warehouseId === "all" || !state.warehouseId ? "전체" : (warehouses.find((x) => x.id === state.warehouseId)?.name ?? state.warehouseId)],
          ["품목유형", state.itemTypes.length ? state.itemTypes.map((t) => ITEM_TYPE_OPTIONS.find((o) => o.value === t)?.label ?? t).join(", ") : "전체"],
          ["재고 0 포함", state.includeZero ? "포함" : "제외"],
          ["품목 수", String(response.data.groupsCount)],
        ],
      )
    } finally {
      setExporting(false)
    }
  }

  return (
    <div className="space-y-4">
      <StockSearchToolbar
        state={state}
        sites={sites}
        warehouses={warehouses}
        itemTypeOptions={ITEM_TYPE_OPTIONS}
        placeholder="품목코드 / 품목명 / 규격 / LOT / 창고 검색"
        onExport={handleExport}
        exporting={exporting}
      />
      {exportError && <p className="text-[14px] text-red-600" role="alert">{exportError}</p>}
      <StockTotalsNote query={result.query} total={result.total} totals={result.totals} pageTotals={result.pageTotals} uomNote="품목마다 단위가 다를 수 있습니다" />

      {/* 품목 그룹 테이블 — 행 클릭 시 inline 펼침 */}
      <DataTable
        columns={columns}
        data={result.groups as GroupedInventoryStock[]}
        pageSize={100}
        expandOnRowClick
        renderExpandedRow={(row) => <InventoryDetailContent item={row} />}
      />
      <StockPager state={state} page={result.page} totalPages={result.totalPages} />
    </div>
  )
}
