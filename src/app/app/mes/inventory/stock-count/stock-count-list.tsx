"use client"

import Link from "next/link"
import { useState, useTransition } from "react"
import { useRouter } from "next/navigation"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import { Badge } from "@/components/ui/badge"
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select"
import { createStockCount, type StockCountListRow } from "@/lib/actions/stock-count.actions"
import type { TransferWarehouseOption } from "@/lib/actions/stock-transfer.actions"

const STATUS: Record<StockCountListRow["status"], { label: string; variant: "default" | "secondary" | "outline" }> = {
  IN_PROGRESS: { label: "진행 중", variant: "default" },
  CONFIRMED: { label: "확정", variant: "secondary" },
  CANCELLED: { label: "취소", variant: "outline" },
}

export function StockCountList({ counts, warehouses }: { counts: StockCountListRow[]; warehouses: TransferWarehouseOption[] }) {
  const router = useRouter()
  const [warehouseId, setWarehouseId] = useState("")
  const [itemCodes, setItemCodes] = useState("")
  const [note, setNote] = useState("")
  const [error, setError] = useState<string | null>(null)
  const [isPending, startTransition] = useTransition()

  function start() {
    setError(null)
    if (!warehouseId) {
      setError("실사할 창고를 선택해 주세요.")
      return
    }
    startTransition(async () => {
      const result = await createStockCount({
        warehouseId,
        itemCodes: itemCodes.split(",").map((c) => c.trim()).filter(Boolean),
        note: note.trim() || undefined,
      })
      if (!result.success) {
        setError(result.error)
        return
      }
      router.push(`/app/mes/inventory/stock-count/${result.data.id}`)
    })
  }

  return (
    <div className="space-y-6">
      <div className="rounded-lg border bg-card p-4">
        <h2 className="text-[18px] font-semibold">새 재고실사 시작</h2>
        <div className="mt-3 grid gap-3 md:grid-cols-[220px_1fr_1fr_auto] md:items-end">
          <div className="space-y-1.5">
            <Label className="text-[13px]">창고</Label>
            <Select value={warehouseId} onValueChange={setWarehouseId}>
              <SelectTrigger className="h-9 text-[14px]">
                <SelectValue placeholder="창고 선택" />
              </SelectTrigger>
              <SelectContent>
                {warehouses.map((w) => (
                  <SelectItem key={w.id} value={w.id} className="text-[14px]">
                    {w.siteName} · {w.name}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>
          <div className="space-y-1.5">
            <Label className="text-[13px]">품목코드 (선택, 쉼표로 구분 — 비우면 창고 전체)</Label>
            <Input value={itemCodes} onChange={(e) => setItemCodes(e.target.value)} className="h-9 text-[14px]" placeholder="예) RM-001, FG-010" />
          </div>
          <div className="space-y-1.5">
            <Label className="text-[13px]">비고</Label>
            <Input value={note} onChange={(e) => setNote(e.target.value)} className="h-9 text-[14px]" />
          </div>
          <Button onClick={start} disabled={isPending} className="h-9">
            {isPending ? "시작 중..." : "실사 시작"}
          </Button>
        </div>
        {error && <p className="mt-3 rounded-md border border-red-200 bg-red-50 px-3 py-2 text-[13px] text-red-700">{error}</p>}
      </div>

      <div className="overflow-x-auto rounded-lg border bg-card">
        <table className="w-full text-[14px]">
          <thead className="bg-muted/50 text-left text-[13px] text-muted-foreground">
            <tr>
              <th className="px-3 py-2.5 font-medium">실사번호</th>
              <th className="px-3 py-2.5 font-medium">창고</th>
              <th className="px-3 py-2.5 font-medium">범위</th>
              <th className="px-3 py-2.5 font-medium">상태</th>
              <th className="px-3 py-2.5 text-right font-medium">입력/전체</th>
              <th className="px-3 py-2.5 font-medium">시작</th>
              <th className="px-3 py-2.5 font-medium">확정</th>
            </tr>
          </thead>
          <tbody>
            {counts.length === 0 && (
              <tr>
                <td colSpan={7} className="px-3 py-10 text-center text-muted-foreground">
                  재고실사 이력이 없습니다.
                </td>
              </tr>
            )}
            {counts.map((c) => (
              <tr key={c.id} className="border-t">
                <td className="px-3 py-2.5 font-medium">
                  <Link href={`/app/mes/inventory/stock-count/${c.id}`} className="text-primary underline-offset-4 hover:underline">
                    {c.countNo}
                  </Link>
                </td>
                <td className="px-3 py-2.5">{c.warehouseName}</td>
                <td className="px-3 py-2.5">{c.scopeNote ?? "-"}</td>
                <td className="px-3 py-2.5">
                  <Badge variant={STATUS[c.status].variant}>{STATUS[c.status].label}</Badge>
                </td>
                <td className="px-3 py-2.5 text-right tabular-nums">
                  {c.countedCount} / {c.lineCount}
                </td>
                <td className="px-3 py-2.5 whitespace-nowrap">
                  {new Date(c.startedAt).toLocaleString("ko-KR")}
                  {c.startedByName ? ` · ${c.startedByName}` : ""}
                </td>
                <td className="px-3 py-2.5 whitespace-nowrap">{c.confirmedAt ? new Date(c.confirmedAt).toLocaleString("ko-KR") : "-"}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  )
}
