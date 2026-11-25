"use server"

/**
 * D-08 구매발주 미납 잔량 종결.
 *
 *  - 예: 발주 100 / 입고 90 / 미입고 10 → 종결하면 종결수량 10 이 기록되고 상태가 CLOSED 가 된다. 유효 예정입고 = 발주 - 입고 - 종결 = 0.
 *  - 발주수량·입고수량·단가·입고 이력은 바꾸지 않는다. 종결 사유·처리자·시각·수량은 발주 헤더/품목과 감사로그에 남는다.
 *  - CLOSED(미납 종결)는 RECEIVED(입고완료)·CANCELLED(취소)와 다른 상태다. 입고완료·취소·작성중(DRAFT)·이미 종결된 발주는 종결할 수 없다.
 *  - 종결 후 신규 입고는 입고 액션(상태 검사 + 잠금 안 재검사)과 엑셀 입고가 모두 거부한다.
 *  - 입고와 종결이 동시에 오면 같은 발주 품목 행 잠금으로 직렬화한다(입고가 먼저면 그 입고분을 뺀 잔량만 종결, 종결이 먼저면 입고 거부).
 *  - 외주발주(OS- 번호 / [OUTSOURCING] 비고)는 재공 출고·입고·검사 흐름을 가지므로 이 기능의 대상이 아니다(고립·차단 방지).
 *  - 종결 취소·재개는 기존 정책에 없어 추가하지 않았다.
 */
import { prisma } from "@/lib/db/prisma"
import { requireRole } from "@/lib/auth"
import { requireResourcePermission } from "@/lib/auth/role-permissions"
import { actionError, actionOk, type ActionResult } from "@/lib/errors/action-result"
import { UserError } from "@/lib/errors/user-error"
import { recordAuditLog } from "@/lib/audit-log"
import { lockPurchaseOrderItemsForUpdate, withQuantityTransactionRetry } from "@/lib/quantity-concurrency"
import { isOutsourcingPurchaseOrder } from "@/lib/outsourcing-issue.server"
import { formatScaledQty, toScaledQty } from "@/lib/quantity-scale"
import { revalidatePath } from "next/cache"

export type ClosePurchaseOrderResult = { orderNo: string; closedItems: Array<{ itemId: string; closedQty: string }> }

export async function closePurchaseOrderRemainder(input: { purchaseOrderId: string; reason: string }): Promise<ActionResult<ClosePurchaseOrderResult>> {
  try {
    await requireResourcePermission("PURCHASE_ORDER", "UPDATE")
    const actor = await requireRole("MANAGER")
    const reason = (input.reason ?? "").trim()
    if (!reason) throw new UserError("종결 사유를 입력해 주세요.")
    if (reason.length > 500) throw new UserError("종결 사유는 500자 이하로 입력해 주세요.")

    const result = await withQuantityTransactionRetry(() => prisma.$transaction(async (tx) => {
      const head = await tx.purchaseOrder.findFirst({ where: { id: input.purchaseOrderId, tenantId: actor.tenantId }, select: { id: true, orderNo: true, note: true, status: true, items: { select: { id: true } } } })
      if (!head) throw new UserError("발주를 찾을 수 없습니다.")
      if (isOutsourcingPurchaseOrder(head)) throw new UserError("외주발주는 미납 잔량 종결 대상이 아닙니다. 외주입고·검사 화면에서 처리해 주세요.")
      // 입고와 같은 잠금(발주 품목 행)을 먼저 잡는다
      await lockPurchaseOrderItemsForUpdate(tx, actor.tenantId, head.items.map((i) => i.id))
      const po = await tx.purchaseOrder.findFirstOrThrow({ where: { id: head.id, tenantId: actor.tenantId }, include: { items: true } })
      if (po.status === "CLOSED") throw new UserError("이미 미납 잔량이 종결된 발주입니다.")
      if (po.status === "RECEIVED") throw new UserError("입고가 모두 완료된 발주는 종결할 수 없습니다.")
      if (po.status === "CANCELLED") throw new UserError("취소된 발주는 종결할 수 없습니다.")
      if (po.status === "DRAFT") throw new UserError("작성중 발주는 종결할 수 없습니다. 발주 확정 후 입고 진행 중일 때만 종결합니다.")

      const closed: Array<{ itemId: string; closedQty: string; id: string; qty: bigint }> = []
      for (const item of po.items) {
        const remaining = toScaledQty(item.qty) - toScaledQty(item.receivedQty) - toScaledQty(item.closedQty)
        if (remaining > BigInt(0)) closed.push({ id: item.id, itemId: item.itemId, closedQty: formatScaledQty(remaining), qty: remaining })
      }
      if (closed.length === 0) throw new UserError("종결할 미입고 잔량이 없습니다.")
      for (const c of closed) {
        await tx.purchaseOrderItem.update({ where: { id: c.id }, data: { closedQty: { increment: c.closedQty } } })
      }
      await tx.purchaseOrder.update({ where: { id: po.id }, data: { status: "CLOSED", closedAt: new Date(), closedByName: actor.name, closeReason: reason } })
      await recordAuditLog(tx, {
        tenantId: actor.tenantId, actor, entityType: "PurchaseOrder", entityId: po.id, action: "UPDATE", menuName: "발주관리",
        beforeData: { status: po.status },
        afterData: { status: "CLOSED", action: "REMAINDER_CLOSED", orderNo: po.orderNo, reason, items: closed.map((c) => ({ itemId: c.itemId, closedQty: c.closedQty })) },
      })
      return { orderNo: po.orderNo, closedItems: closed.map((c) => ({ itemId: c.itemId, closedQty: c.closedQty })) }
    }, { maxWait: 10000, timeout: 30000 }))

    revalidatePath("/app/mes/purchase-orders")
    return actionOk(result)
  } catch (e) {
    return actionError(e, "미납 잔량을 종결하지 못했습니다. 잠시 후 다시 시도해 주세요.", "closePurchaseOrderRemainder")
  }
}
