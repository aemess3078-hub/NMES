"use server"

import { createHash } from "node:crypto"
import { prisma } from "@/lib/db/prisma"
import { requireRole } from "@/lib/auth"
import { revalidatePath } from "next/cache"
import { requireResourcePermission } from "@/lib/auth/role-permissions"
import { recordAuditLog } from "@/lib/audit-log"
import { withUniqueBusinessNumberRetry, kstDateParts } from "@/lib/business-numbering"
import { actionError, actionOk, type ActionResult } from "@/lib/errors/action-result"
import { UserError } from "@/lib/errors/user-error"
import { REQUEST_ID_PATTERN } from "@/lib/services/receiving-request.service"
import { lockProductionPlanItemsForUpdate, lockSalesOrderItemsForUpdate, withQuantityTransactionRetry } from "@/lib/quantity-concurrency"
import { assertWithinOrderCapacity, normalizeExtraReason } from "@/lib/production-quantity-model"
import { sumActiveAllocationByOrderItem } from "@/lib/production-allocation.server"
import { loadReplenishmentStatus } from "@/lib/production-replenishment.server"
import { ZERO_QTY, formatScaledQty, toScaledQty } from "@/lib/quantity-scale"

/**
 * 보충생산 (R-1)
 *
 * 불량·폐기로 최종 양품이 모자라 수주 충당을 채울 수 없게 된 수량만큼 같은 수주에 보충생산을 의뢰한다.
 *  - 최초 생산계획·충당수량은 수정하지 않는다. 새 계획 품목(수주생산, 확정)이 원본 계획 품목과 사유를 가진다.
 *  - 보충 가능수량 = 폐기 확정 부족수량(여유수량이 먼저 흡수) - 이미 요청한 보충. 재작업·보류·외주 진행 수량은 제외.
 *  - 수주·수주품목·원본 계획 품목 순으로 잠그므로 동시 요청이 같은 부족수량을 중복 할당하지 못한다.
 *  - 수주수량은 늘리지 않는다. 수주 충당은 유효 충당(최초 충당 - 부족분) + 보충 충당 ≤ 수주수량.
 */

export type ReplenishmentCandidate = {
  planItemId: string
  planNo: string
  isReplenishment: boolean
  salesOrderItemId: string
  itemId: string
  itemCode: string
  itemName: string
  uom: string
  allocatedQty: number
  extraQty: number
  scrappedQty: number
  shortfallQty: number
  requestedQty: number
  outstandingQty: number
}

const OPEN_ORDER_STATUSES = ["CONFIRMED", "IN_PRODUCTION", "PARTIAL_SHIPPED"]

export async function getReplenishmentCandidates(salesOrderId: string): Promise<ActionResult<ReplenishmentCandidate[]>> {
  try {
    const user = await requireResourcePermission("SALES_ORDER", "READ")
    const planItems = await prisma.productionPlanItem.findMany({
      where: {
        salesOrderItem: { salesOrderId, salesOrder: { tenantId: user.tenantId } },
        plan: { tenantId: user.tenantId, status: { not: "CANCELLED" } },
        productionKind: { in: ["ORDER", "ORDER_EXTRA"] },
      },
      select: {
        id: true,
        salesOrderItemId: true,
        replenishOfPlanItemId: true,
        plan: { select: { planNo: true } },
        item: { select: { id: true, code: true, name: true, uom: true } },
      },
      orderBy: { id: "asc" },
    })
    const status = await loadReplenishmentStatus(prisma, user.tenantId, planItems.map((p) => p.id))
    const rows: ReplenishmentCandidate[] = []
    for (const p of planItems) {
      const st = status.get(p.id)
      if (!st || !p.salesOrderItemId) continue
      if (st.shortfallQty === ZERO_QTY && st.requestedQty === ZERO_QTY) continue
      rows.push({
        planItemId: p.id,
        planNo: p.plan.planNo,
        isReplenishment: p.replenishOfPlanItemId !== null,
        salesOrderItemId: p.salesOrderItemId,
        itemId: p.item.id,
        itemCode: p.item.code,
        itemName: p.item.name,
        uom: p.item.uom,
        allocatedQty: Number(formatScaledQty(st.allocatedQty)),
        extraQty: Number(formatScaledQty(st.extraQty)),
        scrappedQty: Number(formatScaledQty(st.scrappedQty)),
        shortfallQty: Number(formatScaledQty(st.shortfallQty)),
        requestedQty: Number(formatScaledQty(st.requestedQty)),
        outstandingQty: Number(formatScaledQty(st.outstandingQty)),
      })
    }
    return actionOk(rows)
  } catch (error) {
    return actionError(error, "보충생산 대상을 불러오지 못했습니다. 잠시 후 다시 시도해 주세요.", "getReplenishmentCandidates")
  }
}

export type ReplenishmentRequestItem = {
  /** 원본(부족이 발생한) 생산계획 품목 ID */
  planItemId: string
  qty: number
  reason: string
}

async function generateReplenishmentPlanNo(tenantId: string): Promise<string> {
  const { yyyymmdd } = kstDateParts()
  const prefix = `PP-REP-${yyyymmdd}`
  const last = await prisma.productionPlan.findFirst({ where: { tenantId, planNo: { startsWith: prefix } }, orderBy: { planNo: "desc" }, select: { planNo: true } })
  const seq = last ? (parseInt(last.planNo.split("-")[3] ?? "0", 10) || 0) + 1 : 1
  return `${prefix}-${String(seq).padStart(3, "0")}`
}

export async function requestReplenishmentProduction(
  salesOrderId: string,
  items: ReplenishmentRequestItem[],
  siteId: string,
  options: { requestId?: string } = {},
): Promise<ActionResult<{ planNo: string; replayed: boolean }>> {
  try {
    await requireResourcePermission("SALES_ORDER", "UPDATE")
    await requireResourcePermission("PRODUCTION_PLAN", "CREATE")
    const actor = await requireRole("OPERATOR")
    const tenantId = actor.tenantId
    if (!Array.isArray(items) || items.length === 0) throw new UserError("보충생산 품목이 없습니다.", "REPLENISH_EMPTY")
    if (new Set(items.map((i) => i.planItemId)).size !== items.length) throw new UserError("같은 원본 계획 품목을 한 번에 중복으로 요청할 수 없습니다.", "REPLENISH_DUPLICATE")
    const requestId = options.requestId?.trim() || null
    if (requestId && !REQUEST_ID_PATTERN.test(requestId)) throw new UserError("요청 식별자가 올바르지 않습니다.", "REQUEST_ID_INVALID")
    const requestHash = createHash("sha256")
      .update(JSON.stringify([salesOrderId, items.map((i) => [i.planItemId, String(i.qty), (i.reason ?? "").trim()]).sort()]))
      .digest("hex")
      .slice(0, 16)
    const requestTag = requestId ? `[REQ:${requestId}:${requestHash}]` : null

    const outcome = await withUniqueBusinessNumberRetry(async () => {
      const candidatePlanNo = await generateReplenishmentPlanNo(tenantId)
      return withQuantityTransactionRetry(() => prisma.$transaction(async (tx) => {
        await tx.$queryRaw`SELECT "id" FROM "SalesOrder" WHERE "id" = ${salesOrderId} AND "tenantId" = ${tenantId} FOR UPDATE`
        const order = await tx.salesOrder.findFirst({
          where: { id: salesOrderId, tenantId },
          select: { id: true, orderNo: true, status: true, items: { select: { id: true, itemId: true, qty: true, item: { select: { code: true } } } } },
        })
        if (!order) throw new UserError("수주를 찾을 수 없습니다.", "NOT_FOUND")

        if (requestId) {
          const prior = await tx.productionPlan.findFirst({ where: { tenantId, note: { contains: `[REQ:${requestId}:` } }, select: { planNo: true, note: true } })
          if (prior) {
            if (prior.note?.includes(requestTag as string)) return { planNo: prior.planNo, replayed: true }
            throw new UserError("같은 요청 식별자로 다른 내용의 보충생산이 이미 처리되었습니다.", "REQUEST_ID_CONFLICT")
          }
        }
        if (!OPEN_ORDER_STATUSES.includes(order.status)) throw new UserError("확정된 진행 중 수주만 보충생산을 의뢰할 수 있습니다.", "SO_NOT_OPEN")
        const site = await tx.site.findFirst({ where: { id: siteId, tenantId }, select: { id: true } })
        if (!site) throw new UserError("사업장을 찾을 수 없습니다.", "SITE_NOT_FOUND")

        await lockSalesOrderItemsForUpdate(tx, tenantId, order.items.map((i) => i.id))
        await lockProductionPlanItemsForUpdate(tx, tenantId, items.map((i) => i.planItemId))

        const originals = await tx.productionPlanItem.findMany({
          where: { id: { in: items.map((i) => i.planItemId) }, plan: { tenantId, status: { not: "CANCELLED" } } },
          select: { id: true, itemId: true, bomId: true, routingId: true, salesOrderItemId: true, productionKind: true },
        })
        const originalById = new Map(originals.map((o) => [o.id, o]))
        const orderItemById = new Map(order.items.map((i) => [i.id, i]))
        const status = await loadReplenishmentStatus(tx, tenantId, originals.map((o) => o.id))

        // 같은 수주품목의 보충 요청 합계도 수주 잔여 가능량 안에 있어야 한다
        const effectiveByOrderItem = await sumActiveAllocationByOrderItem(tx, tenantId, order.items.map((i) => i.id))
        const requestedByOrderItem = new Map<string, bigint>()

        const planItems = items.map((input) => {
          const original = originalById.get(input.planItemId)
          if (!original || !original.salesOrderItemId || !orderItemById.has(original.salesOrderItemId)) {
            throw new UserError("이 수주의 생산계획 품목이 아니거나 취소된 계획입니다.", "REPLENISH_ORIGINAL_INVALID")
          }
          if (original.productionKind !== "ORDER" && original.productionKind !== "ORDER_EXTRA") {
            throw new UserError("수주생산·수주+여유생산 계획 품목만 보충생산할 수 있습니다.", "REPLENISH_KIND_INVALID")
          }
          const orderItem = orderItemById.get(original.salesOrderItemId)!
          const qty = toScaledQty(input.qty, "보충생산 수량")
          if (qty <= ZERO_QTY) throw new UserError("보충생산 수량은 0보다 커야 합니다.", "QUANTITY_RANGE")
          const reason = normalizeExtraReason(input.reason)
          if (!reason) throw new UserError("보충생산 사유를 입력해야 합니다.", "REPLENISH_REASON_REQUIRED")
          const st = status.get(original.id)
          const outstanding = st?.outstandingQty ?? ZERO_QTY
          if (qty > outstanding) {
            throw new UserError(
              `[${orderItem.item.code}] 보충생산 수량이 폐기 확정으로 부족해진 보충 가능 수량을 초과합니다. 보충 가능: ${formatScaledQty(outstanding)} (재작업·보류·외주 진행 중인 수량은 제외)`,
              "REPLENISH_OVER_SHORTFALL",
            )
          }
          const already = requestedByOrderItem.get(orderItem.id) ?? ZERO_QTY
          assertWithinOrderCapacity({
            orderedQty: orderItem.qty,
            otherAllocatedQty: (effectiveByOrderItem.get(orderItem.id) ?? ZERO_QTY) + already,
            requestedAllocatedQty: qty,
            itemLabel: orderItem.item.code,
          })
          requestedByOrderItem.set(orderItem.id, already + qty)
          return { original, qty, reason }
        })

        const plan = await tx.productionPlan.create({
          data: {
            tenantId,
            siteId,
            planNo: candidatePlanNo,
            planType: "DAILY",
            startDate: new Date(),
            endDate: new Date(),
            status: "CONFIRMED",
            note: `보충생산 (수주번호: ${order.orderNo})${requestTag ? ` ${requestTag}` : ""}`,
            items: {
              create: planItems.map(({ original, qty, reason }) => ({
                itemId: original.itemId,
                bomId: original.bomId,
                routingId: original.routingId,
                salesOrderItemId: original.salesOrderItemId,
                plannedQty: formatScaledQty(qty),
                productionKind: "ORDER" as const,
                allocatedQty: formatScaledQty(qty),
                replenishOfPlanItemId: original.id,
                replenishReason: reason,
              })),
            },
          },
        })
        await recordAuditLog(tx, {
          tenantId,
          actor,
          entityType: "ProductionPlan",
          entityId: plan.id,
          action: "CREATE",
          afterData: {
            planNo: candidatePlanNo,
            status: "CONFIRMED",
            replenishment: true,
            sourceSalesOrderId: salesOrderId,
            sourceSalesOrderNo: order.orderNo,
            items: planItems.map(({ original, qty, reason }) => ({ replenishOfPlanItemId: original.id, itemId: original.itemId, qty: formatScaledQty(qty), reason })),
          },
          menuName: "수주관리",
        })
        return { planNo: candidatePlanNo, replayed: false }
      }))
    }, { fields: ["tenantId", "planNo"], message: "보충생산 계획번호 생성 중 중복이 반복되었습니다. 다시 시도해 주세요." })

    revalidatePath("/app/mes/sales-orders")
    revalidatePath("/app/mes/production-plan")
    return actionOk(outcome)
  } catch (error) {
    return actionError(error, "보충생산을 처리하지 못했습니다. 잠시 후 다시 시도해 주세요.", "requestReplenishmentProduction")
  }
}
