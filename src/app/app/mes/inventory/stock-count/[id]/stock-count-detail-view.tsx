"use client"

import { ReasonDialog } from "@/components/common/reason-dialog"
import { useMemo, useState, useTransition } from "react"
import { useRouter } from "next/navigation"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Badge } from "@/components/ui/badge"
import {
  cancelStockCount,
  confirmStockCount,
  saveStockCountQuantities,
  type StockCountDetail,
} from "@/lib/actions/stock-count.actions"
import { formatQuantity } from "@/lib/utils"

type Draft = { counted: string; reason: string }

export function StockCountDetailView({ detail }: { detail: StockCountDetail }) {
  const router = useRouter()
  const editable = detail.status === "IN_PROGRESS"
  const [drafts, setDrafts] = useState<Record<string, Draft>>(() =>
    Object.fromEntries(detail.lines.map((l) => [l.id, { counted: l.countedQty === null ? "" : String(l.countedQty), reason: l.reason ?? "" }])),
  )
  const [message, setMessage] = useState<{ kind: "ok" | "error"; text: string } | null>(null)
  // 같은 화면에서의 재전송(더블클릭)은 같은 요청 ID 로 보내 서버가 한 번만 처리하게 한다
  const [confirmRequestId] = useState(() => `cnt-confirm-${detail.id}-${Math.random().toString(36).slice(2, 10)}`)
  const [isPending, startTransition] = useTransition()
  // P-4: 미입력(미실사) 줄이 있으면 확정할 수 없다. 일부러 빼려면 사유를 입력한다. (0 을 입력한 줄은 '실제로 없음'이라 미입력이 아니다)
  const [excludeReason, setExcludeReason] = useState("")
  const uncountedSaved = detail.lines.filter((l) => l.countedQty === null).length

  const dirtyEntries = useMemo(
    () =>
      detail.lines.flatMap((l) => {
        const d = drafts[l.id]
        const original = l.countedQty === null ? "" : String(l.countedQty)
        if (d.counted === original && d.reason === (l.reason ?? "")) return []
        return [{ lineId: l.id, countedQty: d.counted === "" ? null : Number(d.counted), reason: d.reason }]
      }),
    [detail.lines, drafts],
  )

  function setDraft(id: string, patch: Partial<Draft>) {
    setDrafts((prev) => ({ ...prev, [id]: { ...prev[id], ...patch } }))
  }

  function save() {
    setMessage(null)
    if (dirtyEntries.some((e) => e.countedQty !== null && (!Number.isFinite(e.countedQty) || e.countedQty < 0))) {
      setMessage({ kind: "error", text: "실제수량은 0 이상의 숫자로 입력해 주세요." })
      return
    }
    startTransition(async () => {
      const result = await saveStockCountQuantities(detail.id, dirtyEntries)
      if (!result.success) return setMessage({ kind: "error", text: result.error })
      setMessage({ kind: "ok", text: "실제수량을 저장했습니다." })
      router.refresh()
    })
  }

  function confirm() {
    setMessage(null)
    if (dirtyEntries.length > 0) {
      setMessage({ kind: "error", text: "저장하지 않은 입력이 있습니다. 먼저 저장해 주세요." })
      return
    }
    startTransition(async () => {
      const result = await confirmStockCount({ countId: detail.id, requestId: confirmRequestId, excludeUncountedReason: uncountedSaved > 0 ? excludeReason.trim() || undefined : undefined })
      if (!result.success) return setMessage({ kind: "error", text: result.error })
      setMessage({ kind: "ok", text: `실사를 확정했습니다. 조정 ${result.data.adjustedCount}건, 차이 없음 ${result.data.unchangedCount}건, 미입력 ${result.data.uncountedCount}건` })
      router.refresh()
    })
  }

  const [cancelOpen, setCancelOpen] = useState(false)
  async function cancelWithReason(reason: string): Promise<string | null> {
    const result = await cancelStockCount(detail.id, reason)
    if (!result.success) return result.error
    router.refresh()
    return null
  }
  function cancel() {
    setCancelOpen(true)
  }

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center gap-3 text-[14px]">
        <Badge>{detail.status === "IN_PROGRESS" ? "진행 중" : detail.status === "CONFIRMED" ? "확정" : "취소"}</Badge>
        <span className="text-muted-foreground">
          입력 {detail.countedCount} / {detail.lineCount}
        </span>
        {detail.confirmedAt && (
          <span className="text-muted-foreground">
            확정 {new Date(detail.confirmedAt).toLocaleString("ko-KR")} · {detail.confirmedByName}
          </span>
        )}
        {detail.cancelReason && <span className="text-muted-foreground">취소 사유: {detail.cancelReason}</span>}
        {editable && (
          <div className="ml-auto flex gap-2">
            <Button variant="outline" onClick={save} disabled={isPending || dirtyEntries.length === 0}>
              저장
            </Button>
            <Button onClick={confirm} disabled={isPending}>
              실사 확정
            </Button>
            <Button variant="ghost" onClick={cancel} disabled={isPending}>
              실사 취소
            </Button>
          </div>
        )}
      </div>
      {editable && uncountedSaved > 0 && (
        <div className="rounded-md border border-amber-300 bg-amber-50 px-3 py-2 text-[13px] text-amber-900">
          <p>실제수량을 입력하지 않은 항목이 {uncountedSaved}건 있어 확정할 수 없습니다. 모두 입력하거나(없으면 0 입력), 아래에 미실사 제외 사유를 입력하면 그 항목은 조정하지 않고 확정합니다.</p>
          <Input className="mt-2 h-9 max-w-md bg-white text-[14px]" placeholder="미실사 제외 사유 (선택)" value={excludeReason} onChange={(e) => setExcludeReason(e.target.value)} aria-label="미실사 제외 사유" />
        </div>
      )}
      {message && (
        <p className={`rounded-md border px-3 py-2 text-[13px] ${message.kind === "ok" ? "border-emerald-200 bg-emerald-50 text-emerald-800" : "border-red-200 bg-red-50 text-red-700"}`}>{message.text}</p>
      )}
      {editable && (
        <p className="text-[13px] text-muted-foreground">
          차이는 실제수량을 입력한 순간의 전산수량 기준입니다. 입력 이후 재고가 변동된 항목은 확정할 수 없으니 실제수량을 다시 확인해 입력해 주세요. 차이가 있는 항목에는 조정 사유가 필요합니다. 확정은 관리자(ADMIN 이상)만 할 수 있습니다.
        </p>
      )}
      <div className="overflow-x-auto rounded-lg border bg-card">
        <table className="w-full text-[14px]">
          <thead className="bg-muted/50 text-left text-[13px] text-muted-foreground">
            <tr>
              <th className="px-3 py-2.5 font-medium">품목</th>
              <th className="px-3 py-2.5 font-medium">LOT</th>
              <th className="px-3 py-2.5 text-right font-medium">시작 시점</th>
              <th className="px-3 py-2.5 text-right font-medium">현재 전산</th>
              <th className="px-3 py-2.5 text-right font-medium">실제수량</th>
              <th className="px-3 py-2.5 text-right font-medium">차이</th>
              <th className="px-3 py-2.5 font-medium">조정 사유</th>
              <th className="px-3 py-2.5 font-medium">상태</th>
            </tr>
          </thead>
          <tbody>
            {detail.lines.map((l) => {
              const d = drafts[l.id]
              const counted = d.counted === "" ? null : Number(d.counted)
              const diff = counted !== null && l.bookQtyAtCount !== null && d.counted === String(l.countedQty) ? l.diffQty : counted !== null ? counted - l.currentQty : null
              return (
                <tr key={l.id} className="border-t align-top">
                  <td className="px-3 py-2.5">
                    {l.itemName}
                    <span className="block text-[13px] text-muted-foreground">{l.itemCode}</span>
                  </td>
                  <td className="px-3 py-2.5">{l.lotNo ?? "-"}</td>
                  <td className="px-3 py-2.5 text-right tabular-nums">{formatQuantity(l.systemQty)}</td>
                  <td className="px-3 py-2.5 text-right tabular-nums">{formatQuantity(l.currentQty)}</td>
                  <td className="px-3 py-2.5 text-right">
                    {editable ? (
                      <Input
                        inputMode="decimal"
                        value={d.counted}
                        onChange={(e) => setDraft(l.id, { counted: e.target.value })}
                        className="ml-auto h-9 w-28 text-right text-[14px]"
                        aria-label={`${l.itemCode} 실제수량`}
                      />
                    ) : l.countedQty === null ? (
                      "-"
                    ) : (
                      <span className="tabular-nums">{formatQuantity(l.countedQty)}</span>
                    )}
                  </td>
                  <td className={`px-3 py-2.5 text-right tabular-nums ${diff ? (diff > 0 ? "text-emerald-700" : "text-red-600") : ""}`}>
                    {l.adjustedDiff !== null ? (l.adjustedDiff > 0 ? "+" : "") + formatQuantity(l.adjustedDiff) : diff === null ? "-" : (diff > 0 ? "+" : "") + formatQuantity(diff)}
                  </td>
                  <td className="px-3 py-2.5">
                    {editable ? (
                      <Input value={d.reason} onChange={(e) => setDraft(l.id, { reason: e.target.value })} className="h-9 min-w-[160px] text-[14px]" aria-label={`${l.itemCode} 조정 사유`} />
                    ) : (
                      l.reason ?? "-"
                    )}
                  </td>
                  <td className="px-3 py-2.5 text-[13px]">
                    {l.changedSinceCount ? <Badge variant="outline" className="border-amber-300 text-amber-800">입력 후 재고 변동 · 재확인 필요</Badge> : l.adjustTxNo ? `조정 ${l.adjustTxNo}` : l.countedQty === null ? "미입력" : l.adjustedDiff === 0 ? "차이 없음" : ""}
                  </td>
                </tr>
              )
            })}
          </tbody>
        </table>
      </div>
      <ReasonDialog
        open={cancelOpen}
        onOpenChange={setCancelOpen}
        title="재고실사 취소"
        description="취소하면 이 실사 지시서는 조정 없이 종료됩니다."
        placeholder="취소 사유"
        confirmLabel="실사 취소"
        onConfirm={cancelWithReason}
      />
    </div>
  )
}
