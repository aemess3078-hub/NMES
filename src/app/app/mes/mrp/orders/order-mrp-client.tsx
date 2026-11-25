"use client"

import { useEffect, useState, useTransition } from "react"
import { useRouter } from "next/navigation"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Checkbox } from "@/components/ui/checkbox"
import { Input } from "@/components/ui/input"
import { Dialog, DialogContent, DialogHeader, DialogTitle } from "@/components/ui/dialog"
import { SearchableItemCombobox } from "@/components/common/searchable-item-combobox"
import { createDraftPurchaseOrdersFromMrpRun, getMrpRunDetail, runOrderMrp, saveMrpRun, type MrpRunDetail, type MrpRunListRow, type MrpRunView, type MrpSuggestionView } from "@/lib/actions/mrp-order.actions"
import { listItemSuppliers, saveItemSupplier, setItemSafetyStock, type ItemSupplierRow } from "@/lib/actions/item-supplier.actions"
import { formatQuantity } from "@/lib/utils"

const newKey = (p: string) => `${p}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`

export function OrderMrpClient({ runs, sites, fgItems, suppliers, role }: { runs: MrpRunListRow[]; sites: Array<{ id: string; name: string }>; fgItems: Array<{ id: string; code: string; name: string; spec?: string | null; itemType: string }>; suppliers: Array<{ id: string; code: string; name: string }>; role: string }) {
  const router = useRouter()
  const [to, setTo] = useState("")
  const [draft, setDraft] = useState(false)
  const [netSemi, setNetSemi] = useState(true)
  const [whatIf, setWhatIf] = useState<Array<{ itemId: string; qty: string; dueDate: string }>>([])
  const [view, setView] = useState<MrpRunView | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [notice, setNotice] = useState<string | null>(null)
  const [picked, setPicked] = useState<Record<string, { on: boolean; qty: string; supplierId: string }>>({})
  const [siteId, setSiteId] = useState(sites[0]?.id ?? "")
  const [detail, setDetail] = useState<MrpRunDetail | null>(null)
  const [supplierFor, setSupplierFor] = useState<{ itemId: string; code: string } | null>(null)
  const [pending, start] = useTransition()
  const canCreate = role === "OWNER" || role === "ADMIN" || role === "MANAGER"

  const params = () => ({ to: to || null, includeDraftReceipts: draft, netSemiFinished: netSemi })

  function calc() {
    setError(null); setNotice(null)
    start(async () => {
      const extra = whatIf.filter((w) => w.itemId && Number(w.qty) > 0).map((w) => ({ itemId: w.itemId, qty: Number(w.qty), dueDate: w.dueDate || null }))
      const r = await runOrderMrp({ params: params(), whatIf: extra.length ? { extraDemands: extra } : undefined })
      if (!r.success) return setError(r.error)
      setView(r.data)
      const next: typeof picked = {}
      for (const s of r.data.suggestions) next[s.itemId] = { on: !s.needsReview, qty: String(s.suggestedQty), supplierId: s.supplierId ?? "" }
      setPicked(next)
    })
  }

  function save() {
    setError(null); setNotice(null)
    start(async () => {
      const r = await saveMrpRun({ requestKey: newKey("run"), params: params() })
      if (!r.success) return setError(r.error)
      setNotice(`실행이력을 저장했습니다.`)
      router.refresh()
    })
  }

  function makeDrafts(suggestions: MrpSuggestionView[]) {
    setError(null); setNotice(null)
    start(async () => {
      // 이력(불변 스냅샷)을 먼저 저장하고 그 제안으로 발주를 만든다
      const saved = await saveMrpRun({ requestKey: newKey("run"), params: params() })
      if (!saved.success) return setError(saved.error)
      const detailRun = await getMrpRunDetail(saved.data.runId)
      if (!detailRun) return setError("저장한 실행이력을 읽지 못했습니다.")
      const selections = suggestions.flatMap((s) => {
        const p = picked[s.itemId]
        const sug = detailRun.suggestions.find((x) => x.itemId === s.itemId)
        return p?.on && sug ? [{ suggestionId: sug.id, qty: p.qty, supplierId: p.supplierId }] : []
      })
      if (selections.some((s) => !s.supplierId)) return setError("공급처가 정해지지 않은 제안이 선택되어 있습니다. 공급처를 선택하거나 선택을 해제해 주세요.")
      const r = await createDraftPurchaseOrdersFromMrpRun({ runId: saved.data.runId, requestId: newKey("po"), siteId, selections })
      if (!r.success) return setError(r.error)
      setNotice(`작성중 발주서 ${r.data.purchaseOrders.map((p) => p.orderNo).join(", ")} 를 만들었습니다. 내용을 확인한 뒤 구매발주 화면에서 기존 절차로 확정해 주세요.`)
      router.refresh()
    })
  }

  return (
    <div className="space-y-5">
      <div className="flex flex-wrap items-end gap-4 rounded-lg border p-4">
        <label className="space-y-1 text-[13px]"><span className="text-muted-foreground">조회 기간 종료일(납기)</span><Input className="h-9 w-[160px]" placeholder="YYYY-MM-DD" value={to} onChange={(e) => setTo(e.target.value)} aria-label="종료일" /></label>
        <label className="flex items-center gap-2 text-[14px]"><Checkbox checked={draft} onCheckedChange={(c) => setDraft(c === true)} />작성중(DRAFT) 발주도 예정입고에 포함</label>
        <label className="flex items-center gap-2 text-[14px]"><Checkbox checked={netSemi} onCheckedChange={(c) => setNetSemi(c === true)} />반제품 재고 먼저 차감(Netting)</label>
        <Button onClick={calc} disabled={pending}>MRP 계산</Button>
        {canCreate && <Button variant="outline" onClick={save} disabled={pending}>실행이력 저장</Button>}
      </div>

      <div className="rounded-lg border p-4">
        <div className="mb-2 flex items-center justify-between">
          <p className="text-[14px] font-medium">What-if (가상 수주 — 계산에만 쓰이고 저장되지 않습니다)</p>
          <Button size="sm" variant="outline" onClick={() => setWhatIf([...whatIf, { itemId: "", qty: "", dueDate: "" }])}>가상 수주 추가</Button>
        </div>
        {whatIf.map((w, i) => (
          <div key={i} className="mb-2 flex items-center gap-2">
            <div className="w-[320px]"><SearchableItemCombobox items={fgItems} value={w.itemId} onSelect={(v) => setWhatIf(whatIf.map((x, j) => (j === i ? { ...x, itemId: v } : x)))} placeholder="완제품 선택" triggerClassName="h-9" /></div>
            <Input className="h-9 w-[110px]" placeholder="수량" value={w.qty} onChange={(e) => setWhatIf(whatIf.map((x, j) => (j === i ? { ...x, qty: e.target.value } : x)))} aria-label="가상 수량" />
            <Input className="h-9 w-[150px]" placeholder="납기 YYYY-MM-DD" value={w.dueDate} onChange={(e) => setWhatIf(whatIf.map((x, j) => (j === i ? { ...x, dueDate: e.target.value } : x)))} aria-label="가상 납기" />
            <Button size="sm" variant="ghost" onClick={() => setWhatIf(whatIf.filter((_, j) => j !== i))}>삭제</Button>
          </div>
        ))}
      </div>

      {error && <p className="text-[14px] text-red-600" role="alert">{error}</p>}
      {notice && <p className="text-[14px] text-emerald-700" role="status">{notice}</p>}

      {view && (
        <div className="space-y-4">
          <p className="text-[14px] text-muted-foreground" data-testid="mrp-summary">기준일 {view.asOf} · 수요 {view.summary.demands}건 중 {view.summary.includedDemands}건 계산 · 자재 {view.summary.materials}종 중 <span className="font-medium text-red-600">부족 {view.summary.materialsShort}종</span></p>
          {view.warnings.length > 0 && (
            <div className="rounded-lg border border-amber-300 bg-amber-50 p-3 text-[14px] text-amber-900">
              <p className="mb-1 font-medium">계산에서 제외·확인이 필요한 항목 {view.warnings.length}건 (0 으로 처리하지 않았습니다)</p>
              <ul className="list-disc pl-5">{view.warnings.map((w, i) => <li key={i}>[{w.itemCode}] {w.message}</li>)}</ul>
            </div>
          )}
          <div className="overflow-x-auto rounded-lg border">
            <table className="w-full min-w-[900px] text-[14px]">
              <thead><tr className="border-b bg-muted/30 text-left text-[13px] text-muted-foreground"><th className="px-3 py-2">자재</th><th className="px-3 py-2 text-right">총 소요</th><th className="px-3 py-2 text-right">재고 사용</th><th className="px-3 py-2 text-right">예정입고 충당</th><th className="px-3 py-2 text-right">결품</th><th className="px-3 py-2">첫 결품일</th><th className="px-3 py-2 text-right">안전재고 보충</th><th className="px-3 py-2 text-right">필요수량</th><th /></tr></thead>
              <tbody>
                {view.materials.length === 0 && <tr><td colSpan={9} className="px-3 py-8 text-center text-muted-foreground">계산할 수요가 없습니다.</td></tr>}
                {view.materials.map((m) => (
                  <tr key={m.itemId} className="border-b last:border-0">
                    <td className="px-3 py-2"><span className="font-mono text-[13px]">[{m.itemCode}]</span> {m.itemName}</td>
                    <td className="px-3 py-2 text-right tabular-nums">{formatQuantity(m.grossRequirement)}</td>
                    <td className="px-3 py-2 text-right tabular-nums">{formatQuantity(m.fromStock)}</td>
                    <td className="px-3 py-2 text-right tabular-nums">{formatQuantity(m.fromScheduled)}{m.lateOrUndatedReceipts > 0 && <span className="block text-[12px] text-muted-foreground">납기 이후 입고 {formatQuantity(m.lateOrUndatedReceipts)}</span>}</td>
                    <td className={`px-3 py-2 text-right tabular-nums ${m.shortage > 0 ? "font-medium text-red-600" : ""}`}>{formatQuantity(m.shortage)}</td>
                    <td className="px-3 py-2 tabular-nums">{m.firstShortageDate ?? "-"}</td>
                    <td className="px-3 py-2 text-right tabular-nums">{formatQuantity(m.safetyTopUp)}</td>
                    <td className="px-3 py-2 text-right font-medium tabular-nums">{formatQuantity(m.netRequirement)}</td>
                    <td className="px-3 py-2">{canCreate && <Button size="sm" variant="ghost" onClick={() => setSupplierFor({ itemId: m.itemId, code: m.itemCode })}>공급처·안전재고</Button>}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>

          {view.suggestions.length > 0 && (
            <div className="space-y-2">
              <div className="flex flex-wrap items-center gap-3">
                <p className="text-[16px] font-medium">발주제안</p>
                {canCreate && <>
                  <select className="h-9 rounded-md border px-2 text-[14px]" value={siteId} onChange={(e) => setSiteId(e.target.value)} aria-label="발주 사업장">{sites.map((s) => <option key={s.id} value={s.id}>{s.name}</option>)}</select>
                  <Button onClick={() => makeDrafts(view.suggestions)} disabled={pending}>선택한 제안으로 작성중 발주 만들기</Button>
                </>}
                <span className="text-[13px] text-muted-foreground">자동 확정·자동 전송은 하지 않습니다. 만들기 직전에 MRP 를 다시 계산해 필요량을 넘는 발주는 막습니다.</span>
              </div>
              <div className="overflow-x-auto rounded-lg border">
                <table className="w-full min-w-[900px] text-[14px]">
                  <thead><tr className="border-b bg-muted/30 text-left text-[13px] text-muted-foreground"><th className="px-3 py-2" /><th className="px-3 py-2">자재</th><th className="px-3 py-2">공급처</th><th className="px-3 py-2 text-right">발주수량</th><th className="px-3 py-2">필요일 / 권장 발주일</th><th className="px-3 py-2">비고</th></tr></thead>
                  <tbody>
                    {view.suggestions.map((s) => {
                      const p = picked[s.itemId] ?? { on: false, qty: String(s.suggestedQty), supplierId: s.supplierId ?? "" }
                      return (
                        <tr key={s.itemId} className="border-b last:border-0">
                          <td className="px-3 py-2"><Checkbox checked={p.on} disabled={!canCreate} onCheckedChange={(c) => setPicked({ ...picked, [s.itemId]: { ...p, on: c === true } })} aria-label={`${s.itemCode} 선택`} /></td>
                          <td className="px-3 py-2"><span className="font-mono text-[13px]">[{s.itemCode}]</span> {s.itemName}</td>
                          <td className="px-3 py-2">
                            <select className="h-9 w-[180px] rounded-md border px-2 text-[14px]" value={p.supplierId} onChange={(e) => setPicked({ ...picked, [s.itemId]: { ...p, supplierId: e.target.value } })} aria-label={`${s.itemCode} 공급처`}>
                              <option value="">(공급처 선택)</option>
                              {s.candidates.map((c) => <option key={c.supplierId} value={c.supplierId}>{c.supplierName}{c.isDefault ? " · 기본" : ""}</option>)}
                            </select>
                          </td>
                          <td className="px-3 py-2 text-right"><Input className="ml-auto h-9 w-[110px] text-right" value={p.qty} onChange={(e) => setPicked({ ...picked, [s.itemId]: { ...p, qty: e.target.value } })} aria-label={`${s.itemCode} 발주수량`} /></td>
                          <td className="px-3 py-2 tabular-nums">{s.firstShortageOn ?? "-"} / {s.suggestedOrderOn ?? "조달기간 미설정"}{s.orderDateLate && <Badge className="ml-1 bg-red-100 text-[12px] text-red-700">발주일 경과</Badge>}</td>
                          <td className="px-3 py-2 text-[13px] text-muted-foreground">{s.needsReview ? <span className="text-amber-700">{s.reviewReason}</span> : [s.moqApplied && "최소발주수량 적용", s.multipleApplied && "발주배수 올림"].filter(Boolean).join(" · ")}</td>
                        </tr>
                      )
                    })}
                  </tbody>
                </table>
              </div>
            </div>
          )}
        </div>
      )}

      <div className="space-y-2">
        <p className="text-[16px] font-medium">실행이력</p>
        <div className="overflow-x-auto rounded-lg border">
          <table className="w-full text-[14px]"><thead><tr className="border-b bg-muted/30 text-left text-[13px] text-muted-foreground"><th className="px-3 py-2">실행 시각</th><th className="px-3 py-2">실행자</th><th className="px-3 py-2 text-right">수요</th><th className="px-3 py-2 text-right">부족 자재</th><th className="px-3 py-2 text-right">경고</th></tr></thead>
            <tbody>
              {runs.length === 0 && <tr><td colSpan={5} className="px-3 py-6 text-center text-muted-foreground">저장된 실행이력이 없습니다.</td></tr>}
              {runs.map((r) => (
                <tr key={r.id} className="cursor-pointer border-b last:border-0 hover:bg-muted/20" onClick={async () => setDetail(await getMrpRunDetail(r.id))}>
                  <td className="px-3 py-2 tabular-nums">{new Date(r.createdAt).toLocaleString("ko-KR", { timeZone: "Asia/Seoul" })}</td><td className="px-3 py-2">{r.createdByName ?? "-"}</td><td className="px-3 py-2 text-right">{r.demandCount}</td><td className="px-3 py-2 text-right">{r.shortMaterialCount}</td><td className="px-3 py-2 text-right">{r.warningCount}</td>
                </tr>
              ))}
            </tbody></table>
        </div>
      </div>

      <Dialog open={!!detail} onOpenChange={(o) => !o && setDetail(null)}>
        <DialogContent className="max-w-3xl">
          <DialogHeader><DialogTitle className="text-[18px]">MRP 실행이력 (저장 당시 스냅샷)</DialogTitle></DialogHeader>
          {detail && (
            <div className="space-y-3 text-[14px]">
              <p className="text-muted-foreground">{new Date(detail.createdAt).toLocaleString("ko-KR", { timeZone: "Asia/Seoul" })} · {detail.createdByName ?? "-"} · 기간 {detail.params.to ?? "전체"}</p>
              <table className="w-full text-[13px]"><thead><tr className="border-b text-left text-muted-foreground"><th className="py-1">자재</th><th className="text-right">제안수량</th><th className="text-right">발주됨</th><th className="text-right">남은 제안수량</th><th>첫 결품일</th></tr></thead>
                <tbody>{detail.suggestions.map((s) => <tr key={s.id} className="border-b last:border-0"><td className="py-1">[{s.itemCode}] {s.itemName}</td><td className="text-right">{formatQuantity(s.suggestedQty)}</td><td className="text-right">{formatQuantity(s.orderedQty)}</td><td className="text-right">{formatQuantity(s.remainingQty)}</td><td>{s.firstShortageOn ?? "-"}</td></tr>)}</tbody></table>
              {detail.purchaseOrders.length > 0 && <p>연결된 발주: {detail.purchaseOrders.map((p) => `${p.orderNo}(${p.status === "DRAFT" ? "작성중" : p.status})`).join(", ")}</p>}
            </div>
          )}
        </DialogContent>
      </Dialog>

      <SupplierDialog target={supplierFor} suppliers={suppliers} onClose={() => setSupplierFor(null)} />
    </div>
  )
}

function SupplierDialog({ target, suppliers, onClose }: { target: { itemId: string; code: string } | null; suppliers: Array<{ id: string; code: string; name: string }>; onClose: () => void }) {
  const [rows, setRows] = useState<ItemSupplierRow[] | null>(null)
  const [form, setForm] = useState({ supplierId: "", leadTimeDays: "", moq: "", orderMultiple: "", isDefault: false })
  const [safety, setSafety] = useState("")
  const [msg, setMsg] = useState<string | null>(null)
  const [pending, start] = useTransition()
  const [ok, setOk] = useState<string | null>(null)
  const targetItemId = target?.itemId ?? null
  // 조회는 렌더 중이 아니라 효과에서 시작한다(렌더 중 서버 액션 호출은 Router 상태 갱신 경고를 만든다).
  useEffect(() => {
    if (!targetItemId) return
    let cancelled = false
    setRows(null)
    setMsg(null)
    setOk(null)
    listItemSuppliers(targetItemId).then((r) => { if (!cancelled) setRows(r) })
    return () => { cancelled = true }
  }, [targetItemId])
  if (!target) return null
  const run = (fn: () => Promise<{ success: boolean; error?: string }>, done: string) => {
    setMsg(null)
    setOk(null)
    start(async () => {
      const r = await fn()
      if (!r.success) return setMsg(r.error ?? "저장하지 못했습니다.")
      setRows(await listItemSuppliers(target.itemId))
      setOk(done)
    })
  }
  return (
    <Dialog open onOpenChange={(o) => !o && onClose()}>
      <DialogContent className="max-w-2xl">
        <DialogHeader><DialogTitle className="text-[18px]">[{target.code}] 공급처 · 안전재고</DialogTitle></DialogHeader>
        {msg && <p className="text-[14px] text-red-600" role="alert">{msg}</p>}
        {ok && <p className="text-[14px] text-green-700" role="status">{ok}</p>}
        <table className="w-full text-[13px]"><thead><tr className="border-b text-left text-muted-foreground"><th className="py-1">공급처</th><th>기본</th><th className="text-right">조달기간</th><th className="text-right">MOQ</th><th className="text-right">배수</th><th>상태</th></tr></thead>
          <tbody>
            {(rows ?? []).map((r) => <tr key={r.id} className="border-b last:border-0"><td className="py-1">{r.supplierName}</td><td>{r.isDefault ? "기본" : ""}</td><td className="text-right">{r.leadTimeDays ?? "-"}</td><td className="text-right">{r.moq ?? "-"}</td><td className="text-right">{r.orderMultiple ?? "-"}</td><td>{r.isActive ? "사용" : "중지"}</td></tr>)}
            {rows && rows.length === 0 && <tr><td colSpan={6} className="py-3 text-center text-muted-foreground">등록된 공급처가 없습니다.</td></tr>}
          </tbody></table>
        <div className="grid grid-cols-2 gap-2 rounded-lg border p-3 text-[14px]">
          <select className="h-9 rounded-md border px-2 text-[14px]" value={form.supplierId} onChange={(e) => setForm({ ...form, supplierId: e.target.value })} aria-label="공급처 선택"><option value="">(공급처 선택)</option>{suppliers.map((s) => <option key={s.id} value={s.id}>[{s.code}] {s.name}</option>)}</select>
          <Input className="h-9" placeholder="조달기간(일)" value={form.leadTimeDays} onChange={(e) => setForm({ ...form, leadTimeDays: e.target.value })} aria-label="조달기간" />
          <Input className="h-9" placeholder="최소발주수량" value={form.moq} onChange={(e) => setForm({ ...form, moq: e.target.value })} aria-label="최소발주수량" />
          <Input className="h-9" placeholder="발주배수" value={form.orderMultiple} onChange={(e) => setForm({ ...form, orderMultiple: e.target.value })} aria-label="발주배수" />
          <label className="flex items-center gap-2"><Checkbox checked={form.isDefault} onCheckedChange={(c) => setForm({ ...form, isDefault: c === true })} />기본 공급처</label>
          <Button size="sm" disabled={pending || !form.supplierId} onClick={() => run(() => saveItemSupplier({ itemId: target.itemId, supplierId: form.supplierId, isDefault: form.isDefault, leadTimeDays: form.leadTimeDays, moq: form.moq, orderMultiple: form.orderMultiple }), "공급처를 저장했습니다.")}>공급처 저장</Button>
        </div>
        <div className="flex items-center gap-2 text-[14px]">
          <Input className="h-9 w-[160px]" placeholder="안전재고" value={safety} onChange={(e) => setSafety(e.target.value)} aria-label="안전재고" />
          <Button size="sm" variant="outline" disabled={pending || safety === ""} onClick={() => run(() => setItemSafetyStock(target.itemId, safety), "안전재고를 저장했습니다.")}>안전재고 저장</Button>
          <span className="text-[13px] text-muted-foreground">안전재고는 자재별로 한 번만 반영됩니다.</span>
        </div>
      </DialogContent>
    </Dialog>
  )
}
