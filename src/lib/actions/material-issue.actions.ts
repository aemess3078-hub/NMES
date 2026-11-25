"use server"

import { prisma } from "@/lib/db/prisma"
import { requireRole } from "@/lib/auth"
import { revalidatePath } from "next/cache"
import type { WipUnit } from "@prisma/client"
import { requireResourcePermission, requireResourceReadAccess } from "@/lib/auth/role-permissions"
import {
  lockWorkOrderForUpdate,
  withQuantityTransactionRetry,
} from "@/lib/quantity-concurrency"
import { recordAuditLog, summarizeAuditItems } from "@/lib/audit-log"
import { Prisma } from "@prisma/client"
import { randomUUID } from "node:crypto"
import { toUserMessage } from "@/lib/errors/user-error"
import { requireMaterialIssueReader } from "@/lib/material-issue/lot-read-access"
import {
  findIssueWorkOrderPage,
  normalizeIssuePage,
  normalizeIssuePageSize,
  parseIssueSearchTerms,
} from "@/lib/material-issue/issue-search"
import { lockLotForShare } from "@/lib/quantity-concurrency"
import {
  computeRequiredMaterialQty,
  ISSUE_REQUEST_CONFLICT_MESSAGE,
  ISSUE_REQUEST_ID_INVALID_MESSAGE,
  ISSUE_REQUEST_TX_NO_CONFLICT_MESSAGE,
  findIssueQuantityViolation,
  hashIssueRequest,
  isValidIssueRequestId,
  issueQuantityViolationMessage,
  issueRequestTxNo,
  issueRequestTxPrefix,
  issueTxNote,
  issueTxNoteHasHash,
  netIssuedScaledByItem,
  requiredScaledByItem,
  toScaledQuantity as toScaledIssueQty,
  type NormalizedIssueLine,
} from "@/lib/material-issue/issue-quantity"
import { evaluateLotIssueEligibility, lotIssueBlockedMessage } from "@/lib/material-issue/lot-eligibility"
import { lockInventoryBalancesForUpdate } from "@/lib/quantity-concurrency"
import { formatScaledQty } from "@/lib/quantity-scale"

// ─── Types ────────────────────────────────────────────────────────────────────

export type MaterialRequirement = {
  itemId: string
  item: { id: string; code: string; name: string; uom: string; spec: string | null; isLotTracked: boolean; itemType: string }
  requiredQty: number
  issuedQty: number
  pendingQty: number
  currentStock: number        // 전체 창고 합산 가용재고
  reservationId: string | null
}

export type LotStockOption = {
  lotId: string
  lotNo: string
  warehouseId: string
  warehouseCode: string
  warehouseName: string
  qtyAvailable: number
  unit: string
  /** FIFO 기준 입고일(ISO) */
  inboundAt?: string | null
}

export type WorkOrderForIssue = {
  id: string
  orderNo: string
  status: string
  plannedQty: number
  dueDate: Date | null
  manufacturingNo: string | null
  item: { id: string; code: string; name: string }
  site: { id: string; name: string }
  materials: MaterialRequirement[]
  allIssued: boolean
}

export type WarehouseStockOption = {
  id: string
  code: string
  name: string
  itemStocks: Record<string, number>   // itemId → qtyAvailable
}

export type IssueMaterialInput = {
  workOrderId: string
  siteId: string
  /**
   * 멱등 키(영숫자/하이픈/밑줄 16~128자, UUID 권장). 하나의 출고 작업은 재시도에도 같은 값을 보낸다.
   * 같은 ID 의 재전송은 새 출고·재고 차감 없이 처음 결과를 돌려주고, 같은 ID 에 다른 내용이면 거부한다.
   * 생략하면 호출마다 새 키로 처리되어 재전송 방어는 없고 필요량 초과 검증만 적용된다.
   */
  requestId?: string
  warehouseId?: string
  items: {
    itemId: string
    warehouseId?: string
    lotId?: string | null      // LOT 관리 품목 단일 LOT (backward compat)
    lots?: { lotId: string; warehouseId: string; quantity: number }[]  // 다중 LOT 분할 출고
    issueQty: number           // lots 사용 시 합계와 일치해야 함
    requiredQty: number
    reservationId: string | null
  }[]
}

const QUANTITY_SCALE = 1_000_000

function toScaledQuantity(value: number): bigint | null {
  if (!Number.isFinite(value)) return null

  const scaled = Math.round(value * QUANTITY_SCALE)
  if (Math.abs(value - scaled / QUANTITY_SCALE) > 1e-9) return null

  return BigInt(scaled)
}

// ─── 자재출고 대상 WorkOrder 조회 ─────────────────────────────────────────────

const ISSUE_WORK_ORDER_STATUSES: ("RELEASED" | "IN_PROGRESS")[] = ["RELEASED", "IN_PROGRESS"]

const ISSUE_WORK_ORDER_INCLUDE = {
  item: { select: { id: true, code: true, name: true } },
  site: { select: { id: true, name: true } },
  bom: {
    include: {
      bomItems: {
        include: {
          componentItem: {
            select: { id: true, code: true, name: true, uom: true, spec: true, isLotTracked: true, itemType: true },
          },
        },
        orderBy: { seq: "asc" },
      },
    },
  },
  materialReservations: true,
} satisfies Prisma.WorkOrderInclude

type IssueWorkOrderRecord = Prisma.WorkOrderGetPayload<{ include: typeof ISSUE_WORK_ORDER_INCLUDE }>

const ISSUE_WORK_ORDER_ORDER_BY: Prisma.WorkOrderOrderByWithRelationInput[] = [{ dueDate: "asc" }, { orderNo: "asc" }]

export async function getWorkOrdersForIssue(
  tenantId: string
): Promise<WorkOrderForIssue[]> {
  await requireResourceReadAccess("PURCHASE_ORDER")
  const workOrders = await prisma.workOrder.findMany({
    where: { tenantId, status: { in: ISSUE_WORK_ORDER_STATUSES } },
    include: ISSUE_WORK_ORDER_INCLUDE,
    orderBy: ISSUE_WORK_ORDER_ORDER_BY,
  })
  return buildIssueRows(tenantId, workOrders)
}

export type WorkOrderIssuePage = {
  rows: WorkOrderForIssue[]
  /** 검색 조건과 같은 기준의 전체 결과 건수(페이지 크기와 무관). */
  total: number
  page: number
  pageSize: number
  totalPages: number
  query: string
}

/**
 * 자재출고현황 통합 검색 + 서버 페이지네이션(C-02, A-05). 범위(릴리즈/진행중 작업지시)와 정렬은 그대로이고 검색은 AND 로 적용된다.
 * 검색어는 LIKE 가 아니라 strpos 로 비교해 %, _, \ 가 와일드카드로 해석되지 않는다. 읽기 전용.
 * includeWorkOrderId: 다른 화면에서 작업지시를 지정해 넘어온 경우 검색·페이지와 무관하게 그 작업지시를 포함한다(범위 안일 때만).
 */
export async function searchWorkOrdersForIssue(
  clientTenantId: string,
  input: { q?: string; page?: number; pageSize?: number; includeWorkOrderId?: string } = {},
): Promise<WorkOrderIssuePage> {
  const { tenantId } = await requireMaterialIssueReader(clientTenantId)
  const terms = parseIssueSearchTerms(input.q)
  const pageSize = normalizeIssuePageSize(input.pageSize)
  const requestedPage = normalizeIssuePage(input.page)

  const found = await findIssueWorkOrderPage(prisma, {
    tenantId,
    statuses: ISSUE_WORK_ORDER_STATUSES,
    terms,
    page: requestedPage,
    pageSize,
  })
  const { total, page, totalPages } = found
  const fetched = found.ids.length
    ? await prisma.workOrder.findMany({ where: { tenantId, id: { in: found.ids } }, include: ISSUE_WORK_ORDER_INCLUDE })
    : []
  const byId = new Map(fetched.map((wo) => [wo.id, wo]))
  const workOrders = found.ids.map((id) => byId.get(id)).filter((wo): wo is IssueWorkOrderRecord => !!wo)

  const includeId = typeof input.includeWorkOrderId === "string" ? input.includeWorkOrderId.trim() : ""
  if (includeId && !workOrders.some((wo) => wo.id === includeId)) {
    const extra = await prisma.workOrder.findFirst({
      where: { id: includeId, tenantId, status: { in: ISSUE_WORK_ORDER_STATUSES } },
      include: ISSUE_WORK_ORDER_INCLUDE,
    })
    if (extra) workOrders.unshift(extra)
  }

  return { rows: await buildIssueRows(tenantId, workOrders), total, page, pageSize, totalPages, query: terms.join(" ") }
}

/** 화면 상단 요약(출고 대기/완료/제조번호 보유). 검색·페이지와 무관한 전체 범위 기준이며 필요한 열만 읽는다. */
export async function getMaterialIssueSummary(
  clientTenantId: string,
): Promise<{ pending: number; completed: number; withManufacturingNo: number }> {
  const { tenantId } = await requireMaterialIssueReader(clientTenantId)
  const rows = await prisma.workOrder.findMany({
    where: { tenantId, status: { in: ISSUE_WORK_ORDER_STATUSES } },
    select: {
      plannedQty: true,
      manufacturingNo: true,
      bom: { select: { bomItems: { select: { componentItemId: true, qtyPer: true, scrapRate: true } } } },
      materialReservations: { select: { itemId: true, issuedQty: true } },
    },
  })
  let pending = 0
  let completed = 0
  let withManufacturingNo = 0
  for (const wo of rows) {
    const plannedQty = Number(wo.plannedQty)
    const items = wo.bom.bomItems
    const allIssued =
      items.length > 0 &&
      items.every((bi) => {
        const required = computeRequiredMaterialQty(bi.qtyPer, plannedQty, bi.scrapRate)
        const reservation = wo.materialReservations.find((r) => r.itemId === bi.componentItemId)
        return Math.max(0, required - (reservation ? Number(reservation.issuedQty) : 0)) <= 0
      })
    if (allIssued) completed += 1
    else pending += 1
    if (wo.manufacturingNo) withManufacturingNo += 1
  }
  return { pending, completed, withManufacturingNo }
}

async function buildIssueRows(tenantId: string, workOrders: IssueWorkOrderRecord[]): Promise<WorkOrderForIssue[]> {
  // 전체 필요 품목 ID 수집 → 재고 일괄 조회
  const allItemIdSet = new Set(
    workOrders.flatMap((wo) => wo.bom.bomItems.map((bi) => bi.componentItemId))
  )
  const allItemIds = Array.from(allItemIdSet)

  const balances = await prisma.inventoryBalance.findMany({
    where: { tenantId, itemId: { in: allItemIds } },
    select: { itemId: true, qtyAvailable: true },
  })

  const stockMap = new Map<string, number>()
  for (const b of balances) {
    stockMap.set(
      b.itemId,
      (stockMap.get(b.itemId) ?? 0) + Number(b.qtyAvailable)
    )
  }

  return workOrders.map((wo) => {
    const plannedQty = Number(wo.plannedQty)

    const materials: MaterialRequirement[] = wo.bom.bomItems.map((bi) => {
      // 서버 검증(issueMaterialsForWorkOrder)과 같은 계산식 — 화면의 '잔여'와 서버의 출고 가능 잔량이 어긋나지 않게 한다
      const requiredQty = computeRequiredMaterialQty(bi.qtyPer, plannedQty, bi.scrapRate)
      const reservation = wo.materialReservations.find(
        (r) => r.itemId === bi.componentItemId
      )
      const issuedQty = reservation ? Number(reservation.issuedQty) : 0

      return {
        itemId: bi.componentItemId,
        item: bi.componentItem,
        requiredQty,
        issuedQty,
        pendingQty: Math.max(0, requiredQty - issuedQty),
        currentStock: stockMap.get(bi.componentItemId) ?? 0,
        reservationId: reservation?.id ?? null,
      }
    })

    return {
      id: wo.id,
      orderNo: wo.orderNo,
      status: wo.status,
      plannedQty,
      dueDate: wo.dueDate,
      manufacturingNo: wo.manufacturingNo,
      item: wo.item,
      site: wo.site,
      materials,
      allIssued: materials.length > 0 && materials.every((m) => m.pendingQty <= 0),
    }
  })
}

// ─── 창고 목록 (재고 포함) ─────────────────────────────────────────────────────

export async function getWarehousesWithStock(
  tenantId: string,
  itemIds: string[]
): Promise<WarehouseStockOption[]> {
  const warehouses = await prisma.warehouse.findMany({
    where: { tenantId },
    select: { id: true, code: true, name: true },
    orderBy: { name: "asc" },
  })

  if (itemIds.length === 0) {
    return warehouses.map((wh) => ({ ...wh, itemStocks: {} }))
  }

  const balances = await prisma.inventoryBalance.findMany({
    where: { tenantId, warehouseId: { in: warehouses.map((wh) => wh.id) }, itemId: { in: itemIds } },
    select: { warehouseId: true, itemId: true, qtyAvailable: true },
  })

  return warehouses.map((wh) => {
    const itemStocks: Record<string, number> = {}
    for (const b of balances.filter((b) => b.warehouseId === wh.id)) {
      itemStocks[b.itemId] = (itemStocks[b.itemId] ?? 0) + Number(b.qtyAvailable)
    }
    return { ...wh, itemStocks }
  })
}

// ─── LOT별 재고 조회 (품목 기준, 보관 창고 포함) ───────────────────────────

export async function getLotStockByItems(
  itemIds: string[],
  tenantId: string
): Promise<Record<string, LotStockOption[]>> {
  await requireResourceReadAccess("PURCHASE_ORDER")
  if (itemIds.length === 0) return {}

  const balances = await prisma.inventoryBalance.findMany({
    where: {
      tenantId,
      itemId: { in: itemIds },
      lotId: { not: null },
      qtyAvailable: { gt: 0 },
    },
    include: {
      lot: { select: { id: true, lotNo: true, status: true, expiryDate: true, createdAt: true } },
      item: { select: { uom: true } },
      warehouse: { select: { id: true, code: true, name: true } },
    },
    orderBy: [{ lot: { lotNo: "asc" } }, { warehouse: { name: "asc" } }],
  })

  // FIFO 기준 입고일: LOT 의 가장 이른 입고(RECEIPT) 거래. 없으면 LOT 생성일.
  const lotIds = Array.from(new Set(balances.map((b) => b.lotId).filter((id): id is string => !!id)))
  const inboundRows = lotIds.length === 0 ? [] : await prisma.inventoryTransaction.groupBy({
    by: ["lotId"],
    where: { tenantId, txType: "RECEIPT", lotId: { in: lotIds } },
    _min: { txAt: true },
  })
  const inboundByLot = new Map(inboundRows.map((r) => [r.lotId, r._min.txAt]))

  const result: Record<string, LotStockOption[]> = {}
  for (const b of balances) {
    if (!b.lot || Number(b.qtyAvailable) <= 0) continue
    // 격리·보류·소진·만료 LOT 와 유효기간이 지난 LOT 는 출고 선택 목록에 보이지 않는다(서버 출고 확정에서도 같은 규칙으로 거부).
    if (!evaluateLotIssueEligibility(b.lot).eligible) continue
    if (!result[b.itemId]) result[b.itemId] = []
    result[b.itemId].push({
      lotId: b.lot.id,
      lotNo: b.lot.lotNo,
      warehouseId: b.warehouse.id,
      warehouseCode: b.warehouse.code,
      warehouseName: b.warehouse.name,
      qtyAvailable: Number(b.qtyAvailable),
      unit: b.item.uom,
      inboundAt: (inboundByLot.get(b.lot.id) ?? b.lot.createdAt).toISOString(),
    })
  }
  // 화면의 LOT 목록은 입고일이 오래된 순(FIFO)으로 보여 준다.
  for (const list of Object.values(result)) {
    list.sort((a, b) => (a.inboundAt ?? "").localeCompare(b.inboundAt ?? "") || a.lotNo.localeCompare(b.lotNo))
  }
  return result
}

// ─── 자재출고 처리 ─────────────────────────────────────────────────────────────

export async function issueMaterialsForWorkOrder(
  data: IssueMaterialInput,
  tenantId: string
): Promise<{ ok: boolean; error?: string }> {
  await requireResourcePermission("PURCHASE_ORDER", "CREATE")
  const actor = await requireRole("OPERATOR")
  if (actor.tenantId !== tenantId) return { ok: false, error: "FORBIDDEN" }
  const activeItems = data.items.filter((i) => i.issueQty > 0)
  if (activeItems.length === 0)
    return { ok: false, error: "출고 수량을 입력하세요." }
  if (activeItems.some((item) => !Number.isFinite(item.issueQty))) {
    return { ok: false, error: "출고 수량이 올바르지 않습니다." }
  }
  if (data.requestId !== undefined && !isValidIssueRequestId(data.requestId)) {
    return { ok: false, error: ISSUE_REQUEST_ID_INVALID_MESSAGE }
  }
  const requestId = data.requestId ?? randomUUID()
  // 같은 품목이 여러 줄로 중복되면 필요량 검증이 흐려지므로 한 줄로 합쳐 보내도록 거부한다(다중 LOT 는 lots 로 분할).
  if (new Set(activeItems.map((item) => item.itemId)).size !== activeItems.length) {
    return { ok: false, error: "같은 자재가 중복으로 입력되었습니다. 한 줄로 합치고 LOT 는 분할 출고로 지정해 주세요." }
  }

  // ── 다중 LOT 검증 (트랜잭션 전) ─────────────────────────────────────────────
  for (const item of activeItems) {
    if (!item.lots || item.lots.length === 0) continue
    const lotIds = item.lots.map((l) => l.lotId)
    if (new Set(lotIds).size !== lotIds.length) {
      return { ok: false, error: "동일 LOT가 중복 선택되었습니다." }
    }
    const issueQtyScaled = toScaledQuantity(item.issueQty)
    if (issueQtyScaled === null || issueQtyScaled <= BigInt(0)) {
      return { ok: false, error: "출고 수량이 올바르지 않습니다." }
    }
    let sumQtyScaled = BigInt(0)
    for (const lot of item.lots) {
      if (!lot.warehouseId) {
        return { ok: false, error: "LOT 출고 창고가 누락되었습니다." }
      }
      const lotQtyScaled = toScaledQuantity(lot.quantity)
      if (lotQtyScaled === null || lotQtyScaled <= BigInt(0)) {
        return { ok: false, error: "LOT별 출고 수량은 0보다 커야 합니다." }
      }
      sumQtyScaled += lotQtyScaled
    }
    if (sumQtyScaled !== issueQtyScaled) {
      const sumQty = Number(sumQtyScaled) / QUANTITY_SCALE
      return {
        ok: false,
        error: `LOT 수량 합계(${sumQty})가 출고수량(${item.issueQty})과 일치하지 않습니다.`,
      }
    }
  }

  // ── 다중 LOT 항목을 LOT별 단일 항목으로 전개 ───────────────────────────────
  type ExpandedItem = {
    itemId: string
    warehouseId?: string
    lotId: string | null
    issueQty: number
    requiredQty: number
    reservationId: string | null
  }
  const expandedItems: ExpandedItem[] = activeItems.flatMap((item) => {
    if (item.lots && item.lots.length > 0) {
      return item.lots.map((lot) => ({
        itemId: item.itemId,
        warehouseId: lot.warehouseId,
        lotId: lot.lotId,
        issueQty: lot.quantity,
        requiredQty: item.requiredQty,
        reservationId: item.reservationId,
      }))
    }
    return [{
      itemId: item.itemId,
      warehouseId: item.warehouseId,
      lotId: item.lotId ?? null,
      issueQty: item.issueQty,
      requiredQty: item.requiredQty,
      reservationId: item.reservationId,
    }]
  })

  // 수량은 소수점 6자리 정수로 환산해 정확히 비교한다(6자리 초과·0 이하는 거부)
  for (const item of expandedItems) {
    const scaled = toScaledIssueQty(item.issueQty)
    if (scaled === null || scaled <= BigInt(0)) return { ok: false, error: "출고 수량이 올바르지 않습니다. (0보다 크고 소수점 6자리 이하)" }
  }
  const normalizedLines: NormalizedIssueLine[] = expandedItems.map((item) => ({
    itemId: item.itemId,
    warehouseId: item.warehouseId ?? data.warehouseId ?? null,
    lotId: item.lotId,
    qtyScaled: toScaledIssueQty(item.issueQty) as bigint,
  }))
  const requestHash = hashIssueRequest(data.workOrderId, normalizedLines)

  // LOT 관리 여부 일괄 조회 (트랜잭션 외부 — 읽기 전용)
  const uniqueItemIds = Array.from(new Set(expandedItems.map((i) => i.itemId)))
  const itemRecords = await prisma.item.findMany({
    where: { id: { in: uniqueItemIds }, tenantId },
    select: { id: true, code: true, uom: true, isLotTracked: true },
  })
  const itemMetaMap = new Map(itemRecords.map((r) => [r.id, r]))

  // 작업지시 정보 조회 (제조번호 + WipUnit 생성용 컨텍스트)
  const workOrder = await prisma.workOrder.findUnique({
    where: { id: data.workOrderId },
    select: {
      id: true,
      tenantId: true,
      siteId: true,
      itemId: true,
      plannedQty: true,
      manufacturingNo: true,
      status: true,
      bom: { select: { bomItems: { select: { componentItemId: true } } } },
      operations: {
        select: {
          id: true,
          seq: true,
          status: true,
          routingOperation: {
            select: { workCenterId: true },
          },
        },
        orderBy: { seq: "asc" },
      },
    },
  })

  if (!workOrder || workOrder.tenantId !== tenantId) {
    return { ok: false, error: "작업지시를 찾을 수 없습니다." }
  }
  if (workOrder.status !== "RELEASED" && workOrder.status !== "IN_PROGRESS") {
    return { ok: false, error: "출고 가능한 상태(발행·진행중)의 작업지시가 아닙니다." }
  }

  // 이 작업지시에 출고할 수 있는 자재(BOM 구성품)인지 서버에서 확인한다. 대체자재(ItemSubstitute)는 기존과 같이 출고 로직에서 쓰지 않는다.
  const bomComponentIds = new Set(workOrder.bom.bomItems.map((b) => b.componentItemId))
  const notInBom = uniqueItemIds.filter((id) => !bomComponentIds.has(id))
  if (notInBom.length > 0) {
    const names = notInBom.map((id) => itemMetaMap.get(id)?.code ?? id).join(", ")
    return { ok: false, error: `출고 불가: ${names} 품목은 이 작업지시의 BOM 구성품이 아닙니다.` }
  }

  // 자재예약 ID 가 이 작업지시·해당 품목의 예약인지 확인한다(없음/다른 작업지시/다른 품목은 같은 오류).
  const reservationIds = Array.from(new Set(activeItems.map((i) => i.reservationId).filter((id): id is string => !!id)))
  if (reservationIds.length > 0) {
    const reservations = await prisma.materialReservation.findMany({ where: { id: { in: reservationIds } }, select: { id: true, workOrderId: true, itemId: true } })
    const reservationMap = new Map(reservations.map((r) => [r.id, r]))
    const invalid = activeItems.some((i) => {
      if (!i.reservationId) return false
      const r = reservationMap.get(i.reservationId)
      return !r || r.workOrderId !== data.workOrderId || r.itemId !== i.itemId
    })
    if (invalid) return { ok: false, error: "자재예약 정보가 이 작업지시·품목과 일치하지 않습니다. 화면을 새로고침한 뒤 다시 시도해 주세요." }
  }

  const firstOperation = workOrder?.operations[0] ?? null
  if (workOrder && !firstOperation) {
    console.warn(
      `[material-issue] WorkOrder ${data.workOrderId} has no operations; skipping WipUnit creation.`
    )
  }

  // txNo 사전 생성 (트랜잭션 외부) — count 기반 채번은 동시요청에서 unique 충돌이 쉬워
  // timestamp + random suffix를 사용한다. 업무 정합성은 아래 transaction이 보장한다.
  // 요청 ID 를 결정적으로 넣는다((tenantId, txNo) 고유 제약이 같은 요청의 이중 처리를 DB 에서도 막는다).
  const txNos = expandedItems.map((_, index) => issueRequestTxNo(requestId, index))
  let replayed = false

  try {
    await withQuantityTransactionRetry(() => prisma.$transaction(async (tx) => {
      replayed = false
      await lockWorkOrderForUpdate(tx, tenantId, data.workOrderId)

      // ── 멱등성: 같은 요청 ID 가 이미 처리됐는지 잠금 안에서 확인한다 ──
      const priorTx = await tx.inventoryTransaction.findFirst({
        where: { tenantId, txNo: { startsWith: issueRequestTxPrefix(requestId) } },
        orderBy: { txNo: "asc" },
        select: { refId: true, note: true },
      })
      if (priorTx) {
        if (priorTx.refId === data.workOrderId && issueTxNoteHasHash(priorTx.note, requestHash)) {
          replayed = true
          return
        }
        throw new Error(ISSUE_REQUEST_CONFLICT_MESSAGE)
      }

      // ── 필요량 대비 출고 가능 수량 검증: BOM 필요량 - 기출고(ISSUE-RETURN) 잔량을 넘는 요청은 거부 ──
      // 필요량은 클라이언트 값이 아니라 서버가 작업지시 계획수량 × BOM 으로 계산한다(계획수량을 늘린 추가 생산이면 필요량도 함께 늘어난다).
      const lockedWorkOrder = await tx.workOrder.findFirst({
        where: { id: data.workOrderId, tenantId },
        select: { plannedQty: true, bom: { select: { bomItems: { select: { componentItemId: true, qtyPer: true, scrapRate: true, componentItem: { select: { code: true } } } } } } },
      })
      if (!lockedWorkOrder) throw new Error("작업지시를 찾을 수 없습니다.")
      const requiredByItem = requiredScaledByItem(lockedWorkOrder.bom.bomItems, lockedWorkOrder.plannedQty)
      const requestedByItem = new Map<string, bigint>()
      for (const line of normalizedLines) requestedByItem.set(line.itemId, (requestedByItem.get(line.itemId) ?? BigInt(0)) + line.qtyScaled)
      const issuedLedger = await tx.inventoryTransaction.findMany({
        where: { tenantId, refType: "WORK_ORDER", refId: data.workOrderId, itemId: { in: Array.from(requestedByItem.keys()) }, txType: { in: ["ISSUE", "RETURN"] } },
        select: { itemId: true, txType: true, qty: true },
      })
      const violation = findIssueQuantityViolation(requestedByItem, requiredByItem, netIssuedScaledByItem(issuedLedger))
      if (violation) {
        const code = lockedWorkOrder.bom.bomItems.find((b) => b.componentItemId === violation.itemId)?.componentItem.code ?? itemMetaMap.get(violation.itemId)?.code ?? violation.itemId
        throw new Error(issueQuantityViolationMessage(code, violation))
      }
      const requiredQtyByItem = new Map(Array.from(requiredByItem.entries()).map(([id, scaled]) => [id, Number(formatScaledQty(scaled))]))

      // LOT 행 공유 잠금(FOR SHARE) — 항상 LOT ID 오름차순. 출고 확정 동안 LOT 상태 변경이 끼어들지 못한다.
      const lotIdsToLock = Array.from(new Set(expandedItems.filter((i) => itemMetaMap.get(i.itemId)?.isLotTracked && i.lotId).map((i) => i.lotId as string))).sort()
      for (const lockLotId of lotIdsToLock) await lockLotForShare(tx, tenantId, lockLotId)

      // 재고 행 잠금 — 같은 재고를 두고 경쟁하는 동시 출고가 ID 순서로 직렬화된다(교착 방지).
      const balanceRows = await tx.inventoryBalance.findMany({
        where: {
          tenantId,
          OR: expandedItems.map((i) => {
            const meta = itemMetaMap.get(i.itemId)
            const wh = i.warehouseId ?? data.warehouseId
            return meta?.isLotTracked
              ? { itemId: i.itemId, lotId: i.lotId ?? "__none__", ...(wh ? { warehouseId: wh } : {}) }
              : { itemId: i.itemId, lotId: null, ...(wh ? { warehouseId: wh } : {}) }
          }),
        },
        select: { id: true },
      })
      await lockInventoryBalancesForUpdate(tx, balanceRows.map((b) => b.id))

      // ── 0. WipUnit 중복/차단 검증 (자재 루프 진입 전) ─────────────────────
      //  - 같은 작업지시의 원본 WipUnit (parent/sourceProductionResult 없음)
      //    중 비-terminal 상태가 있으면 재사용한다.
      //    재사용 대상: WAITING/IN_PROCESS/ON_HOLD/OUTSOURCED/IN_TRANSIT/RECEIVED/REWORK
      //  - terminal(COMPLETED/SCRAPPED) 원본만 있으면 잘못된 추가출고로
      //    판단하여 즉시 에러 (트랜잭션 전체 롤백)
      //  - 두 조회 모두 비면 신규 생성을 허용한다.
      let wipUnit: WipUnit | null = null
      if (workOrder) {
        wipUnit = await tx.wipUnit.findFirst({
          where: {
            workOrderId: data.workOrderId,
            parentWipUnitId: null,
            sourceProductionResultId: null,
            status: {
              in: [
                "WAITING",
                "IN_PROCESS",
                "ON_HOLD",
                "OUTSOURCED",
                "IN_TRANSIT",
                "RECEIVED",
                "REWORK",
              ],
            },
          },
        })
        if (!wipUnit) {
          const blockedOriginal = await tx.wipUnit.findFirst({
            where: {
              workOrderId: data.workOrderId,
              parentWipUnitId: null,
              sourceProductionResultId: null,
              status: { in: ["COMPLETED", "SCRAPPED"] },
            },
            select: { id: true, status: true },
          })
          if (blockedOriginal) {
            throw new Error(
              "이미 완료 또는 폐기된 작업지시에는 추가 자재출고로 WIP를 생성할 수 없습니다."
            )
          }
        }
      }

      let firstTxId: string | null = null

      for (let i = 0; i < expandedItems.length; i++) {
        const item = expandedItems[i]
        const txNo = txNos[i]
        const meta = itemMetaMap.get(item.itemId)
        let warehouseId = item.warehouseId ?? data.warehouseId
        if (!meta?.isLotTracked && !warehouseId) {
          throw new Error(
            `출고 창고 미선택: ${meta?.code ?? item.itemId} 품목의 출고 창고를 선택하세요.`
          )
        }

        // ── LOT 결정 ──────────────────────────────────────────────────────────
        let lotId: string | null = null
        let balance:
          | Awaited<ReturnType<typeof tx.inventoryBalance.findFirst>>
          | null = null
        if (meta?.isLotTracked) {
          if (!item.lotId) {
            throw new Error(
              `LOT 관리 품목(${meta.code})은 출고 시 LOT를 지정해야 합니다.`
            )
          }
          lotId = item.lotId
          // 출고 적격성(LOT 상태·유효기간): 격리·보류·소진·만료 LOT 와 유효기간이 지난 LOT 는 출고할 수 없다. 거부되면 전체 롤백.
          const lotState = await tx.lot.findFirst({ where: { id: lotId, tenantId }, select: { lotNo: true, status: true, expiryDate: true, itemId: true } })
          if (!lotState || lotState.itemId !== item.itemId) {
            throw new Error(`LOT를 찾을 수 없거나 ${meta.code} 품목의 LOT가 아닙니다.`)
          }
          const eligibility = evaluateLotIssueEligibility(lotState)
          if (!eligibility.eligible) throw new Error(lotIssueBlockedMessage(lotState.lotNo, eligibility))
          if (warehouseId) {
            balance = await tx.inventoryBalance.findFirst({
              where: {
                tenantId,
                itemId: item.itemId,
                lotId,
                warehouseId,
              },
            })
          } else {
            balance = await tx.inventoryBalance.findFirst({
              where: {
                tenantId,
                itemId: item.itemId,
                lotId,
                qtyAvailable: { gte: item.issueQty },
              },
              orderBy: { qtyAvailable: "desc" },
            })
            warehouseId = balance?.warehouseId
          }
        }
        // 비LOT 품목: lotId = null (partial unique index가 단일 row를 보장)

        // ── 1. InventoryBalance 조회 (lotId 포함) ────────────────────────────
        if (!meta?.isLotTracked) {
          balance = await tx.inventoryBalance.findFirst({
            where: {
              tenantId,
              warehouseId,
              itemId: item.itemId,
              lotId: null,
            },
          })
        }

        if (!balance) {
          const lotInfo = lotId ? ` LOT(${item.lotId})` : ""
          throw new Error(
            `재고 없음: 해당 창고에 ${meta?.code ?? item.itemId}${lotInfo} 재고가 없습니다.`
          )
        }

        const resolvedWarehouseId = balance.warehouseId
        const availableQty = Number(balance.qtyAvailable)
        if (availableQty < item.issueQty) {
          const lotInfo = lotId ? ` LOT(${item.lotId})` : ""
          throw new Error(
            `가용재고 부족: ${meta?.code ?? item.itemId}${lotInfo} — 가용재고 ${availableQty}, 출고 요청 ${item.issueQty}`
          )
        }
        const newQty = Number(balance.qtyOnHand) - item.issueQty
        if (newQty < 0) {
          const lotInfo = lotId ? ` LOT(${item.lotId})` : ""
          throw new Error(
            `재고 부족: ${meta?.code ?? item.itemId}${lotInfo} — 현재 재고 ${Number(balance.qtyOnHand)}, 출고 요청 ${item.issueQty}`
          )
        }

        // ── 2. InventoryTransaction 기록 (lotId 포함) ────────────────────────
        const inventoryTx = await tx.inventoryTransaction.create({
          data: {
            tenantId,
            itemId: item.itemId,
            lotId,
            fromLocationId: resolvedWarehouseId,
            txNo,
            txType: "ISSUE",
            qty: item.issueQty,
            refType: "WORK_ORDER",
            refId: data.workOrderId,
            note: issueTxNote(requestHash),
            txAt: new Date(),
          },
        })

        if (!firstTxId) firstTxId = inventoryTx.id

        // ── 2-0. WipUnit 지연 생성 + WipMovement CREATED 1회 기록 ────────────
        //        - active WipUnit이 없고 첫 공정이 존재할 때만 생성
        //        - 첫 InventoryTransaction.id를 sourceId로 사용
        //        - 한 번 생성되면 wipUnit이 채워져 이후 루프에서 재진입하지 않음
        if (!wipUnit && firstOperation && workOrder) {
          wipUnit = await tx.wipUnit.create({
            data: {
              tenantId,
              siteId: workOrder.siteId,
              workOrderId: data.workOrderId,
              workOrderOperationId: firstOperation.id,
              itemId: workOrder.itemId,
              manufacturingNo: workOrder.manufacturingNo,
              currentWorkCenterId: firstOperation.routingOperation.workCenterId,
              qty: workOrder.plannedQty,
              status: "WAITING",
            },
          })
          await tx.wipMovement.create({
            data: {
              tenantId,
              siteId: workOrder.siteId,
              wipUnitId: wipUnit.id,
              movementType: "CREATED",
              toOperationId: firstOperation.id,
              toWorkCenterId: firstOperation.routingOperation.workCenterId,
              qty: workOrder.plannedQty,
              sourceType: "MATERIAL_ISSUE",
              sourceId: firstTxId,
              note: "자재출고로 WIP 생성",
            },
          })
        }

        // ── 2-1. WorkOrderMaterialLot (의료기기 추적성: 제조번호↔원자재 LOT)
        //        LOT 관리 품목 + LOT 지정된 경우에만 기록
        //        WipUnit이 존재하면 같은 트랜잭션에서 WipUnitMaterialLot 연결
        if (lotId) {
          const lotRecord = await tx.lot.findUnique({
            where: { id: lotId },
            select: { lotNo: true },
          })
          if (lotRecord) {
            const createdMaterialLot = await tx.workOrderMaterialLot.create({
              data: {
                tenantId,
                workOrderId: data.workOrderId,
                manufacturingNo: workOrder?.manufacturingNo ?? null,
                materialItemId: item.itemId,
                materialLotNo: lotRecord.lotNo,
                qty: item.issueQty,
                unit: meta?.uom ?? null,
                issuedAt: new Date(),
                inventoryTransactionId: inventoryTx.id,
              },
            })

            if (wipUnit) {
              await tx.wipUnitMaterialLot.create({
                data: {
                  tenantId,
                  wipUnitId: wipUnit.id,
                  workOrderMaterialLotId: createdMaterialLot.id,
                  materialItemId: item.itemId,
                  materialLotId: lotId,
                  materialLotNo: lotRecord.lotNo,
                  qty: item.issueQty,
                  unit: meta?.uom ?? null,
                },
              })
            }
          }
        }

        // ── 3. InventoryBalance 차감 ─────────────────────────────────────────
        const decremented = await tx.inventoryBalance.updateMany({
          where: {
            id: balance.id,
            tenantId,
            qtyOnHand: { gte: item.issueQty },
            qtyAvailable: { gte: item.issueQty },
          },
          data: {
            qtyOnHand: { decrement: item.issueQty },
            qtyAvailable: { decrement: item.issueQty },
          },
        })
        if (decremented.count !== 1) {
          const lotInfo = lotId ? ` LOT(${item.lotId})` : ""
          throw new Error(
            `가용재고 부족: ${meta?.code ?? item.itemId}${lotInfo} — 다른 작업으로 재고가 변경되었습니다. 현재 재고를 확인한 후 다시 시도해주세요.`
          )
        }

        // ── 4. MaterialReservation 갱신 ──────────────────────────────────────
        if (item.reservationId) {
          const res = await tx.materialReservation.findUnique({
            where: { id: item.reservationId },
          })
          if (res) {
            const newIssuedQty = Number(res.issuedQty) + item.issueQty
            const serverRequired = requiredQtyByItem.get(item.itemId) ?? Number(res.requiredQty)
            await tx.materialReservation.update({
              where: { id: item.reservationId },
              data: {
                issuedQty: newIssuedQty,
                requiredQty: serverRequired,
                status: newIssuedQty >= serverRequired ? "FULFILLED" : "PARTIAL",
              },
            })
          }
        } else {
          const existing = await tx.materialReservation.findFirst({
            where: { workOrderId: data.workOrderId, itemId: item.itemId },
          })
          if (existing) {
            const newIssuedQty = Number(existing.issuedQty) + item.issueQty
            const serverRequired = requiredQtyByItem.get(item.itemId) ?? Number(existing.requiredQty)
            await tx.materialReservation.update({
              where: { id: existing.id },
              data: {
                issuedQty: newIssuedQty,
                requiredQty: serverRequired,
                status: newIssuedQty >= serverRequired ? "FULFILLED" : "PARTIAL",
              },
            })
          } else {
            await tx.materialReservation.create({
              data: {
                workOrderId: data.workOrderId,
                itemId: item.itemId,
                requiredQty: requiredQtyByItem.get(item.itemId) ?? item.requiredQty,
                reservedQty: 0,
                issuedQty: item.issueQty,
                status:
                  item.issueQty >= (requiredQtyByItem.get(item.itemId) ?? item.requiredQty) ? "FULFILLED" : "PARTIAL",
              },
            })
          }
        }
      }
      if (replayed) return
      await recordAuditLog(tx, {
        tenantId,
        actor,
        entityType: "MaterialIssue",
        entityId: firstTxId ?? data.workOrderId,
        action: "CREATE",
        afterData: {
          workOrderId: data.workOrderId,
          siteId: data.siteId,
          transactionId: firstTxId,
          itemCount: expandedItems.length,
          items: summarizeAuditItems(expandedItems, ["itemId", "warehouseId", "lotId", "issueQty", "reservationId"]),
        },
        menuName: "자재출고",
      })
    }))

    revalidatePath("/app/mes/material-issue")
    revalidatePath("/app/mes/inventory")
    revalidatePath("/app/mes/material/stock")
    revalidatePath("/app/mes/inventory-transactions")
    revalidatePath("/app/mes/manufacturing-traceability")
    revalidatePath("/app/mes/production/wip-inventory")
    return { ok: true }
  } catch (e) {
    if (e instanceof Prisma.PrismaClientKnownRequestError && e.code === "P2002") {
      return { ok: false, error: ISSUE_REQUEST_TX_NO_CONFLICT_MESSAGE }
    }
    return { ok: false, error: toUserMessage(e, "자재출고를 처리하지 못했습니다. 잠시 후 다시 시도해 주세요.") }
  }
}
