/**
 * 재고현황·자재재고현황 URL 쿼리 → 조회 조건. 서버 컴포넌트(페이지)와 클라이언트 도구줄이 같은 규칙을 쓴다.
 * 순수 함수만 둔다('use server'·DB 접근 없음).
 */
import type { StockSortKey } from "@/lib/inventory/stock-query.server"

export type StockSearchState = {
  q: string
  siteId: string
  warehouseId: string
  includeZero: boolean
  itemTypes: string[]
  sort: StockSortKey
  dir: "asc" | "desc"
  page: number
}

const first = (v: string | string[] | undefined) => (Array.isArray(v) ? v[0] : v)

export function parseStockSearchParams(params: Record<string, string | string[] | undefined>): StockSearchState {
  const sort = first(params.sort)
  const page = Math.floor(Number(first(params.page)))
  return {
    q: (first(params.q) ?? "").slice(0, 300),
    siteId: first(params.site) || "all",
    warehouseId: first(params.wh) || "all",
    includeZero: first(params.zero) === "1",
    itemTypes: (first(params.types) ?? "").split(",").filter(Boolean).slice(0, 4),
    sort: sort === "name" || sort === "onHand" || sort === "available" ? sort : "code",
    dir: first(params.dir) === "desc" ? "desc" : "asc",
    page: Number.isFinite(page) && page >= 1 ? page : 1,
  }
}
