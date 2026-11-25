"use server"

import { prisma } from "@/lib/db/prisma"
import { PlanStatus, PlanType, Prisma } from "@prisma/client"
import { revalidatePath } from "next/cache"
import { validateRoutingForItem } from "@/lib/actions/routing.actions"
import { getAvailableRoutingsForItem } from "@/lib/actions/routing.internal"
import { requireResourcePermission } from "@/lib/auth/role-permissions"
import { reconcileProductionPlanItems } from "@/lib/production-plan-item-reconciliation"
import { syncProductionPlanStatusFromWorkOrders, syncProductionPlanStatusForWorkOrder } from "@/lib/production-plan-sync"
import { buildAuditChanges, recordAuditLog, summarizeAuditItems } from "@/lib/audit-log"
import { cancelProductionPlanForTenant } from "@/lib/production-plan-cancel.server"
import { kstDateParts, withUniqueBusinessNumberRetry } from "@/lib/business-numbering"
import { lockProductionPlanItemsForUpdate, lockSalesOrderItemsForUpdate, withQuantityTransactionRetry } from "@/lib/quantity-concurrency"
import { assertPlannedQtyCoversWorkOrders, assertWithinOrderCapacity, classifyProduction } from "@/lib/production-quantity-model"
import { sumActiveAllocationByOrderItem, sumReplenishmentReservedByOrderItem } from "@/lib/production-allocation.server"
import { loadReplenishmentStatus } from "@/lib/production-replenishment.server"
import { UserError } from "@/lib/errors/user-error"
import { actionError, actionOk, type ActionResult } from "@/lib/errors/action-result"
import { ZERO_QTY, formatScaledQty, toScaledQty } from "@/lib/quantity-scale"

// ─── Types ────────────────────────────────────────────────────────────────────

export type PlanWithDetails = {
  id: string
  tenantId: string
  siteId: string
  planNo: string
  planType: PlanType
  startDate: Date
  endDate: Date
  status: PlanStatus
  note: string | null
  createdAt: Date
  updatedAt: Date
  site: { id: string; code: string; name: string; type: string }
  items: {
    id: string
    planId: string
    itemId: string
    bomId: string | null
    routingId: string | null
    salesOrderItemId: string | null
    productionKind: "ORDER" | "ORDER_EXTRA" | "STOCK" | null
    allocatedQty: any | null // Decimal
    extraReason: string | null
    replenishOfPlanItemId: string | null
    replenishReason: string | null
    plannedQty: any // Decimal
    note: string | null
    item: { id: string; code: string; name: string; itemType: string }
    bom: { id: string; version: string } | null
    routing: { id: string; version: string } | null
    workOrders: { id: string; orderNo: string; status: string }[]
    salesOrderItem: {
      id: string
      qty: any
      unitPrice: any | null
      deliveryDate: Date | null
      note: string | null
      salesOrder: {
        id: string
        orderNo: string
        orderDate: Date
        deliveryDate: Date
        status: string
        customer: { id: string; code: string; name: string }
      }
    } | null
  }[]
}

export type PlanItemInput = {
  productionPlanItemId?: string | null
  salesOrderItemId?: string | null
  itemId: string
  bomId?: string | null
  routingId?: string | null
  plannedQty: number
  /** 수주 연결 품목만: 수주 충당 수량(생략하면 기존 값 유지). 계획수량이 충당수량보다 크면 그 차이가 여유수량이다 */
  allocatedQty?: number | null
  /** 여유수량이 있을 때 필수 */
  extraReason?: string | null
  note?: string | null
}

export type CreatePlanInput = {
  siteId: string
  planNo: string
  planType: PlanType
  startDate: string
  endDate: string
  status: PlanStatus
  note?: string | null
  items: PlanItemInput[]
}

// ─── Query Functions ──────────────────────────────────────────────────────────

export async function getProductionPlans(): Promise<PlanWithDetails[]> {
  const user = await requireResourcePermission("PRODUCTION_PLAN", "READ")

  return prisma.productionPlan.findMany({
    where: { tenantId: user.tenantId },
    include: {
      site: {
        select: { id: true, code: true, name: true, type: true },
      },
      items: {
        include: {
          item: {
            select: { id: true, code: true, name: true, itemType: true },
          },
          bom: {
            select: { id: true, version: true },
          },
          routing: {
            select: { id: true, version: true },
          },
          workOrders: {
            select: { id: true, orderNo: true, status: true },
          },
          salesOrderItem: {
            include: {
              salesOrder: {
                select: {
                  id: true,
                  orderNo: true,
                  orderDate: true,
                  deliveryDate: true,
                  status: true,
                  customer: { select: { id: true, code: true, name: true } },
                },
              },
            },
          },
        },
      },
    },
    orderBy: { createdAt: "desc" },
  }) as any
}

export async function getPlanById(id: string): Promise<PlanWithDetails | null> {
  const user = await requireResourcePermission("PRODUCTION_PLAN", "READ")

  return prisma.productionPlan.findFirst({
    where: { id, tenantId: user.tenantId },
    include: {
      site: {
        select: { id: true, code: true, name: true, type: true },
      },
      items: {
        include: {
          item: {
            select: { id: true, code: true, name: true, itemType: true },
          },
          bom: {
            select: { id: true, version: true },
          },
          routing: {
            select: { id: true, version: true },
          },
          workOrders: {
            select: { id: true, orderNo: true, status: true },
          },
          salesOrderItem: {
            include: {
              salesOrder: {
                select: {
                  id: true,
                  orderNo: true,
                  orderDate: true,
                  deliveryDate: true,
                  status: true,
                  customer: { select: { id: true, code: true, name: true } },
                },
              },
            },
          },
        },
      },
    },
  }) as any
}

export async function getSites() {
  const user = await requireResourcePermission("PRODUCTION_PLAN", "READ")

  return prisma.site.findMany({
    where: { tenantId: user.tenantId },
    select: { id: true, code: true, name: true, type: true },
    orderBy: { name: "asc" },
  })
}

export async function getItemsForPlan() {
  const user = await requireResourcePermission("PRODUCTION_PLAN", "READ")

  return prisma.item.findMany({
    where: { tenantId: user.tenantId, itemType: { in: ["FINISHED", "SEMI_FINISHED"] } },
    select: { id: true, code: true, name: true, spec: true, itemType: true },
    orderBy: { code: "asc" },
  })
}

export async function getBomsForPlanItem(itemId: string) {
  const user = await requireResourcePermission("PRODUCTION_PLAN", "READ")

  return prisma.bOM.findMany({
    where: { tenantId: user.tenantId, itemId, status: "ACTIVE" },
    select: { id: true, version: true, isDefault: true },
    orderBy: { version: "asc" },
  })
}

// 범용(COMMON) + 품목전용(ITEM_SPECIFIC) 라우팅을 함께 조회한다 — routing.actions.ts의 공용 헬퍼 재사용.
export async function getRoutingsForPlanItem(itemId: string) {
  await requireResourcePermission("PRODUCTION_PLAN", "READ")

  return getAvailableRoutingsForItem(itemId)
}

// ─── Business Logic ───────────────────────────────────────────────────────────

export async function generatePlanNo(_tenantId: string, planType: PlanType): Promise<string> {
  const user = await requireResourcePermission("PRODUCTION_PLAN", "CREATE")
  const now = new Date()
  const parts = kstDateParts(now)
  const year = parts.year

  let baseNo: string

  if (planType === "DAILY") {
    const month = parts.monthText
    const day = parts.dayText
    baseNo = `PP-${year}-${month}${day}`
  } else if (planType === "WEEKLY") {
    // ISO 주차 계산
    const startOfYear = new Date(year, 0, 1)
    const dayOfYear = Math.floor((now.getTime() - startOfYear.getTime()) / (24 * 60 * 60 * 1000))
    const weekNo = Math.ceil((dayOfYear + startOfYear.getDay() + 1) / 7)
    baseNo = `PP-${year}-W${String(weekNo).padStart(2, "0")}`
  } else {
    // MONTHLY
    const month = parts.monthText
    baseNo = `PP-${year}-M${month}`
  }

  // 중복 체크 후 suffix 추가
  const existing = await prisma.productionPlan.findMany({
    where: {
      tenantId: user.tenantId,
      planNo: { startsWith: baseNo },
    },
    select: { planNo: true },
  })

  if (existing.length === 0) {
    return baseNo
  }

  // 이미 baseNo가 존재하면 suffix 붙이기
  const existingNos = new Set(existing.map((p) => p.planNo))
  let suffix = 2
  while (existingNos.has(`${baseNo}-${suffix}`)) {
    suffix++
  }
  return `${baseNo}-${suffix}`
}

async function generateProductionPlanNoForCreate(tenantId: string, planType: PlanType): Promise<string> {
  const parts = kstDateParts()
  const year = parts.year
  let baseNo: string
  if (planType === "DAILY") {
    baseNo = `PP-${year}-${parts.monthText}${parts.dayText}`
  } else if (planType === "WEEKLY") {
    const now = new Date()
    const startOfYear = new Date(year, 0, 1)
    const dayOfYear = Math.floor((now.getTime() - startOfYear.getTime()) / (24 * 60 * 60 * 1000))
    const weekNo = Math.ceil((dayOfYear + startOfYear.getDay() + 1) / 7)
    baseNo = `PP-${year}-W${String(weekNo).padStart(2, "0")}`
  } else {
    baseNo = `PP-${year}-M${parts.monthText}`
  }

  const existing = await prisma.productionPlan.findMany({
    where: { tenantId, planNo: { startsWith: baseNo } },
    select: { planNo: true },
  })
  const existingNos = new Set(existing.map((p) => p.planNo))
  if (!existingNos.has(baseNo)) return baseNo
  let suffix = 2
  while (existingNos.has(`${baseNo}-${suffix}`)) suffix++
  return `${baseNo}-${suffix}`
}

type ExistingPlanItemRow = {
  salesOrderItemId: string | null
  plannedQty: unknown
  productionKind: "ORDER" | "ORDER_EXTRA" | "STOCK" | null
  allocatedQty: unknown | null
  extraReason: string | null
  workOrders: { plannedQty: unknown; status: string }[]
  salesOrderItem: { qty: unknown; item: { code: string } } | null
}

/**
 * 수정되는 계획 품목의 수량 필드를 정한다 (D-01).
 *  - 수주 연결 없음: 재고생산(충당 0)
 *  - 수주 연결(분류됨): 충당수량은 입력이 없으면 기존 값 유지, 계획수량 >= 충당수량, 차이는 여유수량(사유 필수), 충당 상한은 수주 잔여 가능량 이내
 *  - 수주 연결(미분류 기존 데이터): 계획수량을 늘릴 수 없고(줄이는 것만 가능), 충당수량을 지정하면 그때 분류한다
 *  - 어느 경우든 계획수량은 연결된 작업지시 수량 합계 아래로 줄일 수 없다
 */
function resolveUpdatedQuantities(row: ExistingPlanItemRow, input: PlanItemInput, otherAllocated: bigint) {
  const newPlanned = toScaledQty(input.plannedQty, "계획수량")
  if (newPlanned <= ZERO_QTY) throw new UserError("계획수량은 0보다 커야 합니다.", "QUANTITY_RANGE")
  assertPlannedQtyCoversWorkOrders(newPlanned, row.workOrders)

  if (!row.salesOrderItemId || !row.salesOrderItem) {
    const classified = classifyProduction({ hasOrderLink: false, allocatedQty: input.plannedQty, plannedQty: input.plannedQty })
    return { plannedQty: formatScaledQty(classified.plannedQty), productionKind: classified.kind, allocatedQty: formatScaledQty(ZERO_QTY), extraReason: null }
  }

  const code = row.salesOrderItem.item.code
  if (row.productionKind === null && (input.allocatedQty === undefined || input.allocatedQty === null)) {
    if (newPlanned > toScaledQty(row.plannedQty, "기존 계획수량")) {
      throw new UserError(`[${code}] 미분류 기존 계획은 수량을 늘릴 수 없습니다. 충당수량을 함께 지정해 분류하거나 새 생산의뢰를 이용해 주세요.`, "LEGACY_PLAN_INCREASE")
    }
    return { plannedQty: formatScaledQty(newPlanned), productionKind: null, allocatedQty: null, extraReason: null }
  }

  const allocated = input.allocatedQty !== undefined && input.allocatedQty !== null
    ? toScaledQty(input.allocatedQty, "충당수량")
    : toScaledQty(row.allocatedQty, "충당수량")
  if (newPlanned < allocated) {
    throw new UserError(`[${code}] 계획수량은 수주 충당수량(${formatScaledQty(allocated)})보다 작을 수 없습니다. 충당수량을 먼저 줄여 주세요.`, "PLAN_BELOW_ALLOCATION")
  }
  const classified = classifyProduction({
    hasOrderLink: true,
    allocatedQty: formatScaledQty(allocated),
    extraQty: formatScaledQty(newPlanned - allocated),
    extraReason: input.extraReason !== undefined ? input.extraReason : row.extraReason,
  })
  assertWithinOrderCapacity({
    orderedQty: row.salesOrderItem.qty,
    otherAllocatedQty: otherAllocated,
    requestedAllocatedQty: classified.allocatedQty,
    itemLabel: code,
  })
  return {
    plannedQty: formatScaledQty(classified.plannedQty),
    productionKind: classified.kind,
    allocatedQty: formatScaledQty(classified.allocatedQty),
    extraReason: classified.extraReason,
  }
}

// ─── CRUD ─────────────────────────────────────────────────────────────────────

export async function createPlan(data: CreatePlanInput, _tenantId: string): Promise<ActionResult> {
  try {
    await requireResourcePermission("PRODUCTION_PLAN", "CREATE")
    await createPlanImpl(data)
    return actionOk()
  } catch (error) {
    return actionError(error, "생산계획을 저장하지 못했습니다. 잠시 후 다시 시도해 주세요.", "createPlan")
  }
}

export async function updatePlan(id: string, data: CreatePlanInput): Promise<ActionResult> {
  try {
    await requireResourcePermission("PRODUCTION_PLAN", "UPDATE")
    await updatePlanImpl(id, data)
    return actionOk()
  } catch (error) {
    return actionError(error, "생산계획을 저장하지 못했습니다. 잠시 후 다시 시도해 주세요.", "updatePlan")
  }
}

async function createPlanImpl(data: CreatePlanInput) {
  const user = await requireResourcePermission("PRODUCTION_PLAN", "CREATE")
  const tenantId = user.tenantId
  const { items, startDate, endDate, note, ...headerFields } = data

  if (data.status === PlanStatus.CANCELLED) {
    throw new Error("취소 상태로 생산계획을 직접 등록할 수 없습니다.")
  }
  // D-19: 신규 생산계획은 확정(CONFIRMED)으로 저장한다. 화면에서 보낸 상태값은 신뢰하지 않는다.
  headerFields.status = PlanStatus.CONFIRMED
  // 직접 등록하는 계획은 수주와 연결되지 않은 재고생산이다. 수량은 6자리·0 초과로 검증한다.
  const stockItems = items.map((item) => ({ item, classified: classifyProduction({ hasOrderLink: false, allocatedQty: item.plannedQty, plannedQty: item.plannedQty }) }))

  if (items.some((item) => item.productionPlanItemId || item.salesOrderItemId)) {
    throw new Error("신규 생산계획에 기존 품목 또는 수주 연결을 지정할 수 없습니다.")
  }

  for (const item of items) {
    if (item.routingId) {
      await validateRoutingForItem({ tenantId, itemId: item.itemId, routingId: item.routingId })
    }
  }

  await withUniqueBusinessNumberRetry(async () => {
    const planNo = await generateProductionPlanNoForCreate(tenantId, data.planType)
    await prisma.$transaction(async (tx) => {
    const created = await tx.productionPlan.create({
      data: {
        ...headerFields,
        planNo,
        tenantId,
        startDate: new Date(startDate),
        endDate: new Date(endDate),
        note: note ?? null,
        items: {
          create: stockItems.map(({ item, classified }) => ({
            itemId: item.itemId,
            bomId: item.bomId ?? null,
            routingId: item.routingId ?? null,
            plannedQty: formatScaledQty(classified.plannedQty),
            productionKind: classified.kind,
            allocatedQty: formatScaledQty(ZERO_QTY),
            note: item.note ?? null,
          })),
        },
      },
    })
    await recordAuditLog(tx, {
      tenantId,
      actor: user,
      entityType: "ProductionPlan",
        entityId: created.id,
        action: "CREATE",
        afterData: {
        planNo,
        planType: data.planType,
        status: data.status,
        itemCount: items.length,
        items: summarizeAuditItems(items, ["itemId", "bomId", "routingId", "plannedQty"]),
      },
      menuName: "생산계획",
    })
  })
  }, { fields: ["tenantId", "planNo"], message: "생산계획번호 생성 중 중복이 반복되었습니다. 다시 시도해 주세요." })

  revalidatePath("/app/mes/production-plan")
}

async function updatePlanImpl(id: string, data: CreatePlanInput) {
  const user = await requireResourcePermission("PRODUCTION_PLAN", "UPDATE")
  const tenantId = user.tenantId
  const { items, startDate, endDate, note, ...headerFields } = data

  if (headerFields.status === PlanStatus.CANCELLED) {
    throw new Error("생산계획 취소는 취소 기능을 이용해 주세요.")
  }

  for (const item of items) {
    if (item.routingId) {
      await validateRoutingForItem({ tenantId, itemId: item.itemId, routingId: item.routingId })
    }
  }

  await withQuantityTransactionRetry(() =>
    prisma.$transaction(async (tx) => {
      const planForLock = await tx.productionPlan.findFirst({
        where: { id, tenantId },
        select: {
          id: true,
          items: { select: { id: true, salesOrderItemId: true } },
        },
      })

      if (!planForLock) {
        throw new Error("생산계획을 찾을 수 없습니다.")
      }

      // 잠금 순서: 수주품목 → 계획품목 (의뢰·수정이 같은 순서라 교착 없이 직렬화된다)
      await lockSalesOrderItemsForUpdate(
        tx,
        tenantId,
        planForLock.items.map((item) => item.salesOrderItemId)
      )
      await lockProductionPlanItemsForUpdate(
        tx,
        tenantId,
        planForLock.items.map((item) => item.id)
      )

      const existing = await tx.productionPlan.findFirst({
        where: { id, tenantId },
        select: {
          status: true,
          tenantId: true,
          items: {
            select: {
              id: true,
              itemId: true,
              salesOrderItemId: true,
              plannedQty: true,
              productionKind: true,
              allocatedQty: true,
              extraReason: true,
              replenishOfPlanItemId: true,
              replenishments: { select: { id: true, plan: { select: { status: true } } } },
              workOrders: { select: { id: true, plannedQty: true, status: true } },
              salesOrderItem: {
                select: {
                  qty: true,
                  item: { select: { code: true } },
                  salesOrder: { select: { tenantId: true } },
                },
              },
            },
          },
        },
      })

      if (!existing) {
        throw new Error("생산계획을 찾을 수 없습니다.")
      }

      const blockedStatuses: PlanStatus[] = ["IN_PROGRESS", "COMPLETED", "CANCELLED"]
      if (blockedStatuses.includes(existing.status)) {
        throw new Error(
          `'${existing.status}' 상태의 생산계획은 수정할 수 없습니다.`
        )
      }

      if (headerFields.status === PlanStatus.CANCELLED) {
        throw new Error("생산계획 취소는 취소 기능을 이용해 주세요.")
      }

      const reconciliation = reconcileProductionPlanItems(
        existing.tenantId,
        existing.items.map((item) => ({
          id: item.id,
          itemId: item.itemId,
          salesOrderItemId: item.salesOrderItemId,
          salesOrderItemTenantId: item.salesOrderItem?.salesOrder.tenantId ?? null,
        })),
        items
      )

      const existingById = new Map(existing.items.map((row) => [row.id, row]))
      for (const deleteId of reconciliation.deleteIds) {
        const row = existingById.get(deleteId)
        if (row && row.replenishments.some((r) => r.plan.status !== "CANCELLED")) {
          throw new UserError("보충생산 계획이 연결된 생산계획 품목은 삭제할 수 없습니다. 보충생산 계획을 먼저 취소해 주세요.", "PLAN_ITEM_HAS_REPLENISHMENT")
        }
        if (row && row.workOrders.some((wo) => wo.status !== "CANCELLED")) {
          throw new UserError("작업지시가 연결된 생산계획 품목은 삭제할 수 없습니다. 작업지시를 먼저 정리해 주세요.", "PLAN_ITEM_HAS_WORK_ORDERS")
        }
      }
      if (reconciliation.deleteIds.length > 0) {
        await tx.productionPlanItem.deleteMany({
          where: { planId: id, id: { in: reconciliation.deleteIds } },
        })
      }

      // 수정 대상 품목의 충당 상한을 다른 활성 계획 합계와 비교하기 위한 데이터(수주품목 잠금 이후 조회)
      const linkedOrderItemIds = Array.from(new Set(reconciliation.updateIds.map((rowId) => existingById.get(rowId)?.salesOrderItemId).filter((v): v is string => !!v)))
      const allocatedByOthers = new Map<string, bigint>()
      for (const orderItemId of linkedOrderItemIds) {
        const sums = await sumActiveAllocationByOrderItem(tx, tenantId, [orderItemId], {
          excludePlanItemIds: existing.items.filter((row) => row.salesOrderItemId === orderItemId).map((row) => row.id),
        })
        const reserved = await sumReplenishmentReservedByOrderItem(tx, tenantId, [orderItemId])
        allocatedByOthers.set(orderItemId, (sums.get(orderItemId) ?? ZERO_QTY) + (reserved.get(orderItemId) ?? ZERO_QTY))
      }
      // 보충생산 계획 품목: 수량은 원본의 보충 가능수량(자기 자신 제외) 안에서만 바꿀 수 있고 여유수량은 둘 수 없다.
      const replenishLimit = new Map<string, bigint>()
      for (const rowId of reconciliation.updateIds) {
        const row = existingById.get(rowId)
        if (!row?.replenishOfPlanItemId) continue
        const st = (await loadReplenishmentStatus(tx, tenantId, [row.replenishOfPlanItemId], { excludePlanItemId: rowId })).get(row.replenishOfPlanItemId)
        replenishLimit.set(rowId, st?.outstandingQty ?? ZERO_QTY)
      }

      for (const productionPlanItemId of reconciliation.updateIds) {
        const item = items.find(
          (candidate) => candidate.productionPlanItemId?.trim() === productionPlanItemId
        )!
        const row = existingById.get(productionPlanItemId)!
        if (row.replenishOfPlanItemId) {
          const newQty = toScaledQty(item.plannedQty, "계획수량")
          if (newQty > (replenishLimit.get(productionPlanItemId) ?? ZERO_QTY)) {
            throw new UserError(`보충생산 수량이 원본의 보충 가능 수량(${formatScaledQty(replenishLimit.get(productionPlanItemId) ?? ZERO_QTY)})을 초과합니다.`, "REPLENISH_OVER_SHORTFALL")
          }
          if (item.allocatedQty != null && toScaledQty(item.allocatedQty, "충당수량") !== newQty) {
            throw new UserError("보충생산 계획은 여유수량을 둘 수 없습니다. 계획수량과 충당수량은 같아야 합니다.", "REPLENISH_NO_EXTRA")
          }
        }
        const itemForQty = row.replenishOfPlanItemId ? { ...item, allocatedQty: item.plannedQty, extraReason: null } : item
        const quantityData = resolveUpdatedQuantities(row, itemForQty, row.replenishOfPlanItemId ? ZERO_QTY : (allocatedByOthers.get(row.salesOrderItemId ?? "") ?? ZERO_QTY))
        await tx.productionPlanItem.update({
          where: { id: productionPlanItemId },
          data: {
            itemId: item.itemId,
            bomId: item.bomId ?? null,
            routingId: item.routingId ?? null,
            ...quantityData,
            note: item.note ?? null,
          },
        })
      }

      for (const itemIndex of reconciliation.createIndexes) {
        const item = items[itemIndex]
        const classified = classifyProduction({ hasOrderLink: false, allocatedQty: item.plannedQty, plannedQty: item.plannedQty })
        await tx.productionPlanItem.create({
          data: {
            planId: id,
            itemId: item.itemId,
            bomId: item.bomId ?? null,
            routingId: item.routingId ?? null,
            plannedQty: formatScaledQty(classified.plannedQty),
            productionKind: classified.kind,
            allocatedQty: formatScaledQty(ZERO_QTY),
            note: item.note ?? null,
            salesOrderItemId: null,
          },
        })
      }

      await tx.productionPlan.update({
        where: { id },
        data: {
          ...headerFields,
          startDate: new Date(startDate),
          endDate: new Date(endDate),
          note: note ?? null,
        },
      })
      await recordAuditLog(tx, {
        tenantId,
        actor: user,
        entityType: "ProductionPlan",
        entityId: id,
        action: "UPDATE",
        beforeData: {
          status: existing.status,
          itemCount: existing.items.length,
        },
        afterData: {
          changes: buildAuditChanges(existing as any, data as any, ["status"]),
          itemCount: items.length,
          reconciliation,
        },
        menuName: "생산계획",
      })
    })
  )

  revalidatePath("/app/mes/production-plan")
}

export async function cancelProductionPlan(id: string, reason: string) {
  const user = await requireResourcePermission("PRODUCTION_PLAN", "UPDATE")
  const result = await withQuantityTransactionRetry(() =>
    prisma.$transaction(async (tx) =>
      cancelProductionPlanForTenant({
        tx,
        planId: id,
        tenantId: user.tenantId,
        actor: user,
        reason,
      })
    )
  )

  revalidatePath("/app/mes/production-plan")
  revalidatePath("/app/mes/sales-orders")
  revalidatePath("/app/mes/sales/order-status")
  return result
}

export async function deletePlan(id: string) {
  const user = await requireResourcePermission("PRODUCTION_PLAN", "DELETE")
  const existing = await prisma.productionPlan.findFirst({
    where: { id, tenantId: user.tenantId },
    select: {
      status: true,
      items: { select: { _count: { select: { workOrders: true } } } },
    },
  })

  if (!existing) {
    throw new Error("생산계획을 찾을 수 없습니다.")
  }

  if (existing.status !== "DRAFT") {
    throw new Error(
      `'${existing.status}' 상태의 생산계획은 삭제할 수 없습니다. DRAFT 상태만 삭제 가능합니다.`
    )
  }

  if (existing.items.some((item) => item._count.workOrders > 0)) {
    throw new Error("연결된 작업지시가 있습니다. 작업지시를 먼저 확인/정리한 후 생산계획을 삭제하세요.")
  }

  await prisma.$transaction(async (tx) => {
    await tx.productionPlanItem.deleteMany({ where: { planId: id } })
    await tx.productionPlan.delete({ where: { id } })
    await recordAuditLog(tx, {
      tenantId: user.tenantId,
      actor: user,
      entityType: "ProductionPlan",
      entityId: id,
      action: "DELETE",
      beforeData: { status: existing.status },
      menuName: "생산계획",
    })
  })

  revalidatePath("/app/mes/production-plan")
}
