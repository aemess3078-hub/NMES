"use server"

import { requireSessionTenant } from "@/lib/auth/role-permissions"
import { markImportRecordDone } from "@/lib/excel/import-runner.server"
import { prisma } from "@/lib/db/prisma"
import { requireRole } from "@/lib/auth"
import { Prisma, SalesOrderStatus } from "@prisma/client"
import { revalidatePath } from "next/cache"
import { getErrorMessage } from "@/lib/utils"
import { getCurrentPermissionSnapshot, hasResourcePermission, requireLogin, requireResourcePermission, requireResourceReadAccess } from "@/lib/auth/role-permissions"
import { buildAuditChanges, recordAuditLog, summarizeAuditItems } from "@/lib/audit-log"
import { kstDateParts, withUniqueBusinessNumberRetry } from "@/lib/business-numbering"
import { getSalesOrderProgressForTenant } from "@/lib/sales-order-progress.server"
import { actionError, actionOk, type ActionResult } from "@/lib/errors/action-result"
import { UserError } from "@/lib/errors/user-error"
import { assertDeletable, assertManualStatusChange, canEditSalesOrderItems, isTerminalStatus, SALES_ORDER_STATUS_LABEL } from "@/lib/sales-order-status"
import { loadConfirmedOrderItemsEditable, loadSalesOrderFollowUps } from "@/lib/sales-order-followups.server"
import { createHash } from "node:crypto"
import { REQUEST_ID_PATTERN } from "@/lib/services/receiving-request.service"
import { lockSalesOrderItemsForUpdate, withQuantityTransactionRetry } from "@/lib/quantity-concurrency"
import { assertWithinOrderCapacity, classifyProduction } from "@/lib/production-quantity-model"
import { sumActiveAllocationByOrderItem, sumReplenishmentReservedByOrderItem } from "@/lib/production-allocation.server"
import { ZERO_QTY, formatScaledQty } from "@/lib/quantity-scale"

// ─── Query Functions ──────────────────────────────────────────────────────────

export async function getSalesOrders(tenantId: string) {
  await requireResourceReadAccess("SALES_ORDER")
  const rows = await prisma.salesOrder.findMany({
    where: { tenantId },
    include: {
      customer: true,
      items: { include: { item: true } },
      shipments: true,
    },
    orderBy: { createdAt: "desc" },
  })
  const editableConfirmed = await loadConfirmedOrderItemsEditable(prisma, tenantId, rows.filter((o) => o.status === "CONFIRMED").map((o) => o.id))
  return rows.map((o) => ({
    ...o,
    /** 품목 직접 수정 가능 여부(R-3): 작성중, 또는 후속 문서가 없는 확정 수주 */
    itemsEditable: o.status === "DRAFT" || editableConfirmed.has(o.id),
    totalAmount: o.totalAmount !== null ? Number(o.totalAmount) : null,
    items: o.items.map((i) => ({
      ...i,
      qty:         Number(i.qty),
      unitPrice:   i.unitPrice   !== null ? Number(i.unitPrice)   : null,
      producedQty: Number(i.producedQty),
      shippedQty:  Number(i.shippedQty),
    })),
  }))
}

export type SalesOrderStatusRow = Awaited<ReturnType<typeof getSalesOrderStatusRows>>[number]

export async function getSalesOrderStatusRows(tenantId: string) {
  await requireResourceReadAccess("SALES_ORDER")
  const rows = await prisma.salesOrder.findMany({
    where: { tenantId },
    select: {
      id: true,
      orderNo: true,
      orderDate: true,
      deliveryDate: true,
      status: true,
      customer: {
        select: {
          id: true,
          code: true,
          name: true,
        },
      },
      items: {
        select: {
          id: true,
          qty: true,
          shippedQty: true,
          item: {
            select: {
              id: true,
              code: true,
              name: true,
              uom: true,
            },
          },
        },
        orderBy: { item: { code: "asc" } },
      },
    },
    orderBy: [{ deliveryDate: "asc" }, { orderNo: "desc" }],
  })
  return rows.map((o) => ({
    ...o,
    items: o.items.map((i) => ({
      ...i,
      qty:       Number(i.qty),
      shippedQty: Number(i.shippedQty),
    })),
  }))
}

export async function getCustomers(tenantId: string) {
  await requireSessionTenant(tenantId)
  return prisma.businessPartner.findMany({
    where: { tenantId, partnerType: { in: ["CUSTOMER", "BOTH"] } },
    orderBy: { name: "asc" },
  })
}

export async function getItemsForSales(tenantId: string) {
  await requireSessionTenant(tenantId)
  return prisma.item.findMany({
    where: { tenantId, status: "ACTIVE", itemType: "FINISHED" },
    orderBy: { name: "asc" },
  })
}

// ─── Business Logic ───────────────────────────────────────────────────────────

export async function generateSalesOrderNo(tenantId: string): Promise<string> {
  await requireLogin()
  const { year } = kstDateParts()
  const prefix = `SO-${year}-`
  const last = await prisma.salesOrder.findFirst({
    where: { tenantId, orderNo: { startsWith: prefix } },
    orderBy: { orderNo: "desc" },
    select: { orderNo: true },
  })
  const seq = last ? (parseInt(last.orderNo.split("-")[2] ?? "0", 10) || 0) + 1 : 1
  return `${prefix}${String(seq).padStart(3, "0")}`
}

// ─── CRUD ─────────────────────────────────────────────────────────────────────

export type CreateSalesOrderItemInput = {
  itemId: string
  qty: number
  unitPrice?: number
  deliveryDate?: Date
  note?: string
}

export type CreateSalesOrderInput = {
  customerId: string
  orderDate: Date
  deliveryDate: Date
  status: SalesOrderStatus
  totalAmount?: number
  currency?: string
  note?: string
  items: CreateSalesOrderItemInput[]
}

export async function createSalesOrder(
  tenantId: string,
  siteId: string,
  data: CreateSalesOrderInput,
  /** 엑셀 일괄 등록 전용: 선점 기록 ID. 같은 트랜잭션에서 완료(DONE) 처리하고 감사로그에 연결 근거를 남긴다. */
  options?: { importRecordId?: string }
) {
  await requireResourcePermission("SALES_ORDER", "CREATE")
  const actor = await requireRole("OPERATOR")
  if (actor.tenantId !== tenantId) throw new Error("FORBIDDEN")
  // D-19: 신규 수주는 확정(CONFIRMED)으로 저장한다. 화면에서 보낸 상태값은 신뢰하지 않는다(기존 수주의 상태는 바꾸지 않는다).
  const initialStatus: SalesOrderStatus = "CONFIRMED"
  const order = await withUniqueBusinessNumberRetry(async () => {
    const orderNo = await generateSalesOrderNo(tenantId)
    return prisma.$transaction(async (tx) => {
      const created = await tx.salesOrder.create({
        data: {
          tenantId,
          siteId,
          customerId: data.customerId,
          orderNo,
          orderDate: data.orderDate,
          deliveryDate: data.deliveryDate,
          status: initialStatus,
          totalAmount: data.totalAmount,
          currency: data.currency ?? "KRW",
          note: data.note,
          items: {
            create: data.items.map((item) => ({
              itemId: item.itemId,
              qty: item.qty,
              unitPrice: item.unitPrice,
              deliveryDate: item.deliveryDate,
              note: item.note,
            })),
          },
        },
      })
      await recordAuditLog(tx, {
        tenantId,
        actor,
        entityType: "SalesOrder",
        entityId: created.id,
        action: "CREATE",
        afterData: {
          orderNo,
          siteId,
          customerId: data.customerId,
          status: initialStatus,
          itemCount: data.items.length,
          items: summarizeAuditItems(data.items, ["itemId", "qty", "unitPrice"]),
          ...(options?.importRecordId ? { importRecordId: options.importRecordId } : {}),
        },
        menuName: "수주관리",
      })
      if (options?.importRecordId) {
        await markImportRecordDone(tx, { importRecordId: options.importRecordId, tenantId, actorProfileId: actor.profileId, kind: "SALES_ORDER", entityId: created.id, entityNo: orderNo })
      }
      return created
    })
  }, { fields: ["tenantId", "orderNo"], message: "수주번호 생성 중 중복이 반복되었습니다. 다시 시도해 주세요." })
  revalidatePath("/app/mes/sales-orders")
  return order
}

export type UpdateSalesOrderInput = {
  customerId?: string
  orderDate?: Date
  deliveryDate?: Date
  status?: SalesOrderStatus
  totalAmount?: number
  currency?: string
  note?: string
  items?: CreateSalesOrderItemInput[]
}

async function assertValidSalesOrderItems(
  tx: Prisma.TransactionClient,
  tenantId: string,
  items: CreateSalesOrderItemInput[],
) {
  if (items.length === 0) throw new UserError("수주 품목을 1개 이상 입력해 주세요.", "SO_ITEMS_EMPTY")
  for (const item of items) {
    if (!Number.isFinite(item.qty) || item.qty <= 0) throw new UserError("수주 수량은 0보다 커야 합니다.", "SO_ITEM_QTY")
    if (item.unitPrice !== undefined && (!Number.isFinite(item.unitPrice) || item.unitPrice < 0)) {
      throw new UserError("단가는 0 이상이어야 합니다.", "SO_ITEM_PRICE")
    }
  }
  const ids = Array.from(new Set(items.map((i) => i.itemId)))
  const found = await tx.item.count({ where: { tenantId, id: { in: ids } } })
  if (found !== ids.length) throw new UserError("선택한 품목을 찾을 수 없습니다. 새로고침 후 다시 시도해 주세요.", "SO_ITEM_NOT_FOUND")
}

export async function updateSalesOrder(id: string, data: UpdateSalesOrderInput): Promise<ActionResult> {
  try {
    await requireResourcePermission("SALES_ORDER", "UPDATE")
    await updateSalesOrderImpl(id, data)
    return actionOk()
  } catch (error) {
    return actionError(error, "수주를 저장하지 못했습니다. 잠시 후 다시 시도해 주세요.", "updateSalesOrder")
  }
}

async function updateSalesOrderImpl(id: string, data: UpdateSalesOrderInput) {
  await requireResourcePermission("SALES_ORDER", "UPDATE")
  const actor = await requireRole("OPERATOR")
  const current = await prisma.salesOrder.findUniqueOrThrow({
    where: { id },
    include: { items: true },
  })
  if (current.tenantId !== actor.tenantId) throw new Error("FORBIDDEN")
  if (isTerminalStatus(current.status) && (data.status === undefined || data.status === current.status)) {
    throw new UserError(`'${SALES_ORDER_STATUS_LABEL[current.status]}' 상태의 수주는 수정할 수 없습니다.`, "SO_TERMINAL")
  }
  let canEditItems = current.status === "DRAFT"

  await prisma.$transaction(async (tx) => {
    // 수주 행을 잠그고 후속 문서·상태를 다시 확인한다(생산의뢰·출하와 동시에 취소되는 경합 방지).
    await tx.$queryRaw`SELECT "id" FROM "SalesOrder" WHERE "id" = ${id} FOR UPDATE`
    const locked = await tx.salesOrder.findUnique({ where: { id }, select: { status: true } })
    if (!locked) throw new UserError("수주를 찾을 수 없습니다. 이미 삭제되었을 수 있습니다.", "NOT_FOUND")
    if (locked.status !== current.status) throw new UserError("수주 상태가 다른 사용자에 의해 변경되었습니다. 새로고침 후 다시 시도해 주세요.", "SO_STATE_CHANGED")
    if (data.status !== undefined && data.status !== current.status) {
      assertManualStatusChange(current.status, data.status, await loadSalesOrderFollowUps(tx, current.tenantId, id))
    }
    if (current.status === "CONFIRMED" && data.items) {
      // R-3: 후속 문서가 없는 확정 수주는 작성중으로 되돌리지 않고 품목을 직접 수정한다. 후속 문서가 있으면 기존대로 수정하지 않는다.
      canEditItems = canEditSalesOrderItems(current.status, await loadSalesOrderFollowUps(tx, current.tenantId, id))
    }
    if (canEditItems && data.items) {
      await assertValidSalesOrderItems(tx, current.tenantId, data.items)
      await tx.salesOrderItem.deleteMany({ where: { salesOrderId: id } })
    }
    // A-20: 수주 납기를 바꾸면 이전 수주 납기와 같던 품목 납기도 함께 바꾼다(납기준수율은 품목 납기를 우선 쓰므로 어긋나면 지연으로 잘못 집계됨).
    // 품목별로 따로 정한 납기(이전 수주 납기와 다른 값)와 이번 요청에서 품목 납기를 직접 지정한 경우는 건드리지 않는다.
    const itemDatesGiven = canEditItems && !!data.items?.some((i) => i.deliveryDate !== undefined)
    if (data.deliveryDate !== undefined && data.deliveryDate.getTime() !== current.deliveryDate.getTime() && !itemDatesGiven) {
      await tx.salesOrderItem.updateMany({
        where: { salesOrderId: id, deliveryDate: current.deliveryDate },
        data: { deliveryDate: data.deliveryDate },
      })
    }
    const updated = await tx.salesOrder.update({
      where: { id },
      data: {
        ...(data.customerId !== undefined && { customerId: data.customerId }),
        ...(data.orderDate !== undefined && { orderDate: data.orderDate }),
        ...(data.deliveryDate !== undefined && { deliveryDate: data.deliveryDate }),
        ...(data.status !== undefined && { status: data.status }),
        ...(data.totalAmount !== undefined && { totalAmount: data.totalAmount }),
        ...(data.currency !== undefined && { currency: data.currency }),
        ...(data.note !== undefined && { note: data.note }),
        ...(canEditItems && data.items && {
          items: {
            create: data.items.map((item) => ({
              itemId: item.itemId,
              qty: item.qty,
              unitPrice: item.unitPrice,
              deliveryDate: item.deliveryDate,
              note: item.note,
            })),
          },
        }),
      },
      include: { items: true },
    })
    await recordAuditLog(tx, {
      tenantId: actor.tenantId,
      actor,
      entityType: "SalesOrder",
      entityId: id,
      action: "UPDATE",
      beforeData: {
        orderNo: current.orderNo,
        customerId: current.customerId,
        status: current.status,
        totalAmount: current.totalAmount,
        itemCount: current.items.length,
      },
      afterData: {
        changes: buildAuditChanges(current as any, updated as any, [
          "customerId",
          "orderDate",
          "deliveryDate",
          "status",
          "totalAmount",
          "currency",
          "note",
        ]),
        itemCount: updated.items.length,
      },
      menuName: "수주관리",
    })
  })
  revalidatePath("/app/mes/sales-orders")
}

export async function deleteSalesOrder(id: string): Promise<ActionResult> {
  try {
    await requireResourcePermission("SALES_ORDER", "DELETE")
    await deleteSalesOrderImpl(id)
    return actionOk()
  } catch (error) {
    return actionError(error, "수주를 삭제하지 못했습니다. 잠시 후 다시 시도해 주세요.", "deleteSalesOrder")
  }
}

async function deleteSalesOrderImpl(id: string) {
  await requireResourcePermission("SALES_ORDER", "DELETE")
  const actor = await requireRole("OPERATOR")
  const order = await prisma.salesOrder.findUniqueOrThrow({
    where: { id },
    include: { items: true },
  })
  if (order.tenantId !== actor.tenantId) throw new Error("FORBIDDEN")
  await prisma.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT "id" FROM "SalesOrder" WHERE "id" = ${id} FOR UPDATE`
    const lockedOrder = await tx.salesOrder.findUnique({ where: { id }, select: { status: true } })
    if (!lockedOrder) throw new UserError("수주를 찾을 수 없습니다. 이미 삭제되었을 수 있습니다.", "NOT_FOUND")
    assertDeletable(lockedOrder.status, await loadSalesOrderFollowUps(tx, order.tenantId, id))
    await tx.salesOrderItem.deleteMany({ where: { salesOrderId: id } })
    await tx.salesOrder.delete({ where: { id } })
    await recordAuditLog(tx, {
      tenantId: actor.tenantId,
      actor,
      entityType: "SalesOrder",
      entityId: id,
      action: "DELETE",
      beforeData: {
        orderNo: order.orderNo,
        customerId: order.customerId,
        status: order.status,
        itemCount: order.items.length,
      },
      menuName: "수주관리",
    })
  })
  revalidatePath("/app/mes/sales-orders")
}

export async function getSalesOrderProgress(salesOrderId: string) {
  const user = await requireResourcePermission("SALES_ORDER", "READ")
  const snapshot = await getCurrentPermissionSnapshot(user)
  return getSalesOrderProgressForTenant({
    salesOrderId,
    tenantId: user.tenantId,
    permissions: {
      canReadProductionPlan: hasResourcePermission(snapshot, "PRODUCTION_PLAN", "READ"),
      canReadWorkOrder: hasResourcePermission(snapshot, "WORK_ORDER", "READ"),
      canReadShipment: hasResourcePermission(snapshot, "SHIPMENT", "READ"),
    },
  })
}
// ─── S2: 재고 조회 ─────────────────────────────────────────────────────────────

export type ItemStockStatus = {
  salesOrderItemId: string
  itemId: string
  itemCode: string
  itemName: string
  uom: string
  orderedQty: number
  shippedQty: number
  remainingQty: number
  availableStock: number   // 전체 창고 합산 가용재고
  shippableQty: number     // min(remainingQty, availableStock)
  shortageQty: number      // max(0, remainingQty - availableStock)
  allocatedPlanQty: number // 취소되지 않은 생산계획이 이 수주에 충당하기로 한 수량 합계
  requestableQty: number   // 아직 생산의뢰에 올릴 수 있는 수주 잔량 = max(0, 수주수량 - 충당 계획)
  isLotTracked: boolean
  defaultWarehouseId: string | null
}

export async function checkInventoryForSalesOrder(
  salesOrderId: string,
  tenantId: string
): Promise<ItemStockStatus[]> {
  await requireResourceReadAccess("SALES_ORDER")
  const order = await prisma.salesOrder.findUniqueOrThrow({
    where: { id: salesOrderId },
    include: {
      items: { include: { item: { select: { id: true, code: true, name: true, uom: true, isLotTracked: true, defaultWarehouseId: true } } } },
    },
  })

  const itemIds = order.items.map((i) => i.itemId)
  const balances = await prisma.inventoryBalance.findMany({
    where: { tenantId, itemId: { in: itemIds } },
    select: { itemId: true, qtyAvailable: true },
  })

  const allocationByOrderItem = await sumActiveAllocationByOrderItem(prisma as never, tenantId, order.items.map((i) => i.id))
  const replenishReservedByOrderItem = await sumReplenishmentReservedByOrderItem(prisma as never, tenantId, order.items.map((i) => i.id))
  const stockMap = new Map<string, number>()
  for (const b of balances) {
    stockMap.set(b.itemId, (stockMap.get(b.itemId) ?? 0) + Number(b.qtyAvailable))
  }

  return order.items.map((soi) => {
    const orderedQty = Number(soi.qty)
    const shippedQty = Number(soi.shippedQty ?? 0)
    const remainingQty = Math.max(0, orderedQty - shippedQty)
    const availableStock = stockMap.get(soi.itemId) ?? 0
    const shippableQty = Math.min(remainingQty, availableStock)
    const shortageQty = Math.max(0, remainingQty - availableStock)
    const allocatedPlanQty = Number(formatScaledQty(allocationByOrderItem.get(soi.id) ?? ZERO_QTY))
    const requestableQty = Math.max(0, orderedQty - allocatedPlanQty - Number(formatScaledQty(replenishReservedByOrderItem.get(soi.id) ?? ZERO_QTY)))

    return {
      salesOrderItemId: soi.id,
      itemId: soi.itemId,
      itemCode: soi.item.code,
      itemName: soi.item.name,
      uom: soi.item.uom,
      orderedQty,
      shippedQty,
      remainingQty,
      availableStock,
      shippableQty,
      shortageQty,
      allocatedPlanQty,
      requestableQty,
      isLotTracked: soi.item.isLotTracked,
      defaultWarehouseId: soi.item.defaultWarehouseId,
    }
  })
}

// ─── 수주 충족 현황 분석 ───────────────────────────────────────────────────────

export type MaterialShortage = {
  itemId: string
  itemCode: string
  itemName: string
  uom: string
  neededQty: number
  availableQty: number
  shortageQty: number
}

export type FulfillmentRow = {
  itemId: string
  itemCode: string
  itemName: string
  uom: string
  confirmedQty: number
  inProductionQty: number
  partialShippedQty: number
  draftQty: number
  totalOrderedQty: number
  finishedGoodsStock: number
  fromSemiFinished: number
  fromRawMaterial: number
  totalFulfillable: number
  shortageQty: number
  materialShortages: MaterialShortage[]
}

export async function getSalesOrderFulfillmentStatus(
  tenantId: string,
  includeNonConfirmed: boolean
): Promise<FulfillmentRow[]> {
  await requireResourceReadAccess("SALES_ORDER")
  const statusFilter: SalesOrderStatus[] = [
    "CONFIRMED",
    "IN_PRODUCTION",
    "PARTIAL_SHIPPED",
  ]
  if (includeNonConfirmed) statusFilter.push("DRAFT")

  const orders = await prisma.salesOrder.findMany({
    where: { tenantId, status: { in: statusFilter } },
    include: {
      items: {
        include: {
          item: {
            select: { id: true, code: true, name: true, uom: true, itemType: true },
          },
        },
      },
    },
  })

  // 품목별 수주 잔여량 집계
  type ItemAccumulator = {
    itemCode: string
    itemName: string
    uom: string
    confirmedQty: number
    inProductionQty: number
    partialShippedQty: number
    draftQty: number
  }

  const itemMap = new Map<string, ItemAccumulator>()

  for (const order of orders) {
    for (const soi of order.items) {
      const orderedQty = Number(soi.qty)
      const shippedQty = Number(soi.shippedQty ?? 0)
      const remainingQty = Math.max(0, orderedQty - shippedQty)

      if (!itemMap.has(soi.itemId)) {
        itemMap.set(soi.itemId, {
          itemCode: soi.item.code,
          itemName: soi.item.name,
          uom: soi.item.uom,
          confirmedQty: 0,
          inProductionQty: 0,
          partialShippedQty: 0,
          draftQty: 0,
        })
      }
      const acc = itemMap.get(soi.itemId)!

      if (order.status === "CONFIRMED") acc.confirmedQty += remainingQty
      else if (order.status === "IN_PRODUCTION") acc.inProductionQty += remainingQty
      else if (order.status === "PARTIAL_SHIPPED") acc.partialShippedQty += remainingQty
      else if (order.status === "DRAFT") acc.draftQty += remainingQty
    }
  }

  if (itemMap.size === 0) return []

  const itemIds = Array.from(itemMap.keys())

  // BOM 조회
  const boms = await prisma.bOM.findMany({
    where: { tenantId, itemId: { in: itemIds }, isDefault: true },
    include: { bomItems: { include: { componentItem: true } } },
  })
  const bomMap = new Map(boms.map((b) => [b.itemId, b]))

  // 재고 조회
  const balances = await prisma.inventoryBalance.findMany({
    where: { tenantId },
    select: { itemId: true, qtyAvailable: true },
  })
  const inventoryMap = new Map<string, number>()
  for (const b of balances) {
    inventoryMap.set(b.itemId, (inventoryMap.get(b.itemId) ?? 0) + Number(b.qtyAvailable))
  }

  const results: FulfillmentRow[] = []

  for (const [itemId, acc] of Array.from(itemMap.entries())) {
    const totalOrderedQty =
      acc.confirmedQty + acc.inProductionQty + acc.partialShippedQty + acc.draftQty

    const fgStock = inventoryMap.get(itemId) ?? 0
    let remaining = Math.max(0, totalOrderedQty - fgStock)

    const bom = bomMap.get(itemId)

    let fromSF = 0
    let fromRM = 0
    const materialShortages: MaterialShortage[] = []

    if (bom) {
      // 반제품(SF) 처리
      const sfComponents = bom.bomItems.filter(
        (c) => c.componentItem.itemType === "SEMI_FINISHED"
      )
      for (const comp of sfComponents) {
        if (remaining <= 0) break
        const sfStock = inventoryMap.get(comp.componentItemId) ?? 0
        const qtyPer = Number(comp.qtyPer)
        const canMake = qtyPer > 0 ? Math.floor(sfStock / qtyPer) : 0
        const use = Math.min(remaining, canMake)
        fromSF += use
        remaining -= use
      }

      // 원자재(RM) 처리
      const rmComponents = bom.bomItems.filter(
        (c) => c.componentItem.itemType === "RAW_MATERIAL"
      )
      if (remaining > 0 && rmComponents.length > 0) {
        let canFromRM = remaining
        for (const rm of rmComponents) {
          const rmStock = inventoryMap.get(rm.componentItemId) ?? 0
          const qtyPer = Number(rm.qtyPer)
          const possible = qtyPer > 0 ? Math.floor(rmStock / qtyPer) : 0
          canFromRM = Math.min(canFromRM, possible)
        }
        fromRM = canFromRM
        remaining -= fromRM
      }

      // 자재 부족 계산
      const totalNeedFromRM = fromRM + remaining
      if (totalNeedFromRM > 0) {
        const rmComponents2 = bom.bomItems.filter(
          (c) => c.componentItem.itemType === "RAW_MATERIAL"
        )
        for (const rm of rmComponents2) {
          const qtyPer = Number(rm.qtyPer)
          const neededQty = Math.ceil(totalNeedFromRM * qtyPer)
          const availableQty = inventoryMap.get(rm.componentItemId) ?? 0
          const shortage = Math.max(0, neededQty - availableQty)
          if (shortage > 0) {
            materialShortages.push({
              itemId: rm.componentItemId,
              itemCode: rm.componentItem.code,
              itemName: rm.componentItem.name,
              uom: rm.componentItem.uom,
              neededQty,
              availableQty,
              shortageQty: shortage,
            })
          }
        }
      }
    }

    const shortageQty = remaining
    const totalFulfillable = Math.min(totalOrderedQty, fgStock + fromSF + fromRM)

    results.push({
      itemId,
      itemCode: acc.itemCode,
      itemName: acc.itemName,
      uom: acc.uom,
      confirmedQty: acc.confirmedQty,
      inProductionQty: acc.inProductionQty,
      partialShippedQty: acc.partialShippedQty,
      draftQty: acc.draftQty,
      totalOrderedQty,
      finishedGoodsStock: fgStock,
      fromSemiFinished: fromSF,
      fromRawMaterial: fromRM,
      totalFulfillable,
      shortageQty,
      materialShortages,
    })
  }

  return results.sort((a, b) => {
    if (a.shortageQty > 0 && b.shortageQty <= 0) return -1
    if (a.shortageQty <= 0 && b.shortageQty > 0) return 1
    return a.itemCode.localeCompare(b.itemCode)
  })
}

// ─── S4: 생산의뢰 생성 ─────────────────────────────────────────────────────────

async function generateSalesRequestPlanNo(tenantId: string): Promise<string> {
  const { yyyymmdd } = kstDateParts()
  const prefix = `PP-REQ-${yyyymmdd}`
  const last = await prisma.productionPlan.findFirst({
    where: { tenantId, planNo: { startsWith: prefix } },
    orderBy: { planNo: "desc" },
    select: { planNo: true },
  })
  const seq = last ? (parseInt(last.planNo.split("-")[3] ?? "0", 10) || 0) + 1 : 1
  return `${prefix}-${String(seq).padStart(3, "0")}`
}

export type ProductionRequestItemInput = {
  salesOrderItemId: string
  itemId: string
  /** 수주에 충당할 수량(수주생산분) */
  qty: number
  /** 여유 생산 수량(수주+여유생산). 0 또는 생략이면 수주생산 */
  extraQty?: number
  extraReason?: string | null
}

function hashProductionRequest(salesOrderId: string, items: ProductionRequestItemInput[]): string {
  const normalized = items
    .map((item) => [item.salesOrderItemId, item.itemId, String(item.qty), String(item.extraQty ?? 0), (item.extraReason ?? "").trim()])
    .sort((a, b) => a[0].localeCompare(b[0]))
  return createHash("sha256").update(JSON.stringify([salesOrderId, normalized])).digest("hex").slice(0, 16)
}

/**
 * 수주 기반 생산의뢰 (B-20, D-01).
 *  - 수주 행 → 수주품목 행 순으로 잠그고, 취소되지 않은 계획들의 충당 상한 합계를 뺀 잔여 가능량만큼만 의뢰한다(중복·초과 의뢰 거부).
 *  - 충당수량(수주생산) + 여유수량(사유 필수, 수주+여유생산)을 계획 품목에 따로 저장한다.
 *  - requestId 가 같은 재시도는 같은 결과(이미 만든 계획)를 돌려준다. 같은 requestId 에 내용이 다르면 거부한다.
 *  - 새 생산계획은 확정(CONFIRMED)으로 저장한다(D-19).
 */
export async function requestProductionFromSalesOrder(
  salesOrderId: string,
  items: ProductionRequestItemInput[],
  tenantId: string,
  siteId: string,
  options: { requestId?: string } = {}
): Promise<{ ok: boolean; planNo?: string; error?: string; replayed?: boolean }> {
  await requireResourcePermission("SALES_ORDER", "UPDATE")
  await requireResourcePermission("PRODUCTION_PLAN", "CREATE")
  const actor = await requireRole("OPERATOR")
  if (actor.tenantId !== tenantId) return { ok: false, error: "FORBIDDEN" }
  if (items.length === 0) return { ok: false, error: "생산의뢰 품목이 없습니다." }

  try {
    const requestId = options.requestId?.trim() || null
    if (requestId && !REQUEST_ID_PATTERN.test(requestId)) throw new UserError("요청 식별자가 올바르지 않습니다.", "REQUEST_ID_INVALID")
    if (new Set(items.map((item) => item.salesOrderItemId)).size !== items.length) {
      throw new UserError("같은 수주 품목을 한 번의 의뢰에 중복으로 넣을 수 없습니다.", "DUPLICATE_ORDER_ITEM")
    }
    const requestHash = hashProductionRequest(salesOrderId, items)
    const requestTag = requestId ? `[REQ:${requestId}:${requestHash}]` : null

    const outcome = await withUniqueBusinessNumberRetry(async () => {
      const candidatePlanNo = await generateSalesRequestPlanNo(tenantId)
      return withQuantityTransactionRetry(() => prisma.$transaction(async (tx) => {
        // 수주 행 잠금(수주 취소·출하와 같은 순서) → 수주품목 잠금
        await tx.$queryRaw`SELECT "id" FROM "SalesOrder" WHERE "id" = ${salesOrderId} AND "tenantId" = ${tenantId} FOR UPDATE`
        const order = await tx.salesOrder.findFirst({
          where: { id: salesOrderId, tenantId },
          select: { id: true, orderNo: true, status: true, items: { select: { id: true, itemId: true, qty: true, item: { select: { code: true } } } } },
        })
        if (!order) throw new UserError("수주를 찾을 수 없습니다.", "NOT_FOUND")

        if (requestId) {
          const prior = await tx.productionPlan.findFirst({
            where: { tenantId, note: { contains: `[REQ:${requestId}:` } },
            select: { planNo: true, note: true },
          })
          if (prior) {
            if (prior.note?.includes(requestTag as string)) return { planNo: prior.planNo, replayed: true }
            throw new UserError("같은 요청 식별자로 다른 내용의 생산의뢰가 이미 처리되었습니다.", "REQUEST_ID_CONFLICT")
          }
        }

        if (!["CONFIRMED", "IN_PRODUCTION", "PARTIAL_SHIPPED"].includes(order.status)) {
          throw new UserError("확정된 수주만 생산의뢰할 수 있습니다.", "SO_NOT_CONFIRMED")
        }
        const site = await tx.site.findFirst({ where: { id: siteId, tenantId }, select: { id: true } })
        if (!site) throw new UserError("사업장을 찾을 수 없습니다.", "SITE_NOT_FOUND")

        await lockSalesOrderItemsForUpdate(tx, tenantId, items.map((item) => item.salesOrderItemId))
        const orderItems = new Map(order.items.map((item) => [item.id, item]))
        const otherAllocated = await sumActiveAllocationByOrderItem(tx, tenantId, items.map((item) => item.salesOrderItemId))
        // 폐기 확정 부족분은 보충생산 의뢰 몫이다(원본 연결 없이 일반 의뢰가 가져가지 않도록 제외).
        const replenishReserved = await sumReplenishmentReservedByOrderItem(tx, tenantId, items.map((item) => item.salesOrderItemId))

        const planItems = items.map((input) => {
          const orderItem = orderItems.get(input.salesOrderItemId)
          if (!orderItem) throw new UserError("이 수주에 속하지 않은 수주 품목이 포함되어 있습니다.", "ORDER_ITEM_MISMATCH")
          if (orderItem.itemId !== input.itemId) throw new UserError(`[${orderItem.item.code}] 수주 품목과 요청 품목이 일치하지 않습니다.`, "ITEM_MISMATCH")
          const classified = classifyProduction({
            hasOrderLink: true,
            allocatedQty: input.qty,
            extraQty: input.extraQty,
            extraReason: input.extraReason,
          })
          assertWithinOrderCapacity({
            orderedQty: orderItem.qty,
            otherAllocatedQty: (otherAllocated.get(input.salesOrderItemId) ?? ZERO_QTY) + (replenishReserved.get(input.salesOrderItemId) ?? ZERO_QTY),
            requestedAllocatedQty: classified.allocatedQty,
            itemLabel: orderItem.item.code,
          })
          return { input, classified }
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
            note: `${order.orderNo ? `수주 기반 생산의뢰 (수주번호: ${order.orderNo})` : "수주 기반 생산의뢰"}${requestTag ? ` ${requestTag}` : ""}`,
            items: {
              create: planItems.map(({ input, classified }) => ({
                itemId: input.itemId,
                plannedQty: formatScaledQty(classified.plannedQty),
                salesOrderItemId: input.salesOrderItemId,
                productionKind: classified.kind,
                allocatedQty: formatScaledQty(classified.allocatedQty),
                extraReason: classified.extraReason,
              })),
            },
          },
        })

        if (order.status === "CONFIRMED") {
          await tx.salesOrder.update({ where: { id: salesOrderId }, data: { status: "IN_PRODUCTION" } })
        }
        await recordAuditLog(tx, {
          tenantId,
          actor,
          entityType: "ProductionPlan",
          entityId: plan.id,
          action: "CREATE",
          afterData: {
            planNo: candidatePlanNo,
            status: "CONFIRMED",
            sourceSalesOrderId: salesOrderId,
            sourceSalesOrderNo: order.orderNo,
            itemCount: items.length,
            items: planItems.map(({ input, classified }) => ({
              salesOrderItemId: input.salesOrderItemId,
              itemId: input.itemId,
              kind: classified.kind,
              allocatedQty: formatScaledQty(classified.allocatedQty),
              plannedQty: formatScaledQty(classified.plannedQty),
              extraReason: classified.extraReason,
            })),
          },
          menuName: "수주관리",
        })
        await recordAuditLog(tx, {
          tenantId,
          actor,
          entityType: "SalesOrder",
          entityId: salesOrderId,
          action: "UPDATE",
          afterData: { status: order.status === "CONFIRMED" ? "IN_PRODUCTION" : order.status, productionPlanId: plan.id, planNo: candidatePlanNo },
          menuName: "수주관리",
        })
        return { planNo: candidatePlanNo, replayed: false }
      }))
    }, { fields: ["tenantId", "planNo"], message: "생산의뢰번호 생성 중 중복이 반복되었습니다. 다시 시도해 주세요." })

    revalidatePath("/app/mes/sales-orders")
    revalidatePath("/app/mes/production-plan")
    return { ok: true, planNo: outcome.planNo, replayed: outcome.replayed }
  } catch (e) {
    return { ok: false, error: actionError(e, "생산의뢰를 처리하지 못했습니다. 잠시 후 다시 시도해 주세요.", "requestProductionFromSalesOrder").error }
  }
}
