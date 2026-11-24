/**
 * 보충생산 부족수량 계산 (R-1). 호출하는 쪽이 수주 행·수주품목·원본 계획 품목을 잠근 트랜잭션 안에서 부른다.
 *
 *  부족수량(shortfall) = clamp(폐기 확정 - 여유수량, 0, 충당수량)   — production-quantity-model.unrecoveredShortfall
 *  이미 요청한 보충 = 이 원본을 가리키는 취소되지 않은 보충생산 계획 품목의 충당수량 합계(중복 반영 방지)
 *  보충 가능수량(outstanding) = 부족수량 - 이미 요청한 보충
 *  재작업·보류·외주 진행 중인 수량과 아직 판정되지 않은 불량은 폐기 확정이 아니므로 부족수량에 들어가지 않는다.
 */
import type { Prisma } from "@prisma/client"
import { ZERO_QTY, formatScaledQty, toScaledQty } from "@/lib/quantity-scale"
import { unrecoveredShortfall } from "@/lib/production-quantity-model"
import { loadPlanItemWipQuantities } from "@/lib/production-wip-quantity.server"

export type ReplenishmentStatus = {
  planItemId: string
  allocatedQty: bigint
  extraQty: bigint
  scrappedQty: bigint
  shortfallQty: bigint
  requestedQty: bigint
  outstandingQty: bigint
}

export async function loadReplenishmentStatus(
  tx: Pick<Prisma.TransactionClient, "productionPlanItem" | "workOrder">,
  tenantId: string,
  planItemIds: string[],
  options: { excludePlanItemId?: string } = {},
): Promise<Map<string, ReplenishmentStatus>> {
  const result = new Map<string, ReplenishmentStatus>()
  if (planItemIds.length === 0) return result
  const originals = await tx.productionPlanItem.findMany({
    where: { id: { in: planItemIds }, plan: { tenantId, status: { not: "CANCELLED" } } },
    select: { id: true, salesOrderItemId: true, productionKind: true, plannedQty: true, allocatedQty: true },
  })
  const wip = await loadPlanItemWipQuantities(tx, tenantId, originals.map((o) => o.id))
  const replenishments = await tx.productionPlanItem.findMany({
    where: {
      replenishOfPlanItemId: { in: originals.map((o) => o.id) },
      plan: { tenantId, status: { not: "CANCELLED" } },
      ...(options.excludePlanItemId ? { id: { not: options.excludePlanItemId } } : {}),
    },
    select: { replenishOfPlanItemId: true, allocatedQty: true },
  })
  const requested = new Map<string, bigint>()
  for (const r of replenishments) {
    if (!r.replenishOfPlanItemId) continue
    requested.set(r.replenishOfPlanItemId, (requested.get(r.replenishOfPlanItemId) ?? ZERO_QTY) + toScaledQty(r.allocatedQty ?? 0, "보충 충당수량"))
  }
  for (const o of originals) {
    if (!o.salesOrderItemId || o.productionKind === null || o.productionKind === "STOCK") continue // 미분류·재고생산은 보충 대상이 아니다
    const scrapped = toScaledQty(wip.get(o.id)?.scrappedQty ?? 0, "폐기수량")
    const allocated = toScaledQty(o.allocatedQty ?? 0, "충당수량")
    const planned = toScaledQty(o.plannedQty, "계획수량")
    const shortfall = unrecoveredShortfall({
      kind: o.productionKind,
      salesOrderItemId: o.salesOrderItemId,
      plannedQty: o.plannedQty,
      allocatedQty: o.allocatedQty,
      cancelled: false,
      scrappedQty: formatScaledQty(scrapped),
    })
    const req = requested.get(o.id) ?? ZERO_QTY
    const outstanding = shortfall > req ? shortfall - req : ZERO_QTY
    result.set(o.id, {
      planItemId: o.id,
      allocatedQty: allocated,
      extraQty: planned > allocated ? planned - allocated : ZERO_QTY,
      scrappedQty: scrapped,
      shortfallQty: shortfall,
      requestedQty: req,
      outstandingQty: outstanding,
    })
  }
  return result
}
