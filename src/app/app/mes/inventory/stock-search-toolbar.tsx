"use client"

/**
 * 재고현황 · 자재재고현황 공용 검색 도구줄·페이지 이동.
 * 모든 조건(검색어·사업장·창고·재고 0 포함·품목유형·정렬·페이지)은 URL 쿼리로 유지되고, 서버가 그 조건으로 조회해 한 페이지만 내려보낸다.
 * 검색어는 300ms 디바운스, 조건이 바뀌면 1페이지로 돌아간다.
 */
import { useEffect, useState } from "react"
import Link from "next/link"
import { usePathname, useRouter } from "next/navigation"
import { Search, X } from "lucide-react"
import { Input } from "@/components/ui/input"
import { Checkbox } from "@/components/ui/checkbox"
import { Button } from "@/components/ui/button"
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select"

export type StockFilterState = {
  q: string
  siteId: string
  warehouseId: string
  includeZero: boolean
  itemTypes: string[]
  sort: string
  dir: "asc" | "desc"
  page: number
}

export function stockHref(pathname: string, state: StockFilterState, patch: Partial<StockFilterState> = {}): string {
  const s = { ...state, ...patch }
  const params = new URLSearchParams()
  if (s.q) params.set("q", s.q)
  if (s.siteId && s.siteId !== "all") params.set("site", s.siteId)
  if (s.warehouseId && s.warehouseId !== "all") params.set("wh", s.warehouseId)
  if (s.includeZero) params.set("zero", "1")
  if (s.itemTypes.length > 0) params.set("types", s.itemTypes.join(","))
  if (s.sort && s.sort !== "code") params.set("sort", s.sort)
  if (s.dir === "desc") params.set("dir", "desc")
  if (s.page > 1) params.set("page", String(s.page))
  const qs = params.toString()
  return qs ? `${pathname}?${qs}` : pathname
}

const SORT_OPTIONS = [
  { value: "code:asc", label: "품목코드 순" },
  { value: "name:asc", label: "품목명 순" },
  { value: "onHand:desc", label: "현재고 많은 순" },
  { value: "available:desc", label: "가용재고 많은 순" },
]

export function StockSearchToolbar({
  state,
  sites,
  warehouses,
  itemTypeOptions,
  placeholder,
  onExport,
  exporting,
  showSiteWarehouse = true,
}: {
  state: StockFilterState
  sites: Array<{ id: string; name: string }>
  warehouses: Array<{ id: string; name: string; siteId: string }>
  itemTypeOptions: Array<{ value: string; label: string }>
  placeholder: string
  onExport: () => void
  exporting: boolean
  showSiteWarehouse?: boolean
}) {
  const router = useRouter()
  const pathname = usePathname()
  const [value, setValue] = useState(state.q)

  useEffect(() => {
    setValue(state.q)
  }, [state.q])

  useEffect(() => {
    const next = value.trim().replace(/\s+/g, " ")
    if (next === state.q) return
    const timer = setTimeout(() => router.replace(stockHref(pathname, state, { q: next, page: 1 }), { scroll: false }), 300)
    return () => clearTimeout(timer)
  }, [value, state, pathname, router])

  const go = (patch: Partial<StockFilterState>) => router.replace(stockHref(pathname, state, { page: 1, ...patch }), { scroll: false })
  const warehouseOptions = warehouses.filter((w) => state.siteId === "all" || !state.siteId || w.siteId === state.siteId)

  return (
    <div className="flex flex-wrap items-center gap-3">
      {showSiteWarehouse && (
        <>
          <div className="flex items-center gap-2">
            <span className="text-[14px] text-muted-foreground">사이트</span>
            <Select value={state.siteId || "all"} onValueChange={(v) => go({ siteId: v, warehouseId: "all" })}>
              <SelectTrigger className="w-[160px]"><SelectValue placeholder="전체" /></SelectTrigger>
              <SelectContent>
                <SelectItem value="all">전체</SelectItem>
                {sites.map((s) => <SelectItem key={s.id} value={s.id}>{s.name}</SelectItem>)}
              </SelectContent>
            </Select>
          </div>
          <div className="flex items-center gap-2">
            <span className="text-[14px] text-muted-foreground">창고</span>
            <Select value={state.warehouseId || "all"} onValueChange={(v) => go({ warehouseId: v })}>
              <SelectTrigger className="w-[160px]"><SelectValue placeholder="전체" /></SelectTrigger>
              <SelectContent>
                <SelectItem value="all">전체</SelectItem>
                {warehouseOptions.map((w) => <SelectItem key={w.id} value={w.id}>{w.name}</SelectItem>)}
              </SelectContent>
            </Select>
          </div>
        </>
      )}
      <div className="flex items-center gap-2">
        <span className="text-[14px] text-muted-foreground">품목유형</span>
        <Select value={state.itemTypes[0] ?? "all"} onValueChange={(v) => go({ itemTypes: v === "all" ? [] : [v] })}>
          <SelectTrigger className="w-[130px]" aria-label="품목유형"><SelectValue placeholder="전체" /></SelectTrigger>
          <SelectContent>
            <SelectItem value="all">전체</SelectItem>
            {itemTypeOptions.map((o) => <SelectItem key={o.value} value={o.value}>{o.label}</SelectItem>)}
          </SelectContent>
        </Select>
      </div>
      <div className="relative">
        <Search className="pointer-events-none absolute left-2.5 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground" />
        <Input
          placeholder={placeholder}
          value={value}
          onChange={(e) => setValue(e.target.value)}
          className="h-9 w-[320px] pl-9 pr-8 text-[14px]"
          aria-label="재고 검색"
        />
        {value && (
          <button type="button" onClick={() => setValue("")} className="absolute right-2 top-1/2 -translate-y-1/2 rounded p-0.5 text-muted-foreground hover:text-foreground" aria-label="검색어 지우기">
            <X className="h-4 w-4" />
          </button>
        )}
      </div>
      <label className="flex items-center gap-2 text-[14px] text-muted-foreground">
        <Checkbox checked={state.includeZero} onCheckedChange={(c) => go({ includeZero: c === true })} />
        재고 0 포함
      </label>
      <div className="flex items-center gap-2">
        <span className="text-[14px] text-muted-foreground">정렬</span>
        <Select value={`${state.sort}:${state.dir}`} onValueChange={(v) => { const [sort, dir] = v.split(":"); go({ sort, dir: dir === "desc" ? "desc" : "asc" }) }}>
          <SelectTrigger className="w-[150px]" aria-label="정렬"><SelectValue /></SelectTrigger>
          <SelectContent>
            {SORT_OPTIONS.map((o) => <SelectItem key={o.value} value={o.value}>{o.label}</SelectItem>)}
          </SelectContent>
        </Select>
      </div>
      <Button variant="outline" size="sm" className="h-9 text-[14px]" onClick={onExport} disabled={exporting}>
        {exporting ? "내려받는 중…" : "엑셀 다운로드(전체 결과)"}
      </Button>
    </div>
  )
}

export function StockPager({ state, page, totalPages }: { state: StockFilterState; page: number; totalPages: number }) {
  const pathname = usePathname()
  if (totalPages <= 1) return null
  return (
    <div className="flex items-center justify-between pt-2">
      <span className="text-[14px] text-muted-foreground" data-testid="stock-page-info">{page} / {totalPages} 페이지</span>
      <div className="flex gap-2">
        {page > 1 ? (
          <Button asChild variant="outline" size="sm"><Link href={stockHref(pathname, state, { page: page - 1 })} scroll={false}>이전</Link></Button>
        ) : <Button variant="outline" size="sm" disabled>이전</Button>}
        {page < totalPages ? (
          <Button asChild variant="outline" size="sm"><Link href={stockHref(pathname, state, { page: page + 1 })} scroll={false}>다음</Link></Button>
        ) : <Button variant="outline" size="sm" disabled>다음</Button>}
      </div>
    </div>
  )
}

/** 전체 조회 결과 합계와 현재 페이지 합계를 구분해서 보여 준다. */
export function StockTotalsNote({ query, total, totals, pageTotals, uomNote }: {
  query: string
  total: number
  totals: { onHand: number; available: number; hold: number; items: number }
  pageTotals: { onHand: number; available: number; items: number }
  uomNote?: string
}) {
  const f = (n: number) => n.toLocaleString("ko-KR", { maximumFractionDigits: 6 })
  return (
    <div className="space-y-0.5 text-[14px] text-muted-foreground" data-testid="stock-totals">
      <p>
        <span className="font-medium text-foreground">{query ? "검색 결과" : "전체"} {total.toLocaleString("ko-KR")}종</span>
        {" · "}현재고 합계 <span className="font-medium text-foreground">{f(totals.onHand)}</span> · 가용재고 합계 <span className="font-medium text-foreground">{f(totals.available)}</span>
        <span className="ml-1">(조회 조건에 맞는 전체 기준{uomNote ? ` · ${uomNote}` : ""})</span>
      </p>
      {pageTotals.items < total && (
        <p className="text-[13px]">
          이 페이지 {pageTotals.items}종 소계: 현재고 {f(pageTotals.onHand)} · 가용재고 {f(pageTotals.available)} (현재 페이지만)
        </p>
      )}
    </div>
  )
}
