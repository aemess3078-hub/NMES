/**
 * MRP 입력 구성 (서버 전용·읽기 전용). DB 에서 수요·재고·예정입고·BOM 을 읽어 순수 엔진(mrp-engine.ts) 입력으로 바꾼다. 쓰기 없음.
 *
 * 데이터 기준(37번 문서와 동일)
 *  - 수요: 상태가 확정(CONFIRMED)·생산중(IN_PRODUCTION)·부분출하(PARTIAL_SHIPPED) 인 수주의 미출하 수량(수주수량 - 출하수량).
 *    작성중·출하완료·종결·취소 수주는 제외한다. 납기 = 품목 납기 ?? 수주 납기.
 *  - 진행 중 생산: 작성중·발행·진행중 작업지시의 남은 생산량(계획수량 - 완제품 입고수량)을 그 작업지시가 연결된 수주 품목의 수요에서 뺀다
 *    (생산계획 품목에 충당 상한 allocatedQty 가 있으면 그 상한까지만). 같은 수요를 수주와 생산계획에서 두 번 세지 않는다.
 *  - 진행 중 작업지시의 자재 소요는 "계획수량 BOM 소요 - 이미 출고한 순수량(ISSUE - RETURN)" 만 수요로 넣는다(재고생산·여유생산·보충생산 작업지시 포함).
 *  - 가용재고: 재고 잔고의 가용수량(현재고 - 보류), 격리·보류·소진·유효기간 지난 LOT 는 제외. 재고조회 화면의 필터(재고 0 숨김 등)와 무관하다.
 *    출하예정 예약은 별도로 빼지 않는다(해당 수주의 미출하 수량이 이미 수요이므로 재고와 수요 양쪽에서 이중 차감하지 않기 위함). 자재예약(MaterialReservation)은 출고 기록일 뿐 재고를 묶지 않는다.
 *  - 예정입고: ORDERED·PARTIAL_RECEIVED 발주의 (발주 - 입고 - 종결) 잔량, 입고예정일 = 발주 입고예정일. DRAFT 발주는 확정이 아니므로 구분해 includeDraftReceipts 일 때만 사용.
 *    CLOSED·CANCELLED·RECEIVED 발주와 외주발주(OS-/[OUTSOURCING], 재공 이동이라 일반 원자재 예정입고가 아님)는 제외.
 *  - BOM: ACTIVE 중 기본 BOM 1개(기본이 없고 ACTIVE 가 하나뿐이면 그것). 없음·여러 개·비활성·수량 오류는 엔진 경고로 넘긴다.
 *    자체 생산(MAKE) = 완제품·반제품 중 사용할 BOM 이 있거나(없음/문제도 MAKE 로 보고 경고), 구매 반제품(구매입고 이력 + BOM 없음)은 PURCHASE.
 */
import { Prisma } from "@prisma/client"
import { prisma } from "@/lib/db/prisma"
import { evaluateLotIssueEligibility } from "@/lib/material-issue/lot-eligibility"
import { netIssuedScaledByItem, requiredScaledByItem } from "@/lib/material-issue/issue-quantity"
import { isOutsourcingPurchaseOrder } from "@/lib/outsourcing-issue.server"
import { formatScaledQty, toScaledQty } from "@/lib/quantity-scale"
import { kstDateString } from "@/lib/instruments/due-status"
import type { MrpBomEntry, MrpDemandInput, MrpInput, MrpItemInfo, MrpOpenMaterialNeed, MrpScheduledReceiptInput } from "@/lib/mrp/mrp-engine"

export type MrpParams = { to?: string | null; includeDraftReceipts?: boolean; netSemiFinished?: boolean }
export type MrpWhatIf = {
  /** 가상 수주(실제 수주를 건드리지 않는다) */
  extraDemands?: Array<{ itemId: string; qty: number; dueDate: string | null }>
  /** 품목별 가용재고를 이 값으로 가정 */
  stockOverrides?: Array<{ itemId: string; qty: number }>
}

const n6 = (v: unknown) => Number(formatScaledQty(toScaledQty(v)))
const day = (d: Date | null | undefined) => (d ? kstDateString(d) : null)

export type MrpBuild = {
  input: MrpInput
  /** 화면·이력용: 품목 ID → 정보 */
  itemInfo: Map<string, MrpItemInfo>
  asOf: string
}

export async function buildMrpInput(tenantId: string, params: MrpParams = {}, whatIf?: MrpWhatIf): Promise<MrpBuild> {
  const asOf = kstDateString()

  // 1) 수주 수요
  const orderItems = await prisma.salesOrderItem.findMany({
    where: { salesOrder: { tenantId, status: { in: ["CONFIRMED", "IN_PRODUCTION", "PARTIAL_SHIPPED"] } } },
    select: { id: true, itemId: true, qty: true, shippedQty: true, deliveryDate: true, salesOrder: { select: { orderNo: true, deliveryDate: true } } },
  })

  // 2) 진행 중 작업지시(작성중·발행·진행중)
  const workOrders = await prisma.workOrder.findMany({
    where: { tenantId, status: { in: ["DRAFT", "RELEASED", "IN_PROGRESS"] } },
    select: {
      id: true, orderNo: true, itemId: true, plannedQty: true, dueDate: true,
      productionPlanItem: { select: { salesOrderItemId: true, allocatedQty: true, plannedQty: true } },
      finishedGoodsReceipts: { select: { receiptQty: true } },
      bom: { select: { bomItems: { select: { componentItemId: true, qtyPer: true, scrapRate: true } } } },
    },
  })
  const orderItemDue = new Map(orderItems.map((o) => [o.id, day(o.deliveryDate) ?? day(o.salesOrder.deliveryDate)]))
  const covered = new Map<string, number>()
  for (const wo of workOrders) {
    const soi = wo.productionPlanItem?.salesOrderItemId
    if (!soi) continue
    const receipts = wo.finishedGoodsReceipts.reduce((s, r) => s + n6(r.receiptQty), 0)
    const remaining = Math.max(0, n6(wo.plannedQty) - receipts)
    const cap = wo.productionPlanItem?.allocatedQty != null ? n6(wo.productionPlanItem.allocatedQty) : remaining
    covered.set(soi, n6((covered.get(soi) ?? 0) + Math.min(remaining, cap)))
  }
  const demands: MrpDemandInput[] = orderItems.map((o) => ({
    demandId: o.id, orderNo: o.salesOrder.orderNo, itemId: o.itemId, dueDate: orderItemDue.get(o.id) ?? null,
    remainingQty: Math.max(0, n6(Number(formatScaledQty(toScaledQty(o.qty) - toScaledQty(o.shippedQty))))), coveredQty: covered.get(o.id) ?? 0,
  }))
  if (whatIf?.extraDemands) {
    whatIf.extraDemands.forEach((d, i) => demands.push({ demandId: `whatif-${i}`, orderNo: `가상수주-${i + 1}`, itemId: d.itemId, dueDate: d.dueDate, remainingQty: d.qty, coveredQty: 0 }))
  }

  // 3) 진행 중 작업지시의 미투입 자재
  const issuedLedger = workOrders.length === 0 ? [] : await prisma.inventoryTransaction.findMany({
    where: { tenantId, refType: "WORK_ORDER", refId: { in: workOrders.map((w) => w.id) }, txType: { in: ["ISSUE", "RETURN"] } },
    select: { refId: true, itemId: true, txType: true, qty: true },
  })
  const openNeeds: MrpOpenMaterialNeed[] = []
  for (const wo of workOrders) {
    const required = requiredScaledByItem(wo.bom.bomItems, wo.plannedQty)
    const issued = netIssuedScaledByItem(issuedLedger.filter((l) => l.refId === wo.id))
    const soiDue = wo.productionPlanItem?.salesOrderItemId ? orderItemDue.get(wo.productionPlanItem.salesOrderItemId) ?? null : null
    for (const [itemId, req] of Array.from(required.entries())) {
      const left = req - (issued.get(itemId) ?? BigInt(0))
      if (left > BigInt(0)) openNeeds.push({ needId: `${wo.id}:${itemId}`, workOrderNo: wo.orderNo, itemId, dueDate: day(wo.dueDate) ?? soiDue, qty: Number(formatScaledQty(left)) })
    }
  }

  // 4) BOM 일괄 로딩(자체 생산 품목을 따라 최대 깊이까지)
  const itemIds = new Set<string>([...demands.map((d) => d.itemId), ...openNeeds.map((n) => n.itemId)])
  const bomsByItem = new Map<string, Array<{ status: string; isDefault: boolean; lines: Array<{ componentItemId: string; qtyPer: unknown; scrapRate: unknown }> }>>()
  let frontier = Array.from(itemIds)
  const itemRows = new Map<string, { id: string; code: string; name: string; uom: string; itemType: string; safetyStock: Prisma.Decimal }>()
  for (let depth = 0; depth < 12 && frontier.length > 0; depth++) {
    const items = await prisma.item.findMany({ where: { tenantId, id: { in: frontier } }, select: { id: true, code: true, name: true, uom: true, itemType: true, safetyStock: true } })
    items.forEach((i) => itemRows.set(i.id, i))
    const makeCandidates = items.filter((i) => i.itemType === "FINISHED" || i.itemType === "SEMI_FINISHED").map((i) => i.id)
    const boms = makeCandidates.length === 0 ? [] : await prisma.bOM.findMany({ where: { tenantId, itemId: { in: makeCandidates } }, select: { itemId: true, status: true, isDefault: true, bomItems: { select: { componentItemId: true, qtyPer: true, scrapRate: true } } } })
    for (const b of boms) {
      const list = bomsByItem.get(b.itemId) ?? []
      list.push({ status: b.status, isDefault: b.isDefault, lines: b.bomItems })
      bomsByItem.set(b.itemId, list)
    }
    const next = new Set<string>()
    for (const b of boms) if (b.status === "ACTIVE") for (const l of b.bomItems) if (!itemRows.has(l.componentItemId)) next.add(l.componentItemId)
    frontier = Array.from(next)
  }
  // 구매 반제품: 구매입고(PO RECEIPT) 이력이 있는 반제품
  const semiIds = Array.from(itemRows.values()).filter((i) => i.itemType === "SEMI_FINISHED").map((i) => i.id)
  const purchasedSemi = new Set(semiIds.length === 0 ? [] : (await prisma.inventoryTransaction.findMany({ where: { tenantId, itemId: { in: semiIds }, txType: "RECEIPT", refType: "PURCHASE_ORDER" }, select: { itemId: true }, distinct: ["itemId"] })).map((r) => r.itemId))

  const items = new Map<string, MrpItemInfo>()
  const boms = new Map<string, MrpBomEntry>()
  for (const it of Array.from(itemRows.values())) {
    const candidates = bomsByItem.get(it.id) ?? []
    const activeBoms = candidates.filter((b) => b.status === "ACTIVE")
    const isProductType = it.itemType === "FINISHED" || it.itemType === "SEMI_FINISHED"
    const procurement: MrpItemInfo["procurement"] = !isProductType ? "PURCHASE" : it.itemType === "SEMI_FINISHED" && purchasedSemi.has(it.id) && activeBoms.length === 0 ? "PURCHASE" : "MAKE"
    items.set(it.id, { code: it.code, name: it.name, uom: it.uom, procurement, safetyStock: n6(it.safetyStock) })
    if (procurement === "MAKE") {
      const defaults = activeBoms.filter((b) => b.isDefault)
      const chosen = defaults.length === 1 ? defaults[0] : defaults.length === 0 && activeBoms.length === 1 ? activeBoms[0] : null
      if (activeBoms.length === 0) boms.set(it.id, { status: candidates.length > 0 ? "INACTIVE" : "MISSING", lines: [] })
      else if (!chosen) boms.set(it.id, { status: "MULTIPLE_DEFAULT", lines: [] })
      else {
        const lines = chosen.lines.map((l) => ({ componentItemId: l.componentItemId, qtyPer: Number(l.qtyPer), scrapRate: Number(l.scrapRate) }))
        const bad = lines.length === 0 || lines.some((l) => !Number.isFinite(l.qtyPer) || l.qtyPer <= 0 || !Number.isFinite(l.scrapRate) || l.scrapRate < 0 || l.scrapRate >= 1)
        boms.set(it.id, bad ? { status: "INVALID", lines: [] } : { status: "OK", lines })
      }
    }
  }

  // 5) 가용재고(보류·격리·유효기간 제외)
  const balances = await prisma.inventoryBalance.findMany({
    where: { tenantId, itemId: { in: Array.from(itemRows.keys()) }, qtyAvailable: { gt: 0 } },
    select: { itemId: true, qtyAvailable: true, lot: { select: { status: true, expiryDate: true } } },
  })
  const stock = new Map<string, number>()
  for (const b of balances) {
    if (b.lot && !evaluateLotIssueEligibility(b.lot).eligible) continue
    stock.set(b.itemId, n6((stock.get(b.itemId) ?? 0) + n6(b.qtyAvailable)))
  }
  for (const o of whatIf?.stockOverrides ?? []) stock.set(o.itemId, Math.max(0, o.qty))

  // 6) 예정입고
  const pos = await prisma.purchaseOrder.findMany({
    where: { tenantId, status: { in: ["ORDERED", "PARTIAL_RECEIVED", "DRAFT"] } },
    select: { id: true, orderNo: true, note: true, status: true, expectedDate: true, items: { select: { id: true, itemId: true, qty: true, receivedQty: true, closedQty: true } } },
  })
  const scheduled: MrpScheduledReceiptInput[] = []
  for (const po of pos) {
    if (isOutsourcingPurchaseOrder(po)) continue
    for (const it of po.items) {
      const left = toScaledQty(it.qty) - toScaledQty(it.receivedQty) - toScaledQty(it.closedQty)
      if (left <= BigInt(0)) continue
      scheduled.push({ receiptId: it.id, orderNo: po.orderNo, itemId: it.itemId, expectedDate: day(po.expectedDate), qty: Number(formatScaledQty(left)), confirmed: po.status !== "DRAFT" })
      if (!itemRows.has(it.itemId)) continue
    }
  }

  return {
    input: { items, boms, demands, openMaterialNeeds: openNeeds, stock, scheduledReceipts: scheduled, includeDraftReceipts: params.includeDraftReceipts ?? false, to: params.to ?? null, netSemiFinished: params.netSemiFinished ?? true },
    itemInfo: items,
    asOf,
  }
}
