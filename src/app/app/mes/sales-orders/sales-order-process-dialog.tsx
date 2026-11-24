"use client"

import { useState, useEffect, useRef, useTransition } from "react"
import { useRouter } from "next/navigation"
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogFooter,
} from "@/components/ui/dialog"
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select"
import { Button } from "@/components/ui/button"
import { Badge } from "@/components/ui/badge"
import { Label } from "@/components/ui/label"
import { Input } from "@/components/ui/input"
import { Loader2, PackageMinus, Factory, CheckCircle2, AlertTriangle, Info } from "lucide-react"
import { formatQuantity } from "@/lib/utils"
import {
  checkInventoryForSalesOrder,
  requestProductionFromSalesOrder,
  type ItemStockStatus,
} from "@/lib/actions/sales-order.actions"
import {
  createShipment,
  getAvailableFinishedGoodsLots,
  getWarehouses,
  type AvailableFinishedGoodsLot,
} from "@/lib/actions/shipment.actions"
import { getReplenishmentCandidates, requestReplenishmentProduction, type ReplenishmentCandidate } from "@/lib/actions/replenishment.actions"
import type { SalesOrderRow } from "./columns"

interface SalesOrderProcessDialogProps {
  open: boolean
  onOpenChange: (open: boolean) => void
  salesOrder: SalesOrderRow | null
  tenantId: string
  siteId: string
}

export function SalesOrderProcessDialog({
  open,
  onOpenChange,
  salesOrder,
  tenantId,
  siteId,
}: SalesOrderProcessDialogProps) {
  const router = useRouter()
  const [isPending, startTransition] = useTransition()
  const [loading, setLoading] = useState(false)
  const [stockStatus, setStockStatus] = useState<ItemStockStatus[]>([])
  const [warehouses, setWarehouses] = useState<{ id: string; name: string; code: string }[]>([])
  const [warehouseId, setWarehouseId] = useState("")
  const [lotSelections, setLotSelections] = useState<Record<string, string>>({})
  const [availableLots, setAvailableLots] = useState<Record<string, AvailableFinishedGoodsLot[]>>({})
  const [lotsLoading, setLotsLoading] = useState(false)
  const [shipmentError, setShipmentError] = useState<string | null>(null)
  // 생산의뢰 여유 수량·사유(수주+여유생산). 키: 수주품목 ID
  const [extraByItem, setExtraByItem] = useState<Record<string, { qty: string; reason: string }>>({})
  const [productionError, setProductionError] = useState<string | null>(null)
  // 같은 의뢰를 더블클릭·재시도해도 한 번만 처리되도록 서버에 보내는 요청 식별자
  const requestIdRef = useRef<string>("")
  // 보충생산(R-1): 폐기 확정으로 부족해진 수량. 키: 원본 생산계획 품목 ID
  const [replenishRows, setReplenishRows] = useState<ReplenishmentCandidate[]>([])
  const [replenishInput, setReplenishInput] = useState<Record<string, { qty: string; reason: string }>>({})
  const [replenishError, setReplenishError] = useState<string | null>(null)
  const replenishRequestIdRef = useRef<string>("")

  // 다이얼로그 오픈 시 재고 + 창고 목록 로드, 기본 창고 자동 선택
  useEffect(() => {
    if (!open || !salesOrder) return
    setLoading(true)
    setWarehouseId("")
    setLotSelections({})
    setAvailableLots({})
    setShipmentError(null)
    setExtraByItem({})
    setProductionError(null)
    setReplenishError(null)
    setReplenishInput({})
    replenishRequestIdRef.current = typeof crypto !== "undefined" && "randomUUID" in crypto ? crypto.randomUUID() : `rep-${Date.now()}-${Math.random().toString(36).slice(2)}`
    getReplenishmentCandidates(salesOrder.id).then((res) => setReplenishRows(res.success ? res.data : []))
    requestIdRef.current = typeof crypto !== "undefined" && "randomUUID" in crypto ? crypto.randomUUID() : `req-${Date.now()}-${Math.random().toString(36).slice(2)}`
    Promise.all([
      checkInventoryForSalesOrder(salesOrder.id, tenantId),
      getWarehouses(tenantId),
    ]).then(([stock, whs]) => {
      setStockStatus(stock)
      setWarehouses(whs)
      // 출하 가능한 첫 번째 품목의 defaultWarehouseId를 자동 선택
      const shippable = stock.filter((s) => s.shippableQty > 0)
      const defaultWhId = shippable.find((s) => s.defaultWarehouseId)?.defaultWarehouseId ?? null
      if (defaultWhId && whs.some((wh) => wh.id === defaultWhId)) {
        setWarehouseId(defaultWhId)
      }
      setLoading(false)
    })
  }, [open, salesOrder, tenantId])

  // 창고 변경 시 LOT 목록 로드 (LOT 관리 품목만)
  useEffect(() => {
    if (!open || !warehouseId) {
      setAvailableLots({})
      setLotSelections({})
      return
    }
    const lotTrackedIds = stockStatus
      .filter((s) => s.shippableQty > 0 && s.isLotTracked)
      .map((s) => s.itemId)
    if (lotTrackedIds.length === 0) return

    let cancelled = false
    setLotsLoading(true)
    setLotSelections({})
    setShipmentError(null)
    getAvailableFinishedGoodsLots(tenantId, warehouseId, lotTrackedIds)
      .then((result) => { if (!cancelled) setAvailableLots(result.lotsByItem) })
      .catch(() => { if (!cancelled) setAvailableLots({}) })
      .finally(() => { if (!cancelled) setLotsLoading(false) })
    return () => { cancelled = true }
  // eslint-disable-next-line react-hooks/exhaustive-deps -- stockStatus를 deps에 포함하면 초기 로드 시 무한 재호출 위험. warehouseId 변경 시에만 LOT 목록을 새로 불러오는 것이 의도된 동작
  }, [open, warehouseId, tenantId])

  if (!salesOrder) return null

  const shippableItems = stockStatus.filter((s) => s.shippableQty > 0)
  const shortageItems = stockStatus.filter((s) => s.shortageQty > 0)
  // 이미 생산계획에 충당된 수량은 다시 의뢰할 수 없다: 의뢰 수량 = min(부족수량, 아직 계획에 올리지 않은 수주 잔량)
  const requestItems = shortageItems
    .map((s) => ({ ...s, requestQty: Math.min(s.shortageQty, s.requestableQty) }))
    .filter((s) => s.requestQty > 0)
  const allFulfilled = stockStatus.length > 0 && stockStatus.every((s) => s.shortageQty === 0)
  const lotTrackedShippable = shippableItems.filter((s) => s.isLotTracked)
  const allLotsSelected = lotTrackedShippable.every((s) => !!lotSelections[s.itemId])
  const canShip = !!warehouseId && allLotsSelected

  const handleWarehouseChange = (id: string) => {
    setWarehouseId(id)
    setShipmentError(null)
  }

  const handleLotChange = (itemId: string, lotId: string) => {
    setLotSelections((prev) => ({ ...prev, [itemId]: lotId }))
    setShipmentError(null)
  }

  const handleShipment = () => {
    if (!canShip) return
    setShipmentError(null)
    startTransition(async () => {
      const shipmentItems = shippableItems.map((item) => ({
        salesOrderItemId: item.salesOrderItemId,
        itemId: item.itemId,
        qty: item.shippableQty,
        ...(item.isLotTracked ? { lotId: lotSelections[item.itemId] } : {}),
      }))
      try {
        await createShipment(tenantId, {
          salesOrderId: salesOrder.id,
          plannedDate: new Date(),
          warehouseId,
          items: shipmentItems,
        })
        router.refresh()
        onOpenChange(false)
        router.push(`/app/mes/shipments?salesOrderId=${encodeURIComponent(salesOrder.id)}`)
      } catch (e) {
        setShipmentError(e instanceof Error ? e.message : "출하요청 생성 중 오류가 발생했습니다.")
      }
    })
  }

  const replenishItems = replenishRows.filter((r) => r.outstandingQty > 0)
  const handleReplenishment = () => {
    setReplenishError(null)
    const payload = replenishItems.map((r) => {
      const input = replenishInput[r.planItemId]
      const qty = input && input.qty.trim() !== "" ? Number(input.qty) : r.outstandingQty
      return { planItemId: r.planItemId, qty, reason: input?.reason ?? "" }
    })
    if (payload.some((p) => !Number.isFinite(p.qty) || p.qty <= 0)) {
      setReplenishError("보충생산 수량은 0보다 큰 숫자로 입력해 주세요.")
      return
    }
    if (payload.some((p) => p.reason.trim() === "")) {
      setReplenishError("보충생산 사유를 입력해 주세요.")
      return
    }
    startTransition(async () => {
      const res = await requestReplenishmentProduction(salesOrder.id, payload, siteId, { requestId: replenishRequestIdRef.current })
      if (!res.success) {
        setReplenishError(res.error)
        return
      }
      alert(`보충생산 계획 ${res.data.planNo} 이(가) ${res.data.replayed ? "이미 생성되어 있습니다." : "생성되었습니다."}`)
      router.refresh()
      onOpenChange(false)
      router.push(`/app/mes/production-plan?salesOrderId=${encodeURIComponent(salesOrder.id)}`)
    })
  }

  const handleProduction = () => {
    setProductionError(null)
    const payload = requestItems.map((s) => {
      const extra = extraByItem[s.salesOrderItemId]
      const extraQty = extra && extra.qty.trim() !== "" ? Number(extra.qty) : 0
      return {
        salesOrderItemId: s.salesOrderItemId,
        itemId: s.itemId,
        qty: s.requestQty,
        extraQty,
        extraReason: extra?.reason ?? "",
      }
    })
    const invalid = payload.find((p) => !Number.isFinite(p.extraQty) || p.extraQty < 0)
    if (invalid) {
      setProductionError("여유 수량은 0 이상의 숫자로 입력해 주세요.")
      return
    }
    const missingReason = payload.find((p) => p.extraQty > 0 && p.extraReason.trim() === "")
    if (missingReason) {
      setProductionError("여유 생산 수량을 입력한 품목은 사유를 입력해야 합니다.")
      return
    }
    startTransition(async () => {
      const res = await requestProductionFromSalesOrder(salesOrder.id, payload, tenantId, siteId, { requestId: requestIdRef.current })
      if (!res.ok) {
        setProductionError(res.error ?? "생산의뢰를 처리하지 못했습니다.")
        return
      }
      alert(`생산계획 ${res.planNo} 이(가) ${res.replayed ? "이미 생성되어 있습니다." : "생성되었습니다."}`)
      router.refresh()
      onOpenChange(false)
      router.push(`/app/mes/production-plan?salesOrderId=${encodeURIComponent(salesOrder.id)}`)
    })
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-3xl">
        <DialogHeader>
          <DialogTitle className="text-[18px]">수주 처리</DialogTitle>
        </DialogHeader>

        <div className="space-y-5 py-2 max-h-[70vh] overflow-y-auto">
          {/* 수주 정보 */}
          <div className="rounded-lg bg-muted/50 p-3 space-y-1">
            <div className="text-[13px] text-muted-foreground">수주</div>
            <div className="text-[15px] font-medium">
              {salesOrder.orderNo}{" "}
              <span className="text-muted-foreground font-normal text-[14px]">
                — {salesOrder.customer.name}
              </span>
            </div>
            <div className="text-[13px] text-muted-foreground">
              납기일: {new Date(salesOrder.deliveryDate).toLocaleDateString("ko-KR")}
            </div>
          </div>

          {/* 재고 현황 테이블 */}
          <div className="space-y-2">
            <div className="text-[14px] font-medium">품목별 재고 현황</div>
            {loading ? (
              <div className="flex items-center justify-center py-8 text-muted-foreground gap-2">
                <Loader2 className="h-4 w-4 animate-spin" />
                <span className="text-[14px]">재고 조회 중...</span>
              </div>
            ) : (
              <div className="rounded-md border overflow-hidden">
                <div className="grid grid-cols-[1fr_80px_80px_80px_80px_80px_80px] bg-muted/30 border-b">
                  {["품목명", "수주수량", "출하완료", "잔여수량", "가용재고", "출하가능", "부족수량"].map((h) => (
                    <div key={h} className="py-2 px-3 text-[13px] font-medium text-muted-foreground text-right first:text-left">
                      {h}
                    </div>
                  ))}
                </div>
                {stockStatus.map((s) => (
                  <div
                    key={s.salesOrderItemId}
                    className="grid grid-cols-[1fr_80px_80px_80px_80px_80px_80px] items-center border-b last:border-0 hover:bg-muted/10"
                  >
                    <div className="py-2.5 px-3">
                      <div className="text-[14px] font-medium">{s.itemName}</div>
                      <div className="text-[12px] text-muted-foreground font-mono">
                        {s.itemCode} · {s.uom}
                        {s.isLotTracked && (
                          <span className="ml-1 text-blue-600">· LOT</span>
                        )}
                      </div>
                    </div>
                    <div className="py-2.5 px-3 text-[14px] text-right">{formatQuantity(s.orderedQty)}</div>
                    <div className="py-2.5 px-3 text-[14px] text-right text-muted-foreground">{formatQuantity(s.shippedQty)}</div>
                    <div className="py-2.5 px-3 text-[14px] text-right font-medium">{formatQuantity(s.remainingQty)}</div>
                    <div className={`py-2.5 px-3 text-[14px] text-right font-medium ${s.availableStock < s.remainingQty ? "text-amber-600" : "text-green-700"}`}>
                      {formatQuantity(s.availableStock)}
                    </div>
                    <div className="py-2.5 px-3 text-[14px] text-right text-green-700 font-medium">
                      {s.shippableQty > 0 ? formatQuantity(s.shippableQty) : "—"}
                    </div>
                    <div className={`py-2.5 px-3 text-[14px] text-right font-medium ${s.shortageQty > 0 ? "text-red-600" : "text-muted-foreground"}`}>
                      {s.shortageQty > 0 ? formatQuantity(s.shortageQty) : "—"}
                    </div>
                  </div>
                ))}
              </div>
            )}
          </div>

          {/* 출하요청 생성 */}
          {!loading && shippableItems.length > 0 && (
            <div className="rounded-lg border border-green-200 bg-green-50/50 p-4 space-y-4">
              <div className="flex items-center gap-2">
                <CheckCircle2 className="h-4 w-4 text-green-600" />
                <span className="text-[14px] font-medium text-green-800">
                  {allFulfilled ? "전체 출하 가능" : "일부 출하 가능"}
                </span>
                <Badge variant="outline" className="text-[12px] bg-green-100 text-green-700 border-green-200">
                  {shippableItems.length}개 품목
                </Badge>
              </div>

              {/* 출하 창고 선택 */}
              <div className="space-y-1.5">
                <Label className="text-[14px]">출하 창고</Label>
                <Select value={warehouseId} onValueChange={handleWarehouseChange}>
                  <SelectTrigger className="text-[14px] max-w-xs">
                    <SelectValue placeholder="창고 선택" />
                  </SelectTrigger>
                  <SelectContent>
                    {warehouses.map((wh) => (
                      <SelectItem key={wh.id} value={wh.id} className="text-[14px]">
                        [{wh.code}] {wh.name}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </div>

              {/* LOT 관리 품목 — LOT 선택 */}
              {lotTrackedShippable.length > 0 && (
                <div className="space-y-2">
                  <Label className="text-[14px]">LOT 선택</Label>
                  {!warehouseId ? (
                    <div className="flex items-center gap-1.5 text-[13px] text-amber-700">
                      <Info className="h-3.5 w-3.5 flex-shrink-0" />
                      출하 창고를 먼저 선택하면 LOT 목록이 표시됩니다.
                    </div>
                  ) : lotsLoading ? (
                    <div className="flex items-center gap-2 text-[13px] text-muted-foreground">
                      <Loader2 className="h-3.5 w-3.5 animate-spin" />
                      LOT 목록 조회 중...
                    </div>
                  ) : (
                    <div className="space-y-2">
                      {lotTrackedShippable.map((item) => {
                        const lots = availableLots[item.itemId] ?? []
                        const selectedLotId = lotSelections[item.itemId] ?? ""
                        const selectedLot = lots.find((l) => l.lotId === selectedLotId)
                        const isInsufficient = selectedLot && selectedLot.qtyAvailable < item.shippableQty

                        return (
                          <div key={item.itemId} className="rounded-md border bg-white p-2.5 space-y-1.5">
                            <div className="flex items-center justify-between">
                              <span className="text-[13px] font-medium">{item.itemName}</span>
                              <span className="text-[12px] text-muted-foreground">
                                출하 수량: {formatQuantity(item.shippableQty)} {item.uom}
                              </span>
                            </div>

                            {lots.length === 0 ? (
                              <div className="flex items-center gap-1.5 text-[13px] text-red-600">
                                <AlertTriangle className="h-3.5 w-3.5 flex-shrink-0" />
                                선택한 창고에 출하 가능한 LOT가 없습니다. 다른 창고를 선택하거나 출하등록 화면을 이용하세요.
                              </div>
                            ) : (
                              <div className="flex items-center gap-2">
                                <Select value={selectedLotId} onValueChange={(v) => handleLotChange(item.itemId, v)}>
                                  <SelectTrigger className="text-[13px] h-8 flex-1">
                                    <SelectValue placeholder="LOT 선택" />
                                  </SelectTrigger>
                                  <SelectContent>
                                    {lots.map((lot) => (
                                      <SelectItem key={lot.lotId} value={lot.lotId} className="text-[13px]">
                                        <span className="font-mono">{lot.lotNo}</span>
                                        <span className="ml-2 text-muted-foreground">
                                          · 가용 {formatQuantity(lot.qtyAvailable)} {item.uom}
                                          {lot.locationName ? ` · ${lot.locationName}` : ""}
                                        </span>
                                      </SelectItem>
                                    ))}
                                  </SelectContent>
                                </Select>
                                {selectedLot && (
                                  <span className={`text-[12px] whitespace-nowrap ${isInsufficient ? "text-red-600" : "text-green-700"}`}>
                                    가용 {formatQuantity(selectedLot.qtyAvailable)}
                                    {isInsufficient && " (부족)"}
                                  </span>
                                )}
                              </div>
                            )}
                          </div>
                        )
                      })}
                    </div>
                  )}
                </div>
              )}

              {/* 오류 메시지 */}
              {shipmentError && (
                <div className="flex items-start gap-1.5 rounded-md bg-red-50 border border-red-200 px-3 py-2 text-[13px] text-red-700">
                  <AlertTriangle className="h-3.5 w-3.5 mt-0.5 flex-shrink-0" />
                  {shipmentError}
                </div>
              )}

              {/* 버튼 및 안내 */}
              <div className="space-y-1.5">
                <Button
                  size="sm"
                  className="gap-1.5 bg-green-700 hover:bg-green-800"
                  onClick={handleShipment}
                  disabled={isPending || !canShip}
                >
                  {isPending ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <PackageMinus className="h-3.5 w-3.5" />}
                  출하요청 생성
                </Button>
                {!warehouseId && (
                  <p className="text-[13px] text-amber-700">출하 창고를 선택하세요.</p>
                )}
                {warehouseId && !allLotsSelected && lotTrackedShippable.length > 0 && (
                  <p className="text-[13px] text-amber-700">LOT 관리 품목의 LOT를 모두 선택해야 출하요청을 생성할 수 있습니다.</p>
                )}
              </div>
            </div>
          )}

          {/* 생산의뢰 생성 */}
          {!loading && shortageItems.length > 0 && (
            <div className="rounded-lg border border-amber-200 bg-amber-50/50 p-4 space-y-3">
              <div className="flex items-center gap-2">
                <AlertTriangle className="h-4 w-4 text-amber-600" />
                <span className="text-[14px] font-medium text-amber-800">재고 부족 — 생산의뢰 필요</span>
                <Badge variant="outline" className="text-[12px] bg-amber-100 text-amber-700 border-amber-200">
                  {shortageItems.length}개 품목
                </Badge>
              </div>
              {requestItems.length === 0 ? (
                <div className="text-[13px] text-amber-700">
                  부족 수량은 이미 생산계획에 충당되어 있어 추가로 의뢰할 수 없습니다. 생산 진행 상황은 생산계획에서 확인해 주세요.
                </div>
              ) : (
                <>
                  <div className="text-[13px] text-amber-700">
                    의뢰 수량만큼 생산계획(확정)이 생성되고, 수주 상태가 <strong>생산중</strong>으로 변경됩니다. 여유 생산이 필요하면 수량과 사유를 입력하세요.
                  </div>
                  <div className="space-y-2">
                    {requestItems.map((s) => {
                      const extra = extraByItem[s.salesOrderItemId] ?? { qty: "", reason: "" }
                      const hasExtra = extra.qty.trim() !== "" && Number(extra.qty) > 0
                      return (
                        <div key={s.salesOrderItemId} className="rounded-md border border-amber-200 bg-white p-3 space-y-2">
                          <div className="flex items-center justify-between gap-3 text-[14px]">
                            <span className="font-medium">{s.itemName}</span>
                            <span className="text-muted-foreground">
                              수주 충당 의뢰 <strong className="text-foreground">{formatQuantity(s.requestQty)}</strong> {s.uom}
                              {s.allocatedPlanQty > 0 && (
                                <span className="ml-2 text-[13px]">(기존 계획 충당 {formatQuantity(s.allocatedPlanQty)})</span>
                              )}
                            </span>
                          </div>
                          <div className="grid grid-cols-[120px_1fr] gap-2 items-center">
                            <Input
                              type="number"
                              min={0}
                              step="any"
                              placeholder="여유 수량"
                              aria-label={`${s.itemName} 여유 수량`}
                              value={extra.qty}
                              onChange={(e) => setExtraByItem((prev) => ({ ...prev, [s.salesOrderItemId]: { ...extra, qty: e.target.value } }))}
                              className="h-9 text-[14px]"
                            />
                            <Input
                              placeholder={hasExtra ? "여유 생산 사유 (필수)" : "여유 생산 사유"}
                              aria-label={`${s.itemName} 여유 생산 사유`}
                              value={extra.reason}
                              maxLength={200}
                              disabled={!hasExtra}
                              onChange={(e) => setExtraByItem((prev) => ({ ...prev, [s.salesOrderItemId]: { ...extra, reason: e.target.value } }))}
                              className="h-9 text-[14px]"
                            />
                          </div>
                        </div>
                      )
                    })}
                  </div>
                  {productionError && (
                    <div role="alert" className="flex items-start gap-1.5 rounded-md bg-red-50 border border-red-200 px-3 py-2 text-[13px] text-red-700">
                      <AlertTriangle className="h-3.5 w-3.5 mt-0.5 flex-shrink-0" />
                      {productionError}
                    </div>
                  )}
                  <Button
                    size="sm"
                    variant="outline"
                    className="gap-1.5 border-amber-400 text-amber-800 hover:bg-amber-100"
                    onClick={handleProduction}
                    disabled={isPending}
                  >
                    <Factory className="h-3.5 w-3.5" />
                    생산의뢰 생성
                  </Button>
                </>
              )}
            </div>
          )}

          {/* 보충생산 (폐기 확정으로 부족해진 수량) */}
          {!loading && replenishItems.length > 0 && (
            <div className="rounded-lg border border-rose-200 bg-rose-50/50 p-4 space-y-3">
              <div className="flex items-center gap-2">
                <AlertTriangle className="h-4 w-4 text-rose-600" />
                <span className="text-[14px] font-medium text-rose-800">폐기 확정으로 부족 — 보충생산 가능</span>
                <Badge variant="outline" className="text-[12px] bg-rose-100 text-rose-700 border-rose-200">
                  {replenishItems.length}건
                </Badge>
              </div>
              <div className="text-[13px] text-rose-700">
                폐기가 확정된 수량(여유 생산분이 먼저 흡수)만큼만 보충할 수 있습니다. 재작업·보류·외주 진행 중인 수량은 제외됩니다. 최초 생산계획은 수정되지 않습니다.
              </div>
              <div className="space-y-2">
                {replenishItems.map((r) => {
                  const input = replenishInput[r.planItemId] ?? { qty: "", reason: "" }
                  return (
                    <div key={r.planItemId} className="rounded-md border border-rose-200 bg-white p-3 space-y-2">
                      <div className="flex items-center justify-between gap-3 text-[14px]">
                        <span className="font-medium">{r.itemName} <span className="text-[13px] text-muted-foreground">({r.planNo}{r.isReplenishment ? " · 보충" : ""})</span></span>
                        <span className="text-muted-foreground">
                          폐기 {formatQuantity(r.scrappedQty)} · 부족 {formatQuantity(r.shortfallQty)} · 이미 요청 {formatQuantity(r.requestedQty)} ·{" "}
                          <strong className="text-foreground">보충 가능 {formatQuantity(r.outstandingQty)}</strong> {r.uom}
                        </span>
                      </div>
                      <div className="grid grid-cols-[120px_1fr] gap-2 items-center">
                        <Input
                          type="number"
                          min={0}
                          step="any"
                          placeholder={String(r.outstandingQty)}
                          aria-label={`${r.itemName} 보충생산 수량`}
                          value={input.qty}
                          onChange={(e) => setReplenishInput((prev) => ({ ...prev, [r.planItemId]: { ...input, qty: e.target.value } }))}
                          className="h-9 text-[14px]"
                        />
                        <Input
                          placeholder="보충생산 사유 (필수)"
                          aria-label={`${r.itemName} 보충생산 사유`}
                          value={input.reason}
                          maxLength={200}
                          onChange={(e) => setReplenishInput((prev) => ({ ...prev, [r.planItemId]: { ...input, reason: e.target.value } }))}
                          className="h-9 text-[14px]"
                        />
                      </div>
                    </div>
                  )
                })}
              </div>
              {replenishError && (
                <div role="alert" className="flex items-start gap-1.5 rounded-md bg-red-50 border border-red-200 px-3 py-2 text-[13px] text-red-700">
                  <AlertTriangle className="h-3.5 w-3.5 mt-0.5 flex-shrink-0" />
                  {replenishError}
                </div>
              )}
              <Button size="sm" variant="outline" className="gap-1.5 border-rose-400 text-rose-800 hover:bg-rose-100" onClick={handleReplenishment} disabled={isPending}>
                <Factory className="h-3.5 w-3.5" />
                보충생산 의뢰
              </Button>
            </div>
          )}

          {/* 처리 완료 */}
          {!loading && stockStatus.length > 0 && shippableItems.length === 0 && shortageItems.length === 0 && (
            <div className="flex items-center gap-2 rounded-md bg-muted/50 p-3">
              <CheckCircle2 className="h-4 w-4 text-green-600" />
              <span className="text-[14px] text-muted-foreground">모든 품목이 출하 완료되었습니다.</span>
            </div>
          )}
        </div>

        <DialogFooter>
          <Button variant="outline" onClick={() => onOpenChange(false)} disabled={isPending}>
            닫기
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
