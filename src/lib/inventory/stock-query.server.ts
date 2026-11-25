/**
 * 재고현황 · 자재재고현황 서버 검색·페이지네이션 (서버 전용, 'use server' 아님 — 인증은 호출하는 서버 액션/페이지가 한다).
 *
 * 설계 원칙
 *  - 화면이 전체 재고를 한 번에 가져와 브라우저에서 거르던 방식을 없애고, 품목 그룹 단위로 SQL 에서 검색·집계·정렬·페이지를 자른다.
 *  - 검색: strpos(lower(열), lower(검색어)) > 0 (와일드카드·이스케이프 없음, 검색어는 바인딩 파라미터). 검색어는 공백으로 나눈 AND,
 *    한 검색어는 품목코드·품목명·규격·LOT번호·창고명·창고코드 중 어디든 일치(OR). 그룹 안의 (사이트·창고·재고0 필터를 통과한) 행 중 하나라도 일치하면 그 품목을 보여 준다.
 *  - 필터(사이트·창고·재고 0 포함·품목유형)는 행(LOT·창고) 단위로 적용하고, 그룹 합계는 필터를 통과한 행만으로 계산한다(예전 화면 동작과 같다).
 *  - 합계는 두 종류를 구분한다: `totals`(검색 조건에 맞는 전체) 와 `pageTotals`(지금 페이지에 보이는 품목만).
 *  - 전체 결과 엑셀은 별도 함수(exportStockGroups)로, 행 상한(STOCK_EXPORT_MAX_LINES)을 넘으면 잘라서 주지 않고 거부한다(조건을 좁히도록 안내).
 */
import { Prisma } from "@prisma/client"
import { prisma } from "@/lib/db/prisma"
import { normalizeIssuePage, parseIssueSearchTerms } from "@/lib/material-issue/issue-search"

export type StockScope = "ALL" | "MATERIAL"
export type StockSortKey = "code" | "name" | "onHand" | "available"

export type StockQueryParams = {
  scope: StockScope
  q?: string
  siteId?: string
  warehouseId?: string
  includeZero?: boolean
  itemTypes?: string[]
  page?: number
  pageSize?: number
  sort?: StockSortKey
  dir?: "asc" | "desc"
}

export const STOCK_PAGE_SIZE_DEFAULT = 50
export const STOCK_PAGE_SIZE_MAX = 100
/** 전체 결과 엑셀 다운로드 상한(재고 라인 수). 넘으면 거부한다. */
export const STOCK_EXPORT_MAX_LINES = 20000
const ITEM_TYPES = ["RAW_MATERIAL", "SEMI_FINISHED", "FINISHED", "CONSUMABLE"]

export type StockBalanceRow = {
  balanceId: string
  lotId: string | null
  lotNo: string | null
  warehouseId: string
  warehouseCode: string
  warehouseName: string
  siteId: string
  siteName: string
  qtyOnHand: number
  qtyAvailable: number
  qtyHold: number
  manufactureDate: string | null
  expiryDate: string | null
  lastReceiptAt: string | null
  lastIssueAt: string | null
}

export type StockGroup = {
  itemId: string
  itemCode: string
  itemName: string
  itemType: string
  itemSpec: string | null
  uom: string
  isLotTracked: boolean
  totalQtyOnHand: number
  totalQtyAvailable: number
  totalQtyHold: number
  lotCount: number
  warehouseCount: number
  hasUnlottedStock: boolean
  balances: StockBalanceRow[]
}

export type StockTotals = {
  items: number
  lines: number
  lots: number
  onHand: number
  available: number
  hold: number
  unlottedLines: number
  unlottedOnHand: number
}

export type StockPageResult = {
  groups: StockGroup[]
  total: number
  page: number
  pageSize: number
  totalPages: number
  query: string
  /** 검색·필터 조건에 맞는 전체 */
  totals: StockTotals
  /** 지금 페이지에 보이는 품목만 */
  pageTotals: StockTotals
}

const round6 = (n: number) => Math.round(n * 1e6) / 1e6
const num = (v: unknown) => round6(Number(v ?? 0))

function normalizeParams(params: StockQueryParams) {
  const pageSize = Math.min(Math.max(Math.floor(Number(params.pageSize)) || STOCK_PAGE_SIZE_DEFAULT, 1), STOCK_PAGE_SIZE_MAX)
  const itemTypes = (params.itemTypes ?? []).filter((t) => ITEM_TYPES.includes(t))
  const sort: StockSortKey = params.sort && ["code", "name", "onHand", "available"].includes(params.sort) ? params.sort : "code"
  return {
    scope: params.scope,
    terms: parseIssueSearchTerms(params.q),
    siteId: params.siteId && params.siteId !== "all" ? params.siteId : undefined,
    warehouseId: params.warehouseId && params.warehouseId !== "all" ? params.warehouseId : undefined,
    includeZero: params.includeZero === true,
    itemTypes,
    page: normalizeIssuePage(params.page),
    pageSize,
    sort,
    dir: params.dir === "desc" ? ("desc" as const) : ("asc" as const),
  }
}

function contains(column: Prisma.Sql, term: string): Prisma.Sql {
  return Prisma.sql`strpos(lower(COALESCE(${column}, '')), lower(${term})) > 0`
}

/** 품목 그룹을 만드는 집계 쿼리(행 필터 + 검색 + 그룹 집계). 페이지·합계·내보내기가 같은 조건을 쓰도록 한 곳에서 만든다. */
function groupedCte(tenantId: string, p: ReturnType<typeof normalizeParams>): Prisma.Sql {
  const conds: Prisma.Sql[] = [
    Prisma.sql`b."tenantId" = ${tenantId}`,
    Prisma.sql`i."tenantId" = ${tenantId}`,
    Prisma.sql`w."tenantId" = ${tenantId}`,
    Prisma.sql`(b."lotId" IS NULL OR l."tenantId" = ${tenantId})`,
  ]
  if (p.scope === "MATERIAL") {
    // 자재재고 = 원자재·소모품 + 구매입고(PO RECEIPT) 이력이 있는 반제품(A-18)
    conds.push(Prisma.sql`(i."itemType"::text IN ('RAW_MATERIAL', 'CONSUMABLE') OR (i."itemType"::text = 'SEMI_FINISHED' AND EXISTS (
      SELECT 1 FROM "InventoryTransaction" t WHERE t."tenantId" = ${tenantId} AND t."itemId" = i.id AND t."txType"::text = 'RECEIPT' AND t."refType" = 'PURCHASE_ORDER')))`)
  }
  if (p.siteId) conds.push(Prisma.sql`w."siteId" = ${p.siteId}`)
  if (p.warehouseId) conds.push(Prisma.sql`b."warehouseId" = ${p.warehouseId}`)
  if (!p.includeZero) conds.push(Prisma.sql`b."qtyOnHand" <> 0`)
  if (p.itemTypes.length > 0) conds.push(Prisma.sql`i."itemType"::text IN (${Prisma.join(p.itemTypes)})`)

  const having: Prisma.Sql[] = p.terms.map((term) => Prisma.sql`bool_or(${Prisma.join(
    [contains(Prisma.sql`i.code`, term), contains(Prisma.sql`i.name`, term), contains(Prisma.sql`i.spec`, term), contains(Prisma.sql`l."lotNo"`, term), contains(Prisma.sql`w.name`, term), contains(Prisma.sql`w.code`, term)],
    " OR ",
  )})`)
  const havingSql = having.length > 0 ? Prisma.sql`HAVING ${Prisma.join(having, " AND ")}` : Prisma.empty

  return Prisma.sql`
    SELECT i.id AS item_id, i.code AS code, i.name AS name,
           SUM(b."qtyOnHand") AS on_hand, SUM(b."qtyAvailable") AS available, SUM(b."qtyHold") AS hold,
           COUNT(b.id) AS lines, COUNT(DISTINCT b."lotId") AS lots,
           COUNT(*) FILTER (WHERE i."isLotTracked" AND b."lotId" IS NULL AND b."qtyOnHand" > 0) AS unlotted_lines,
           COALESCE(SUM(b."qtyOnHand") FILTER (WHERE i."isLotTracked" AND b."lotId" IS NULL AND b."qtyOnHand" > 0), 0) AS unlotted_on_hand
    FROM "InventoryBalance" b
    JOIN "Item" i ON i.id = b."itemId"
    JOIN "Warehouse" w ON w.id = b."warehouseId"
    LEFT JOIN "Lot" l ON l.id = b."lotId"
    WHERE ${Prisma.join(conds, " AND ")}
    GROUP BY i.id, i.code, i.name
    ${havingSql}`
}

type GroupRow = {
  item_id: string; code: string; name: string
  on_hand: Prisma.Decimal | null; available: Prisma.Decimal | null; hold: Prisma.Decimal | null
  lines: bigint; lots: bigint; unlotted_lines: bigint; unlotted_on_hand: Prisma.Decimal | null
}

function orderBySql(p: ReturnType<typeof normalizeParams>): Prisma.Sql {
  const dir = p.dir === "desc" ? Prisma.sql`DESC` : Prisma.sql`ASC`
  switch (p.sort) {
    case "name": return Prisma.sql`ORDER BY name ${dir}, code ASC`
    case "onHand": return Prisma.sql`ORDER BY on_hand ${dir}, code ASC`
    case "available": return Prisma.sql`ORDER BY available ${dir}, code ASC`
    default: return Prisma.sql`ORDER BY code ${dir}`
  }
}

function totalsFromRows(rows: GroupRow[]): StockTotals {
  return rows.reduce<StockTotals>(
    (t, r) => ({
      items: t.items + 1,
      lines: t.lines + Number(r.lines),
      lots: t.lots + Number(r.lots),
      onHand: round6(t.onHand + num(r.on_hand)),
      available: round6(t.available + num(r.available)),
      hold: round6(t.hold + num(r.hold)),
      unlottedLines: t.unlottedLines + Number(r.unlotted_lines),
      unlottedOnHand: round6(t.unlottedOnHand + num(r.unlotted_on_hand)),
    }),
    { items: 0, lines: 0, lots: 0, onHand: 0, available: 0, hold: 0, unlottedLines: 0, unlottedOnHand: 0 },
  )
}

/** 지정한 품목들의 (필터를 통과한) 재고 행을 읽어 품목 그룹으로 만든다. 그룹 순서는 rows 순서를 따른다. */
async function loadGroups(tenantId: string, p: ReturnType<typeof normalizeParams>, rows: GroupRow[]): Promise<StockGroup[]> {
  if (rows.length === 0) return []
  const itemIds = rows.map((r) => r.item_id)
  const balances = await prisma.inventoryBalance.findMany({
    where: {
      tenantId,
      itemId: { in: itemIds },
      ...(p.warehouseId ? { warehouseId: p.warehouseId } : {}),
      ...(p.siteId ? { warehouse: { siteId: p.siteId, tenantId } } : { warehouse: { tenantId } }),
      ...(p.includeZero ? {} : { qtyOnHand: { not: 0 } }),
      OR: [{ lotId: null }, { lot: { tenantId } }],
    },
    include: {
      warehouse: { include: { site: true } },
      item: { select: { id: true, code: true, name: true, itemType: true, uom: true, spec: true, isLotTracked: true } },
      lot: { select: { id: true, lotNo: true, manufactureDate: true, expiryDate: true } },
    },
    orderBy: [{ warehouse: { name: "asc" } }, { lot: { lotNo: "asc" } }],
  })

  // 최근 입고·출고 일자(자재재고 화면): 지금 읽은 품목만 대상으로 한다.
  const lastReceipt = new Map<string, Date>()
  const lastIssue = new Map<string, Date>()
  if (p.scope === "MATERIAL") {
    const txRows = await prisma.inventoryTransaction.findMany({
      where: { tenantId, itemId: { in: itemIds }, txType: { in: ["RECEIPT", "ISSUE"] } },
      select: { itemId: true, lotId: true, fromLocationId: true, toLocationId: true, txType: true, txAt: true },
      orderBy: { txAt: "desc" },
    })
    for (const tx of txRows) {
      const warehouseId = tx.txType === "RECEIPT" ? tx.toLocationId : tx.fromLocationId
      if (!warehouseId) continue
      const key = `${tx.itemId}:${tx.lotId ?? "NO_LOT"}:${warehouseId}`
      if (tx.txType === "RECEIPT" && !lastReceipt.has(key)) lastReceipt.set(key, tx.txAt)
      if (tx.txType === "ISSUE" && !lastIssue.has(key)) lastIssue.set(key, tx.txAt)
    }
  }

  const byItem = new Map<string, typeof balances>()
  for (const b of balances) {
    const list = byItem.get(b.itemId) ?? []
    list.push(b)
    byItem.set(b.itemId, list)
  }
  const groups: StockGroup[] = []
  for (const r of rows) {
    const list = byItem.get(r.item_id) ?? []
    const first = list[0]?.item
    if (!first) continue
    groups.push({
      itemId: first.id,
      itemCode: first.code,
      itemName: first.name,
      itemType: first.itemType,
      itemSpec: first.spec ?? null,
      uom: first.uom,
      isLotTracked: first.isLotTracked ?? false,
      totalQtyOnHand: num(r.on_hand),
      totalQtyAvailable: num(r.available),
      totalQtyHold: num(r.hold),
      lotCount: Number(r.lots),
      warehouseCount: new Set(list.map((b) => b.warehouseId)).size,
      hasUnlottedStock: Number(r.unlotted_lines) > 0,
      balances: list.map((b) => {
        const key = `${b.itemId}:${b.lotId ?? "NO_LOT"}:${b.warehouseId}`
        return {
          balanceId: b.id,
          lotId: b.lotId,
          lotNo: b.lot?.lotNo ?? null,
          warehouseId: b.warehouseId,
          warehouseCode: b.warehouse.code,
          warehouseName: b.warehouse.name,
          siteId: b.warehouse.siteId,
          siteName: b.warehouse.site.name,
          qtyOnHand: Number(b.qtyOnHand),
          qtyAvailable: Number(b.qtyAvailable),
          qtyHold: Number(b.qtyHold),
          manufactureDate: b.lot?.manufactureDate instanceof Date ? b.lot.manufactureDate.toISOString() : null,
          expiryDate: b.lot?.expiryDate instanceof Date ? b.lot.expiryDate.toISOString() : null,
          lastReceiptAt: lastReceipt.get(key)?.toISOString() ?? null,
          lastIssueAt: lastIssue.get(key)?.toISOString() ?? null,
        }
      }),
    })
  }
  return groups
}

/** 한 페이지 분량의 품목 그룹 + 전체/페이지 합계. */
export async function queryStockPage(tenantId: string, params: StockQueryParams): Promise<StockPageResult> {
  const p = normalizeParams(params)
  const cte = groupedCte(tenantId, p)
  const totalRows = await prisma.$queryRaw<GroupRow[]>(Prisma.sql`WITH g AS (${cte}) SELECT * FROM g`)
  const totals = totalsFromRows(totalRows)
  const total = totalRows.length
  const totalPages = Math.max(1, Math.ceil(total / p.pageSize))
  const page = Math.min(p.page, totalPages)
  const pageRows = await prisma.$queryRaw<GroupRow[]>(
    Prisma.sql`WITH g AS (${cte}) SELECT * FROM g ${orderBySql(p)} LIMIT ${p.pageSize} OFFSET ${(page - 1) * p.pageSize}`,
  )
  const groups = await loadGroups(tenantId, p, pageRows)
  return { groups, total, page, pageSize: p.pageSize, totalPages, query: p.terms.join(" "), totals, pageTotals: totalsFromRows(pageRows) }
}

export type StockExportResult =
  | { ok: true; groups: StockGroup[]; lines: number; groupsCount: number }
  | { ok: false; lines: number; max: number }

/** 검색·필터 조건에 맞는 전체 결과(페이지 구분 없음). 재고 라인 수가 상한을 넘으면 거부한다. */
export async function exportStockGroups(tenantId: string, params: StockQueryParams): Promise<StockExportResult> {
  const p = normalizeParams(params)
  const rows = await prisma.$queryRaw<GroupRow[]>(Prisma.sql`WITH g AS (${groupedCte(tenantId, p)}) SELECT * FROM g ${orderBySql(p)}`)
  const lines = rows.reduce((s, r) => s + Number(r.lines), 0)
  if (lines > STOCK_EXPORT_MAX_LINES) return { ok: false, lines, max: STOCK_EXPORT_MAX_LINES }
  const groups = await loadGroups(tenantId, p, rows)
  return { ok: true, groups, lines, groupsCount: rows.length }
}

/** 필터 선택지: 사이트·창고 목록(현재 재고가 있든 없든 테넌트 전체). */
export async function getStockFilterOptions(tenantId: string) {
  const [sites, warehouses] = await Promise.all([
    prisma.site.findMany({ where: { tenantId }, select: { id: true, code: true, name: true }, orderBy: { code: "asc" } }),
    prisma.warehouse.findMany({ where: { tenantId }, select: { id: true, code: true, name: true, siteId: true }, orderBy: { code: "asc" } }),
  ])
  return { sites, warehouses }
}
