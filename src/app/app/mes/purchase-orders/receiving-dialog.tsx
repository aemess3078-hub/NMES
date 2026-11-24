"use client"

import { useState, useEffect } from "react"
import { useRouter } from "next/navigation"
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogFooter,
} from "@/components/ui/dialog"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import { Textarea } from "@/components/ui/textarea"
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select"
import { Badge } from "@/components/ui/badge"
import { createReceivingInspection, getWarehousesForSite } from "@/lib/actions/receiving.actions"
import { ReceivingInspectionResult } from "@prisma/client"
import type { PurchaseOrderRow } from "./columns"
import { formatQuantity } from "@/lib/utils"
import {
  initialBatchState,
  isLocked,
  nextStateAfterAttempt,
  shouldSubmit,
  subtractQtyText,
  type ItemBatchState,
} from "@/lib/receiving-batch"

// ─── Types ────────────────────────────────────────────────────────────────────

interface ReceivingDialogProps {
  purchaseOrder: PurchaseOrderRow
  tenantId: string
  siteId: string
  open: boolean
  onClose: () => void
}

type ItemInspection = {
  itemId: string
  purchaseOrderItemId: string
  itemName: string
  itemCode: string
  isLotTracked: boolean
  defaultWarehouseId: string | null
  warehouseId: string   // 품목별 입고창고 (사용자 변경 가능)
  orderedQty: number
  receivedQty: number
  pendingQty: number
  // 입력값
  thisReceivedQty: string
  thisAcceptedQty: string
  thisRejectedQty: string
  result: ReceivingInspectionResult
  note: string
  lotNo: string  // 비워두면 isLotTracked 시 자동생성
  batch: ItemBatchState  // 품목별 처리 결과(성공 품목 잠금, 재시도 requestId)
}

const RESULT_OPTIONS: { label: string; value: ReceivingInspectionResult }[] = [
  { label: "합격", value: "PASS" },
  { label: "불합격", value: "FAIL" },
  { label: "조건부합격", value: "CONDITIONAL" },
]

// ─── Component ────────────────────────────────────────────────────────────────

type Warehouse = { id: string; code: string; name: string }

export function ReceivingDialog({
  purchaseOrder,
  tenantId,
  siteId,
  open,
  onClose,
}: ReceivingDialogProps) {
  const router = useRouter()
  const [isLoading, setIsLoading] = useState(false)
  const [warehouses, setWarehouses] = useState<Warehouse[]>([])

  const [inspections, setInspections] = useState<ItemInspection[]>(() =>
    purchaseOrder.items.map((item) => {
      const orderedQty = Number(item.qty)
      const receivedQty = Number(item.receivedQty)
      const pendingQty = Math.max(0, orderedQty - receivedQty)
      return {
        itemId: item.item.id,
        purchaseOrderItemId: item.id,
        itemName: item.item.name,
        itemCode: item.item.code,
        isLotTracked: item.item.isLotTracked ?? false,
        defaultWarehouseId: item.item.defaultWarehouseId ?? null,
        warehouseId: "",
        orderedQty,
        receivedQty,
        pendingQty,
        thisReceivedQty: String(pendingQty),
        thisAcceptedQty: String(pendingQty),
        thisRejectedQty: "0",
        result: "PASS",
        note: "",
        lotNo: "",
        batch: initialBatchState(),
      }
    })
  )
  const [errorMessage, setErrorMessage] = useState("")

  // 창고 로드 후 품목별 기본창고 적용 (site 일치 시 우선, 아니면 첫 창고 fallback)
  useEffect(() => {
    if (!open || !siteId) return
    getWarehousesForSite(siteId).then((whs) => {
      setWarehouses(whs)
      const whIds = new Set(whs.map((w) => w.id))
      const fallback = whs[0]?.id ?? ""
      setInspections((prev) =>
        prev.map((ins) => ({
          ...ins,
          warehouseId:
            ins.defaultWarehouseId && whIds.has(ins.defaultWarehouseId)
              ? ins.defaultWarehouseId
              : fallback,
        })),
      )
    })
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, siteId])

  function updateInspection(index: number, patch: Partial<ItemInspection>) {
    setInspections((prev) =>
      prev.map((item, i) => (i === index ? { ...item, ...patch } : item))
    )
  }

  async function handleSave() {
    if (isLoading) return // 더블클릭 방어(서버 멱등성과 함께 사용)
    setIsLoading(true)
    setErrorMessage("")
    let anyDone = false
    try {
      for (let index = 0; index < inspections.length; index += 1) {
        const ins = inspections[index]
        const received = parseFloat(ins.thisReceivedQty) || 0
        if (!shouldSubmit(ins.batch, received)) continue

        if (!ins.warehouseId) {
          setErrorMessage(`[${ins.itemCode}] ${ins.itemName}: 입고 창고를 선택해 주세요.`)
          return
        }

        let batch: ItemBatchState
        try {
          const result = await createReceivingInspection({
            requestId: ins.batch.requestId,
            purchaseOrderItemId: ins.purchaseOrderItemId,
            purchaseOrderId: purchaseOrder.id,
            warehouseId: ins.warehouseId,
            siteId,
            receivedQty: ins.thisReceivedQty.trim(),
            acceptedQty: ins.thisAcceptedQty.trim() || "0",
            rejectedQty: ins.thisRejectedQty.trim() || "0",
            result: ins.result,
            note: ins.note || undefined,
            lotNo: ins.lotNo.trim() || undefined,
          })
          batch = nextStateAfterAttempt(ins.batch, { kind: "response", result })
        } catch {
          batch = nextStateAfterAttempt(ins.batch, { kind: "exception" })
        }
        updateInspection(index, { batch })
        if (batch.status === "done") {
          anyDone = true
          continue
        }
        // 실패/불명: 창을 닫지 않고 입력값을 유지한 채 사유를 보여준다. 이미 성공한 품목은 잠겨 있다.
        setErrorMessage(`[${ins.itemCode}] ${ins.itemName}: ${batch.message ?? "저장하지 못했습니다."}`)
        return
      }
      onClose()
    } finally {
      setIsLoading(false)
      if (anyDone) router.refresh() // 서버 데이터(기입고·잔량) 갱신. 대화상자 입력 상태는 유지된다.
    }
  }

  return (
    <Dialog open={open} onOpenChange={(v) => !v && onClose()}>
      <DialogContent className="max-w-2xl max-h-[80vh] overflow-y-auto">
        <DialogHeader>
          <DialogTitle className="text-[18px] font-semibold">
            입고검사 — {purchaseOrder.orderNo}
          </DialogTitle>
        </DialogHeader>

        {/* 창고 안내 — 입고창고는 품목별로 지정 */}
        {warehouses.length === 0 ? (
          <p className="text-[13px] text-destructive">
            이 사이트에 등록된 창고가 없습니다. 로케이션 관리에서 창고를 먼저 추가해주세요.
          </p>
        ) : (
          <p className="text-[13px] text-muted-foreground">
            입고 창고는 품목별로 지정합니다. 품목 기본창고가 현재 입고 사이트와 같으면 자동 선택됩니다.
          </p>
        )}

        <div className="space-y-6 py-2">
          {inspections.map((ins, index) => (
            <fieldset
              key={ins.purchaseOrderItemId}
              disabled={isLocked(ins.batch) || isLoading}
              className={`min-w-0 rounded-lg border p-4 space-y-4 ${isLocked(ins.batch) ? "bg-muted/40 opacity-80" : ""}`}
            >
              {/* 품목 헤더 */}
              <div className="flex items-start gap-2">
                <div>
                  <div className="flex items-center gap-2">
                    <p className="text-[15px] font-medium">
                      [{ins.itemCode}] {ins.itemName}
                    </p>
                    {ins.isLotTracked && (
                      <Badge variant="outline" className="text-[11px] border-blue-300 text-blue-700 bg-blue-50 px-1.5 py-0">
                        LOT 관리
                      </Badge>
                    )}
                    {isLocked(ins.batch) && (
                      <Badge variant="outline" className="text-[11px] border-green-300 text-green-700 bg-green-50 px-1.5 py-0">
                        입고 완료
                      </Badge>
                    )}
                  </div>
                  <p className="text-[13px] text-muted-foreground mt-0.5">
                    발주 {formatQuantity(ins.orderedQty)} / 기입고 {formatQuantity(ins.receivedQty)} / 미입고 {formatQuantity(ins.pendingQty)}
                  </p>
                </div>
              </div>

              {/* LOT 번호 입력 — LOT 관리 품목만 표시 */}
              {ins.isLotTracked && (
                <div className="space-y-1.5">
                  <Label className="text-[13px]">
                    LOT 번호
                    <span className="ml-1 text-[11px] text-blue-600 font-normal">
                      (미입력 시 자동 발행)
                    </span>
                  </Label>
                  <Input
                    type="text"
                    value={ins.lotNo}
                    onChange={(e) => updateInspection(index, { lotNo: e.target.value })}
                    placeholder="자동 생성 예: 26A01-1 / 공급사 LOT 직접 입력 가능"
                    className="h-8 text-[13px] font-mono"
                  />
                  {!ins.lotNo && (
                    <p className="text-[12px] text-muted-foreground">
                      미입력 시 26A01-1 형식으로 자동 발행됩니다. 공급사 LOT가 있으면 직접 입력할 수 있습니다.
                    </p>
                  )}
                </div>
              )}

              {/* 품목별 입고창고 */}
              <div className="space-y-1.5">
                <Label className="text-[13px]">
                  입고 창고 <span className="text-destructive">*</span>
                  {ins.defaultWarehouseId &&
                    warehouses.some((w) => w.id === ins.defaultWarehouseId) &&
                    ins.warehouseId === ins.defaultWarehouseId && (
                      <span className="ml-1.5 text-[11px] font-normal text-blue-600">
                        품목 기본창고 적용됨
                      </span>
                    )}
                </Label>
                <Select
                  value={ins.warehouseId}
                  onValueChange={(v) => updateInspection(index, { warehouseId: v })}
                  disabled={warehouses.length === 0}
                >
                  <SelectTrigger className="h-8 text-[13px]">
                    <SelectValue placeholder="창고 선택" />
                  </SelectTrigger>
                  <SelectContent>
                    {warehouses.map((wh) => (
                      <SelectItem key={wh.id} value={wh.id} className="text-[13px]">
                        [{wh.code}] {wh.name}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </div>

              {/* 입력 폼 */}
              <div className="grid grid-cols-3 gap-3">
                <div className="space-y-1.5">
                  <Label className="text-[13px]">금회 입고수량</Label>
                  <Input
                    type="number"
                    min={0}
                    step={1}
                    value={ins.thisReceivedQty}
                    onChange={(e) => {
                      const v = e.target.value
                      updateInspection(index, {
                        thisReceivedQty: v,
                        thisAcceptedQty: v,
                        thisRejectedQty: "0",
                      })
                    }}
                    className="h-8 text-[13px]"
                  />
                </div>
                <div className="space-y-1.5">
                  <Label className="text-[13px]">합격수량</Label>
                  <Input
                    type="number"
                    min={0}
                    step={1}
                    value={ins.thisAcceptedQty}
                    onChange={(e) => {
                      updateInspection(index, {
                        thisAcceptedQty: e.target.value,
                        thisRejectedQty: subtractQtyText(ins.thisReceivedQty, e.target.value),
                      })
                    }}
                    className="h-8 text-[13px]"
                  />
                </div>
                <div className="space-y-1.5">
                  <Label className="text-[13px]">불합격수량</Label>
                  <Input
                    type="number"
                    min={0}
                    step={1}
                    value={ins.thisRejectedQty}
                    readOnly
                    className="h-8 text-[13px] bg-muted/50"
                  />
                </div>
              </div>

              <div className="grid grid-cols-2 gap-3">
                <div className="space-y-1.5">
                  <Label className="text-[13px]">판정</Label>
                  <Select
                    value={ins.result}
                    onValueChange={(v) =>
                      updateInspection(index, { result: v as ReceivingInspectionResult })
                    }
                  >
                    <SelectTrigger className="h-8 text-[13px]">
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      {RESULT_OPTIONS.map((opt) => (
                        <SelectItem key={opt.value} value={opt.value} className="text-[13px]">
                          {opt.label}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                </div>
                <div className="space-y-1.5">
                  <Label className="text-[13px]">비고</Label>
                  <Textarea
                    value={ins.note}
                    onChange={(e) => updateInspection(index, { note: e.target.value })}
                    className="h-8 text-[13px] resize-none"
                    placeholder="비고"
                  />
                </div>
              </div>
            </fieldset>
          ))}
        </div>

        {errorMessage && (
          <p role="alert" className="rounded-md border border-destructive/40 bg-destructive/5 px-3 py-2 text-[13px] text-destructive">
            {errorMessage}
          </p>
        )}

        <DialogFooter>
          <Button variant="outline" onClick={onClose} disabled={isLoading}>
            취소
          </Button>
          <Button onClick={handleSave} disabled={isLoading || warehouses.length === 0 || inspections.every((i) => isLocked(i.batch))}>
            {isLoading ? "저장 중..." : "저장"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
