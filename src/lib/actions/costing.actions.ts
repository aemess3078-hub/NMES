"use server"

import { getErrorMessage } from "@/lib/utils"
import { prisma } from "@/lib/db/prisma"
import { getTenantId } from "@/lib/auth"
import {
  calculateStandardCost,
  calculateActualCost,
  getCostHistory,
  getCostComparison,
  type CostComparison,
  type CostHistoryItem,
  type CostResult,
} from "@/lib/services/costing.service"
import { requireLogin, requireResourcePermission, requireResourceReadAccess } from "@/lib/auth/role-permissions"

export async function getItemsForCosting() {
  await requireResourceReadAccess("COSTING")
  const tenantId = await getTenantId()
  return prisma.item.findMany({
    where: {
      tenantId,
      itemType: { in: ["FINISHED", "SEMI_FINISHED"] },
      status: "ACTIVE",
    },
    select: { id: true, code: true, name: true, itemType: true },
    orderBy: { name: "asc" },
  })
}

export async function getBomsForItem(itemId: string) {
  await requireLogin()
  return prisma.bOM.findMany({
    where: { itemId },
    select: { id: true, version: true, status: true, isDefault: true },
    orderBy: { version: "desc" },
  })
}

export async function getWorkOrdersForItem(itemId: string) {
  await requireResourceReadAccess("COSTING")
  return prisma.workOrder.findMany({
    where: { itemId, status: "COMPLETED" },
    select: { id: true, orderNo: true, createdAt: true },
    orderBy: { createdAt: "desc" },
    take: 20,
  })
}

export async function runStandardCost(
  itemId: string,
  bomId: string
): Promise<{ success: boolean; result?: CostResult; error?: string }> {
  await requireResourcePermission("COSTING", "CREATE")
  try {
    const tenantId = await getTenantId()
    const result = await calculateStandardCost(itemId, bomId, tenantId)
    return { success: true, result }
  } catch (e) {
    return { success: false, error: getErrorMessage(e) }
  }
}

export async function runActualCost(
  itemId: string,
  workOrderId: string
): Promise<{ success: boolean; result?: CostResult; error?: string }> {
  await requireResourcePermission("COSTING", "CREATE")
  try {
    const tenantId = await getTenantId()
    const result = await calculateActualCost(itemId, workOrderId, tenantId)
    return { success: true, result }
  } catch (e) {
    return { success: false, error: getErrorMessage(e) }
  }
}

export async function fetchCostComparison(itemId: string): Promise<CostComparison> {
  await requireResourceReadAccess("COSTING")
  const tenantId = await getTenantId()
  return getCostComparison(tenantId, itemId)
}

export async function fetchCostHistory(itemId: string): Promise<CostHistoryItem[]> {
  await requireResourceReadAccess("COSTING")
  const tenantId = await getTenantId()
  return getCostHistory(tenantId, itemId)
}
