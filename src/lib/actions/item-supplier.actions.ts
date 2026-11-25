"use server"

/**
 * D-06 품목별 공급처(ItemSupplier) · 안전재고.
 *  - 품목 하나에 여러 공급처를 연결하고, 활성 기본 공급처는 품목당 하나만 둘 수 있다(서버 트랜잭션 잠금 + DB 부분 유니크 인덱스 이중 보호).
 *  - 구매단가는 기존 ItemPrice(구매단가)를 그대로 쓴다. 여기서 단가를 복제 저장하지 않으며 기존 공급처·단가 데이터를 변환하지 않는다.
 *  - 안전재고는 Decimal(18,6), 음수 불가, 미설정 0.
 *  - 권한: 품목 기준정보(ITEM) 등록·수정 권한.
 */
import { prisma } from "@/lib/db/prisma"
import { requireRole } from "@/lib/auth"
import { requireResourcePermission, requireResourceReadAccess } from "@/lib/auth/role-permissions"
import { actionError, actionOk, type ActionResult } from "@/lib/errors/action-result"
import { UserError } from "@/lib/errors/user-error"
import { recordAuditLog } from "@/lib/audit-log"
import { formatScaledQty, toScaledQty } from "@/lib/quantity-scale"
import { revalidatePath } from "next/cache"

export type ItemSupplierRow = {
  id: string
  supplierId: string
  supplierCode: string
  supplierName: string
  isDefault: boolean
  isActive: boolean
  priority: number
  leadTimeDays: number | null
  moq: number | null
  orderMultiple: number | null
}
export type ItemSupplierInput = {
  itemId: string
  supplierId: string
  isDefault?: boolean
  isActive?: boolean
  priority?: number
  leadTimeDays?: number | string | null
  moq?: number | string | null
  orderMultiple?: number | string | null
}

function positiveQtyOrNull(v: unknown, label: string): string | null {
  if (v === null || v === undefined || String(v).trim() === "") return null
  let scaled: bigint
  try { scaled = toScaledQty(v, label) } catch (e) { throw new UserError(e instanceof Error ? e.message : `${label}이(가) 올바르지 않습니다.`) }
  if (scaled <= BigInt(0)) throw new UserError(`${label}은(는) 0보다 커야 합니다.`)
  return formatScaledQty(scaled)
}

export async function listItemSuppliers(itemId: string): Promise<ItemSupplierRow[]> {
  const user = await requireResourceReadAccess("ITEM")
  const rows = await prisma.itemSupplier.findMany({ where: { tenantId: user.tenantId, itemId }, include: { supplier: { select: { code: true, name: true } } }, orderBy: [{ isActive: "desc" }, { isDefault: "desc" }, { priority: "asc" }] })
  return rows.map((r) => ({ id: r.id, supplierId: r.supplierId, supplierCode: r.supplier.code, supplierName: r.supplier.name, isDefault: r.isDefault, isActive: r.isActive, priority: r.priority, leadTimeDays: r.leadTimeDays, moq: r.moq === null ? null : Number(r.moq), orderMultiple: r.orderMultiple === null ? null : Number(r.orderMultiple) }))
}

export async function saveItemSupplier(input: ItemSupplierInput): Promise<ActionResult<{ id: string }>> {
  try {
    await requireResourcePermission("ITEM", "UPDATE")
    const actor = await requireRole("MANAGER")
    const tenantId = actor.tenantId
    const moq = positiveQtyOrNull(input.moq, "최소발주수량")
    const orderMultiple = positiveQtyOrNull(input.orderMultiple, "발주배수")
    let leadTimeDays: number | null = null
    if (input.leadTimeDays !== null && input.leadTimeDays !== undefined && String(input.leadTimeDays).trim() !== "") {
      leadTimeDays = Number(input.leadTimeDays)
      if (!Number.isInteger(leadTimeDays) || leadTimeDays < 0 || leadTimeDays > 3650) throw new UserError("조달기간은 0 이상의 정수(일)로 입력해 주세요.")
    }
    const priority = input.priority === undefined ? 100 : Number(input.priority)
    if (!Number.isInteger(priority) || priority < 0 || priority > 100000) throw new UserError("우선순위는 0 이상의 정수로 입력해 주세요.")
    const isActive = input.isActive ?? true
    const isDefault = (input.isDefault ?? false) && isActive
    if ((input.isDefault ?? false) && !isActive) throw new UserError("사용하지 않는 공급처는 기본 공급처로 지정할 수 없습니다.")

    const saved = await prisma.$transaction(async (tx) => {
      const item = await tx.item.findFirst({ where: { id: input.itemId, tenantId }, select: { id: true, code: true } })
      if (!item) throw new UserError("품목을 찾을 수 없습니다.")
      const supplier = await tx.businessPartner.findFirst({ where: { id: input.supplierId, tenantId }, select: { id: true, code: true, partnerType: true } })
      if (!supplier || !["SUPPLIER", "BOTH"].includes(supplier.partnerType)) throw new UserError("공급처를 찾을 수 없습니다.")
      // 같은 품목의 기본 공급처 지정은 직렬화한다
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`ITEM-SUPPLIER|${tenantId}|${item.id}`}))`
      const existing = await tx.itemSupplier.findUnique({ where: { tenantId_itemId_supplierId: { tenantId, itemId: item.id, supplierId: supplier.id } } })
      if (isDefault) {
        // 새 기본 공급처를 지정하면 이전 기본은 해제된다(활성 기본은 항상 하나)
        await tx.itemSupplier.updateMany({ where: { tenantId, itemId: item.id, isDefault: true, NOT: { supplierId: supplier.id } }, data: { isDefault: false } })
      }
      const data = { isDefault, isActive, priority, leadTimeDays, moq, orderMultiple }
      const row = existing
        ? await tx.itemSupplier.update({ where: { id: existing.id }, data })
        : await tx.itemSupplier.create({ data: { tenantId, itemId: item.id, supplierId: supplier.id, ...data } })
      await recordAuditLog(tx, { tenantId, actor, entityType: "ItemSupplier", entityId: row.id, action: existing ? "UPDATE" : "CREATE", menuName: "품목 공급처", beforeData: existing ? { isDefault: existing.isDefault, isActive: existing.isActive, leadTimeDays: existing.leadTimeDays } : undefined, afterData: { itemCode: item.code, supplierCode: supplier.code, ...data } })
      return row
    })
    revalidatePath("/app/mes/mrp")
    return actionOk({ id: saved.id })
  } catch (e) {
    return actionError(e, "품목 공급처를 저장하지 못했습니다. 잠시 후 다시 시도해 주세요.", "saveItemSupplier")
  }
}

export async function setItemSafetyStock(itemId: string, qty: number | string): Promise<ActionResult<{ safetyStock: string }>> {
  try {
    await requireResourcePermission("ITEM", "UPDATE")
    const actor = await requireRole("MANAGER")
    let scaled: bigint
    try { scaled = toScaledQty(qty, "안전재고") } catch (e) { throw new UserError(e instanceof Error ? e.message : "안전재고가 올바르지 않습니다.") }
    if (scaled < BigInt(0)) throw new UserError("안전재고는 0 이상이어야 합니다.")
    const value = formatScaledQty(scaled)
    await prisma.$transaction(async (tx) => {
      const item = await tx.item.findFirst({ where: { id: itemId, tenantId: actor.tenantId }, select: { id: true, code: true, safetyStock: true } })
      if (!item) throw new UserError("품목을 찾을 수 없습니다.")
      await tx.item.update({ where: { id: item.id }, data: { safetyStock: value } })
      await recordAuditLog(tx, { tenantId: actor.tenantId, actor, entityType: "Item", entityId: item.id, action: "UPDATE", menuName: "품목정보", beforeData: { safetyStock: String(item.safetyStock) }, afterData: { itemCode: item.code, safetyStock: value } })
    })
    revalidatePath("/app/mes/mrp")
    return actionOk({ safetyStock: value })
  } catch (e) {
    return actionError(e, "안전재고를 저장하지 못했습니다. 잠시 후 다시 시도해 주세요.", "setItemSafetyStock")
  }
}
