"use client"

import { useState, useTransition } from "react"
import { useRouter } from "next/navigation"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import { Badge } from "@/components/ui/badge"
import {
  Dialog,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog"
import { reverseInventoryTransfer, type StockTransferHistoryRow } from "@/lib/actions/stock-transfer.actions"
import { formatQuantity } from "@/lib/utils"

export function TransferHistoryTable({ rows }: { rows: StockTransferHistoryRow[] }) {
  const router = useRouter()
  const [target, setTarget] = useState<StockTransferHistoryRow | null>(null)
  const [reason, setReason] = useState("")
  const [error, setError] = useState<string | null>(null)
  const [isPending, startTransition] = useTransition()

  function close() {
    setTarget(null)
    setReason("")
    setError(null)
  }

  function submit() {
    if (!target) return
    if (!reason.trim()) {
      setError("취소 사유를 입력해 주세요.")
      return
    }
    startTransition(async () => {
      const result = await reverseInventoryTransfer({ transactionId: target.id, reason })
      if (!result.success) {
        setError(result.error ?? "취소하지 못했습니다.")
        return
      }
      close()
      router.refresh()
    })
  }

  return (
    <>
      <div className="overflow-x-auto rounded-lg border bg-card">
        <table className="w-full text-[14px]">
          <thead className="bg-muted/50 text-left text-[13px] text-muted-foreground">
            <tr>
              <th className="px-3 py-2.5 font-medium">이동번호</th>
              <th className="px-3 py-2.5 font-medium">일시</th>
              <th className="px-3 py-2.5 font-medium">구분</th>
              <th className="px-3 py-2.5 font-medium">품목</th>
              <th className="px-3 py-2.5 font-medium">LOT</th>
              <th className="px-3 py-2.5 text-right font-medium">수량</th>
              <th className="px-3 py-2.5 font-medium">출발 → 도착</th>
              <th className="px-3 py-2.5 font-medium">비고</th>
              <th className="px-3 py-2.5" />
            </tr>
          </thead>
          <tbody>
            {rows.length === 0 && (
              <tr>
                <td colSpan={9} className="px-3 py-10 text-center text-muted-foreground">
                  재고이동 이력이 없습니다.
                </td>
              </tr>
            )}
            {rows.map((row) => (
              <tr key={row.id} className="border-t align-top">
                <td className="px-3 py-2.5 font-medium">{row.txNo}</td>
                <td className="px-3 py-2.5 whitespace-nowrap">{new Date(row.txAt).toLocaleString("ko-KR")}</td>
                <td className="px-3 py-2.5">
                  {row.kind === "REVERSAL" ? <Badge variant="outline">이동 취소</Badge> : row.reversed ? <Badge variant="secondary">취소됨</Badge> : <Badge>이동</Badge>}
                </td>
                <td className="px-3 py-2.5">
                  {row.itemName}
                  <span className="block text-[13px] text-muted-foreground">{row.itemCode}</span>
                </td>
                <td className="px-3 py-2.5">{row.lotNo ?? "-"}</td>
                <td className="px-3 py-2.5 text-right tabular-nums">{formatQuantity(row.qty)}</td>
                <td className="px-3 py-2.5 whitespace-nowrap">
                  {row.fromWarehouse} → {row.toWarehouse}
                </td>
                <td className="max-w-[320px] px-3 py-2.5 text-[13px] text-muted-foreground">{row.note}</td>
                <td className="px-3 py-2.5 text-right">
                  {row.kind === "TRANSFER" && !row.reversed && (
                    <Button variant="outline" size="sm" className="h-8 text-[13px]" onClick={() => setTarget(row)}>
                      이동 취소
                    </Button>
                  )}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>

      <Dialog open={!!target} onOpenChange={(open) => { if (!open) close() }}>
        <DialogContent className="max-w-md">
          <DialogHeader>
            <DialogTitle className="text-[18px]">재고이동 취소</DialogTitle>
          </DialogHeader>
          {target && (
            <div className="space-y-3 py-1 text-[14px]">
              <p>
                {target.txNo} · {target.itemName} {formatQuantity(target.qty)} ({target.fromWarehouse} → {target.toWarehouse})
              </p>
              <p className="text-[13px] text-muted-foreground">
                반대 방향 이동 거래를 새로 만듭니다. 이동 이후 소비·출하·재이동된 수량이 있으면 취소할 수 없습니다.
              </p>
              <div className="space-y-1.5">
                <Label className="text-[13px]">취소 사유</Label>
                <Input value={reason} onChange={(e) => setReason(e.target.value)} className="h-9 text-[14px]" />
              </div>
              {error && <p className="rounded-md border border-red-200 bg-red-50 px-3 py-2 text-[13px] text-red-700">{error}</p>}
            </div>
          )}
          <DialogFooter>
            <Button variant="outline" onClick={close} disabled={isPending}>닫기</Button>
            <Button onClick={submit} disabled={isPending}>{isPending ? "처리 중..." : "취소 처리"}</Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  )
}
