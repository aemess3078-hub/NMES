/**
 * 외주출고 핵심 로직 (서버 전용, 'use server' 아님).
 * 화면의 개별 외주출고(issueWipUnitToOutsourcing)와 엑셀 일괄 등록이 **같은 검증·같은 트랜잭션 코드**를 쓰도록 분리했다.
 * 엑셀로 등록해도 상태 전이·발주수량 초과·재공 상태·공정 완료·POP 실적 검증을 우회하지 않는다.
 */
import { prisma } from "@/lib/db/prisma"
import type { Prisma } from "@prisma/client"
import { recordAuditLog } from "@/lib/audit-log"
import { lockPurchaseOrderItemsForUpdate, lockWorkOrderOperationForUpdate } from "@/lib/quantity-concurrency"
import { syncOutsourcingOrderStatus } from "@/lib/actions/outsourcing-flow.helpers"
import { getGoodQtySoFarForRoot } from "@/lib/actions/rework-return.helpers"
import type { CurrentUser } from "@/lib/auth"

export function isOutsourcingPurchaseOrder(order: { orderNo: string; note: string | null }) {
  return order.orderNo.startsWith("OS-") || (order.note ?? "").includes("[OUTSOURCING]")
}

/** 트랜잭션 전 검증: 재공·외주발주 소유, 상태, 외주처, 사업장. 통과하면 트랜잭션에서 쓸 객체를 돌려준다. */
export async function prepareWipIssue(tenantId: string, wipUnitId: string, outsourcingOrderId: string) {
  const wipUnit = await prisma.wipUnit.findUniqueOrThrow({
    where: { id: wipUnitId },
    include: {
      workOrderOperation: {
        include: {
          workOrder: { select: { id: true, tenantId: true, siteId: true, orderNo: true } },
          routingOperation: { select: { id: true, seq: true, name: true } },
        },
      },
    },
  })
  if (wipUnit.tenantId !== tenantId) throw new Error("작업 WIP을 찾을 수 없습니다.")
  if (wipUnit.status === "OUTSOURCED") throw new Error("이미 외주 처리된 작업입니다.")

  const purchaseOrder = await prisma.purchaseOrder.findUniqueOrThrow({ where: { id: outsourcingOrderId }, include: { supplier: true } })
  if (purchaseOrder.tenantId !== tenantId || !isOutsourcingPurchaseOrder(purchaseOrder)) throw new Error("외주발주를 찾을 수 없습니다.")
  if (purchaseOrder.supplier.tenantId !== tenantId || !["SUPPLIER", "BOTH"].includes(purchaseOrder.supplier.partnerType)) throw new Error("선택한 외주처를 찾을 수 없습니다.")
  if (purchaseOrder.siteId !== wipUnit.workOrderOperation.workOrder.siteId) throw new Error("외주발주 사업장과 작업지시 사업장이 일치하지 않습니다.")
  if (["RECEIVED", "CLOSED", "CANCELLED"].includes(purchaseOrder.status)) throw new Error("입고완료·종료·취소된 외주발주에는 외주출고할 수 없습니다. 새 외주발주를 등록해 주세요.")
  return { wipUnit, purchaseOrder }
}

export type PreparedWipIssue = Awaited<ReturnType<typeof prepareWipIssue>>

/** 트랜잭션 안의 외주출고. extraAudit 에 importRecordId 등을 넣으면 감사로그 afterData 에 함께 남는다. */
export async function applyWipIssueInTx(
  tx: Prisma.TransactionClient,
  ctx: { tenantId: string; actor: CurrentUser; prepared: PreparedWipIssue; extraAudit?: Record<string, unknown> },
) {
  const { tenantId, actor } = ctx
  const { wipUnit, purchaseOrder } = ctx.prepared
  await lockWorkOrderOperationForUpdate(tx, wipUnit.workOrderOperationId)

  // 외주공정 = 이 재공이 현재 위치한 작업지시 공정. 이미 POP 실적이 등록된 공정은 외주로 중복 수행할 수 없다(재작업 child 는 해당 없음).
  const isReworkChildUnit = wipUnit.parentWipUnitId != null && wipUnit.sourceProductionResultId != null
  const operationRow = await tx.workOrderOperation.findUniqueOrThrow({
    where: { id: wipUnit.workOrderOperationId },
    select: { id: true, status: true, startedAt: true, workOrderId: true },
  })
  if (!isReworkChildUnit) {
    if (operationRow.status === "COMPLETED") throw new Error("이미 완료된 공정입니다. 외주출고할 수 없습니다.")
    const rootForGuard = await tx.wipUnit.findUniqueOrThrow({ where: { id: wipUnit.id }, select: { id: true, createdAt: true } })
    if ((await getGoodQtySoFarForRoot(tx, operationRow.id, rootForGuard)) > 0.000001) {
      throw new Error("이미 POP 생산실적이 등록된 공정입니다. 남은 수량을 POP에서 완료한 뒤 외주출고해 주세요.")
    }
  }

  let orderItem = await tx.purchaseOrderItem.findFirst({
    where: { purchaseOrderId: purchaseOrder.id, itemId: wipUnit.itemId },
    include: { workOrderOperation: true },
  })
  if (orderItem && orderItem.workOrderOperationId !== wipUnit.workOrderOperationId) {
    throw new Error("같은 외주발주에 동일 품목의 다른 공정을 함께 연결할 수 없습니다. 공정별 외주발주를 분리해주세요.")
  }
  if (!orderItem) {
    orderItem = await tx.purchaseOrderItem.create({
      data: {
        purchaseOrderId: purchaseOrder.id,
        itemId: wipUnit.itemId,
        workOrderOperationId: wipUnit.workOrderOperationId,
        qty: wipUnit.qty,
        unitPrice: 0,
        stockAtOrder: 0,
        note: `외주공정: ${wipUnit.workOrderOperation.workOrder.orderNo} / ${wipUnit.workOrderOperation.routingOperation.seq}. ${wipUnit.workOrderOperation.routingOperation.name}`,
      },
      include: { workOrderOperation: true },
    })
  }
  await lockPurchaseOrderItemsForUpdate(tx, tenantId, [orderItem.id])

  const currentIssuedQty = await tx.wipMovement.aggregate({
    where: { tenantId, movementType: "OUTSOURCED", sourceType: "PurchaseOrderItem", sourceId: orderItem.id },
    _sum: { qty: true },
  })
  const nextIssuedQty = Number(currentIssuedQty._sum.qty ?? 0) + Number(wipUnit.qty)
  if (nextIssuedQty - Number(orderItem.qty) > 0.000001) {
    throw new Error(`외주출고수량은 외주발주수량을 초과할 수 없습니다. 잔여수량: ${Math.max(0, Number(orderItem.qty) - Number(currentIssuedQty._sum.qty ?? 0)).toLocaleString("ko-KR")}`)
  }

  const updated = await tx.wipUnit.updateMany({
    where: { id: wipUnit.id, tenantId, status: { in: ["IN_PROCESS", "WAITING", "REWORK"] } },
    data: { status: "OUTSOURCED", outsourcingPartnerId: purchaseOrder.supplierId },
  })
  if (updated.count !== 1) throw new Error("이미 외주 처리되었거나 외주출고 가능한 상태가 아닙니다.")

  // 외주공정 진행 표시: 공정 진행중(시작 시각), 작업지시 진행중. (POP 작업시작·실적은 재공 상태(OUTSOURCED)로 차단된다.)
  if (!isReworkChildUnit) {
    if (operationRow.status === "PENDING") {
      await tx.workOrderOperation.update({ where: { id: operationRow.id }, data: { status: "IN_PROGRESS", ...(operationRow.startedAt ? {} : { startedAt: new Date() }) } })
    }
    await tx.workOrder.updateMany({ where: { id: operationRow.workOrderId, status: "RELEASED" }, data: { status: "IN_PROGRESS" } })
  }
  await syncOutsourcingOrderStatus(tx, purchaseOrder.id)

  await tx.wipMovement.create({
    data: {
      tenantId,
      siteId: wipUnit.siteId,
      wipUnitId: wipUnit.id,
      movementType: "OUTSOURCED",
      fromOperationId: wipUnit.workOrderOperationId,
      toOperationId: wipUnit.workOrderOperationId,
      toPartnerId: purchaseOrder.supplierId,
      sourceType: "PurchaseOrderItem",
      sourceId: orderItem.id,
      qty: wipUnit.qty,
      note: `외주출고: ${purchaseOrder.orderNo} / ${purchaseOrder.supplier.name} - ${wipUnit.workOrderOperation.routingOperation.seq}. ${wipUnit.workOrderOperation.routingOperation.name} - 제조번호: ${wipUnit.manufacturingNo || "-"}`,
    },
  })
  await recordAuditLog(tx, {
    tenantId,
    actor,
    entityType: "WipMovement",
    entityId: wipUnit.id,
    action: "UPDATE",
    afterData: {
      movementType: "OUTSOURCED",
      wipUnitId: wipUnit.id,
      purchaseOrderId: purchaseOrder.id,
      purchaseOrderItemId: orderItem.id,
      supplierId: purchaseOrder.supplierId,
      qty: wipUnit.qty,
      ...(ctx.extraAudit ?? {}),
    },
    menuName: "외주관리",
  })
  return { purchaseOrderItemId: orderItem.id }
}
