"use server"

/**
 * D-05/D-07 수주 기반 MRP: 계산(읽기 전용) · 실행이력 저장 · 발주제안 → 작성중(DRAFT) 구매발주.
 *
 *  - runOrderMrp 는 아무것도 쓰지 않는다(What-if 도 같은 함수에 가상 입력만 넘긴다): 수주·생산계획·작업지시·구매발주·재고·발주제안 데이터를 바꾸지 않는다.
 *  - saveMrpRun 은 그 시점의 입력·결과·발주제안을 MrpRun/MrpRunSuggestion(DB 트리거로 수정·삭제 불가)에 보존한다. requestKey 로 멱등.
 *  - createDraftPurchaseOrdersFromMrpRun: 사용자가 명시적으로 고른 제안만, 공급처별로 작성중(DRAFT) 발주서를 만든다. 자동 확정·자동 전송·자동 발주는 없다(확정은 기존 구매발주 절차).
 *      · 권한: MRP 등록 + 구매발주 등록. · 요청 ID 멱등. · 같은 제안의 남은 수량(제안 - 이미 발주 연결)을 넘을 수 없다.
 *      · 생성 직전에 MRP 를 다시 계산해(DRAFT 발주를 예정입고로 포함) 현재 필요량을 넘는 발주를 거부한다 → 오래된 결과·다른 실행·기존 발주와의 중복 방지.
 *      · 테넌트 단위 직렬화(advisory lock) 안에서 검증과 생성을 한다. 공급처는 해당 품목의 활성 ItemSupplier 만 허용한다.
 */
import { prisma } from "@/lib/db/prisma"
import { requireRole } from "@/lib/auth"
import { requireResourcePermission, requireResourceReadAccess } from "@/lib/auth/role-permissions"
import { actionError, actionOk, type ActionResult } from "@/lib/errors/action-result"
import { UserError } from "@/lib/errors/user-error"
import { recordAuditLog } from "@/lib/audit-log"
import { withUniqueBusinessNumberRetry } from "@/lib/business-numbering"
import { allocatePurchaseOrderNo } from "@/lib/services/purchase-order-number.service"
import { formatScaledQty, toScaledQty } from "@/lib/quantity-scale"
import { addDays, applySupplierTerms, suggestOrderDate } from "@/lib/mrp/purchase-policy"
import { calculateMrp, type MrpMaterialResult, type MrpResult, type MrpWarning } from "@/lib/mrp/mrp-engine"
import { buildMrpInput, type MrpParams, type MrpWhatIf } from "@/lib/mrp/mrp-adapter.server"
import { kstDateString, isDateOnly } from "@/lib/instruments/due-status"
import { revalidatePath } from "next/cache"
import type { Prisma } from "@prisma/client"

export type MrpSuggestionView = {
  itemId: string
  itemCode: string
  itemName: string
  uom: string
  requiredQty: number
  shortageQty: number
  safetyTopUp: number
  suggestedQty: number
  firstShortageOn: string | null
  supplierId: string | null
  supplierName: string | null
  leadTimeDays: number | null
  suggestedOrderOn: string | null
  orderDateLate: boolean
  moqApplied: boolean
  multipleApplied: boolean
  needsReview: boolean
  reviewReason: string | null
  candidates: Array<{ supplierId: string; supplierName: string; isDefault: boolean; leadTimeDays: number | null }>
}
export type MrpRunView = {
  asOf: string
  params: MrpParams
  summary: MrpResult["summary"]
  materials: MrpMaterialResult[]
  warnings: MrpWarning[]
  semiNetting: MrpResult["semiNetting"]
  suggestions: MrpSuggestionView[]
}

const sanitizeParams = (p: MrpParams | undefined): MrpParams => {
  const to = p?.to ?? null
  if (to !== null && !isDateOnly(to)) throw new UserError("조회 기간 종료일은 YYYY-MM-DD 형식으로 입력해 주세요.")
  return { to, includeDraftReceipts: p?.includeDraftReceipts === true, netSemiFinished: p?.netSemiFinished !== false }
}

/** 부족 자재별 발주제안(공급처·구매조건·권장 발주일). 공급처가 없거나 모호하면 임의로 정하지 않고 확인 필요로 표시한다. */
async function buildSuggestions(tenantId: string, materials: MrpMaterialResult[], asOf: string): Promise<MrpSuggestionView[]> {
  const short = materials.filter((m) => m.netRequirement > 0)
  if (short.length === 0) return []
  const links = await prisma.itemSupplier.findMany({ where: { tenantId, itemId: { in: short.map((m) => m.itemId) }, isActive: true }, include: { supplier: { select: { name: true } } }, orderBy: [{ isDefault: "desc" }, { priority: "asc" }] })
  return short.map((m) => {
    const cands = links.filter((l) => l.itemId === m.itemId)
    const defaults = cands.filter((c) => c.isDefault)
    const chosen = defaults.length === 1 ? defaults[0] : defaults.length === 0 && cands.length === 1 ? cands[0] : null
    let review: string | null = null
    if (cands.length === 0) review = "활성 공급처가 없습니다. 품목 공급처를 등록해 주세요."
    else if (!chosen) review = "기본 공급처가 없고 후보가 여러 개입니다. 공급처를 직접 선택해 주세요."
    const terms = chosen ? applySupplierTerms(m.netRequirement, { moq: chosen.moq === null ? null : Number(chosen.moq), orderMultiple: chosen.orderMultiple === null ? null : Number(chosen.orderMultiple) }) : null
    if (terms && !terms.ok) review = "공급처 구매조건(최소발주수량·배수) 값이 올바르지 않습니다."
    const lead = chosen?.leadTimeDays ?? null
    const od = suggestOrderDate(m.firstShortageDate, lead, asOf)
    return {
      itemId: m.itemId, itemCode: m.itemCode, itemName: m.itemName, uom: m.uom,
      requiredQty: m.grossRequirement, shortageQty: m.shortage, safetyTopUp: m.safetyTopUp,
      suggestedQty: terms && terms.ok ? terms.qty : m.netRequirement,
      firstShortageOn: m.firstShortageDate, supplierId: chosen?.supplierId ?? null, supplierName: chosen?.supplier.name ?? null,
      leadTimeDays: lead, suggestedOrderOn: od.orderDate, orderDateLate: od.late,
      moqApplied: !!(terms && terms.ok && terms.moqApplied), multipleApplied: !!(terms && terms.ok && terms.multipleApplied),
      needsReview: review !== null, reviewReason: review,
      candidates: cands.map((c) => ({ supplierId: c.supplierId, supplierName: c.supplier.name, isDefault: c.isDefault, leadTimeDays: c.leadTimeDays })),
    }
  })
}

async function compute(tenantId: string, params: MrpParams, whatIf?: MrpWhatIf) {
  const build = await buildMrpInput(tenantId, params, whatIf)
  const result = calculateMrp(build.input)
  const suggestions = await buildSuggestions(tenantId, result.materials, build.asOf)
  return { build, result, suggestions }
}

/** MRP 계산(읽기 전용). whatIf 로 가상 수주·재고 가정을 넣어도 업무 데이터는 바뀌지 않는다. */
export async function runOrderMrp(input: { params?: MrpParams; whatIf?: MrpWhatIf } = {}): Promise<ActionResult<MrpRunView>> {
  try {
    const user = await requireResourceReadAccess("MRP")
    const params = sanitizeParams(input.params)
    for (const d of input.whatIf?.extraDemands ?? []) {
      if (!(d.qty > 0) || (d.dueDate !== null && !isDateOnly(d.dueDate))) throw new UserError("가상 수주의 수량·납기일이 올바르지 않습니다.")
    }
    const { build, result, suggestions } = await compute(user.tenantId, params, input.whatIf)
    return actionOk({ asOf: build.asOf, params, summary: result.summary, materials: result.materials, warnings: result.warnings, semiNetting: result.semiNetting, suggestions })
  } catch (e) {
    return actionError(e, "MRP 를 계산하지 못했습니다. 잠시 후 다시 시도해 주세요.", "runOrderMrp")
  }
}

const mapToJson = (m: Map<string, unknown>) => Array.from(m.entries())

/** 실행이력 저장: 입력(수요·재고·예정입고·BOM)과 결과·발주제안을 불변 스냅샷으로 보존한다. */
export async function saveMrpRun(input: { requestKey: string; params?: MrpParams }): Promise<ActionResult<{ runId: string; duplicate: boolean }>> {
  try {
    await requireResourcePermission("MRP", "CREATE")
    const actor = await requireRole("OPERATOR")
    const requestKey = (input.requestKey ?? "").trim()
    if (!/^[A-Za-z0-9_-]{8,128}$/.test(requestKey)) throw new UserError("요청 식별자가 올바르지 않습니다. 화면을 새로고침한 뒤 다시 시도해 주세요.")
    const params = sanitizeParams(input.params)
    const existing = await prisma.mrpRun.findUnique({ where: { tenantId_requestKey: { tenantId: actor.tenantId, requestKey } }, select: { id: true } })
    if (existing) return actionOk({ runId: existing.id, duplicate: true })
    const { build, result, suggestions } = await compute(actor.tenantId, params)
    const run = await prisma.$transaction(async (tx) => {
      const created = await tx.mrpRun.create({
        data: {
          tenantId: actor.tenantId, requestKey, runType: "ORDER_MRP", params: params as Prisma.InputJsonValue,
          inputSnapshot: { asOf: build.asOf, demands: build.input.demands, openMaterialNeeds: build.input.openMaterialNeeds, stock: mapToJson(build.input.stock), scheduledReceipts: build.input.scheduledReceipts, boms: mapToJson(build.input.boms), items: mapToJson(build.input.items) } as unknown as Prisma.InputJsonValue,
          resultSnapshot: { summary: result.summary, materials: result.materials, warnings: result.warnings, semiNetting: result.semiNetting, excludedDemandIds: result.excludedDemandIds } as unknown as Prisma.InputJsonValue,
          demandCount: result.summary.demands, materialCount: result.summary.materials, shortMaterialCount: result.summary.materialsShort, warningCount: result.warnings.length,
          createdById: actor.profileId, createdByName: actor.name,
        },
      })
      if (suggestions.length > 0) {
        await tx.mrpRunSuggestion.createMany({
          data: suggestions.map((s) => ({
            runId: created.id, itemId: s.itemId, supplierId: s.supplierId, requiredQty: s.requiredQty, shortageQty: s.shortageQty, safetyTopUp: s.safetyTopUp, suggestedQty: s.suggestedQty,
            firstShortageOn: s.firstShortageOn ? new Date(`${s.firstShortageOn}T00:00:00.000Z`) : null, leadTimeDays: s.leadTimeDays,
            suggestedOrderOn: s.suggestedOrderOn ? new Date(`${s.suggestedOrderOn}T00:00:00.000Z`) : null, needsReview: s.needsReview, reviewReason: s.reviewReason,
          })),
        })
      }
      await recordAuditLog(tx, { tenantId: actor.tenantId, actor, entityType: "MrpRun", entityId: created.id, action: "CREATE", menuName: "MRP", afterData: { requestKey, params, demands: result.summary.demands, shortMaterials: result.summary.materialsShort } })
      return created
    })
    revalidatePath("/app/mes/mrp")
    return actionOk({ runId: run.id, duplicate: false })
  } catch (e) {
    return actionError(e, "MRP 실행이력을 저장하지 못했습니다. 잠시 후 다시 시도해 주세요.", "saveMrpRun")
  }
}

export type MrpRunListRow = { id: string; createdAt: string; createdByName: string | null; params: MrpParams; demandCount: number; materialCount: number; shortMaterialCount: number; warningCount: number }
export async function listMrpRuns(): Promise<MrpRunListRow[]> {
  const user = await requireResourceReadAccess("MRP")
  const rows = await prisma.mrpRun.findMany({ where: { tenantId: user.tenantId }, orderBy: { createdAt: "desc" }, take: 100, select: { id: true, createdAt: true, createdByName: true, params: true, demandCount: true, materialCount: true, shortMaterialCount: true, warningCount: true } })
  return rows.map((r) => ({ ...r, createdAt: r.createdAt.toISOString(), params: r.params as MrpParams }))
}

export type MrpRunDetail = MrpRunListRow & {
  suggestions: Array<{ id: string; itemId: string; itemCode: string; itemName: string; uom: string; supplierId: string | null; suggestedQty: number; orderedQty: number; remainingQty: number; shortageQty: number; safetyTopUp: number; firstShortageOn: string | null; suggestedOrderOn: string | null; leadTimeDays: number | null; needsReview: boolean; reviewReason: string | null }>
  purchaseOrders: Array<{ id: string; orderNo: string; status: string }>
}
export async function getMrpRunDetail(runId: string): Promise<MrpRunDetail | null> {
  const user = await requireResourceReadAccess("MRP")
  const run = await prisma.mrpRun.findFirst({ where: { id: runId, tenantId: user.tenantId }, include: { suggestions: { include: { item: { select: { code: true, name: true, uom: true } }, purchases: { select: { qty: true, purchaseOrderId: true } } }, orderBy: { item: { code: "asc" } } } } })
  if (!run) return null
  const poIds = Array.from(new Set(run.suggestions.flatMap((s) => s.purchases.map((p) => p.purchaseOrderId))))
  const pos = poIds.length === 0 ? [] : await prisma.purchaseOrder.findMany({ where: { id: { in: poIds }, tenantId: user.tenantId }, select: { id: true, orderNo: true, status: true } })
  return {
    id: run.id, createdAt: run.createdAt.toISOString(), createdByName: run.createdByName, params: run.params as MrpParams, demandCount: run.demandCount, materialCount: run.materialCount, shortMaterialCount: run.shortMaterialCount, warningCount: run.warningCount,
    suggestions: run.suggestions.map((s) => {
      const ordered = s.purchases.reduce((sum, p) => sum + toScaledQty(p.qty), BigInt(0))
      const remaining = toScaledQty(s.suggestedQty) - ordered
      return {
        id: s.id, itemId: s.itemId, itemCode: s.item.code, itemName: s.item.name, uom: s.item.uom, supplierId: s.supplierId, suggestedQty: Number(s.suggestedQty), orderedQty: Number(formatScaledQty(ordered)), remainingQty: Number(formatScaledQty(remaining > BigInt(0) ? remaining : BigInt(0))),
        shortageQty: Number(s.shortageQty), safetyTopUp: Number(s.safetyTopUp), firstShortageOn: s.firstShortageOn ? s.firstShortageOn.toISOString().slice(0, 10) : null, suggestedOrderOn: s.suggestedOrderOn ? s.suggestedOrderOn.toISOString().slice(0, 10) : null,
        leadTimeDays: s.leadTimeDays, needsReview: s.needsReview, reviewReason: s.reviewReason,
      }
    }),
    purchaseOrders: pos,
  }
}

export type MrpPurchaseSelection = { suggestionId: string; qty: number | string; supplierId: string }
export type CreateMrpPurchaseResult = { replayed: boolean; purchaseOrders: Array<{ id: string; orderNo: string; supplierId: string; itemCount: number }> }

export async function createDraftPurchaseOrdersFromMrpRun(input: { runId: string; requestId: string; siteId: string; selections: MrpPurchaseSelection[] }): Promise<ActionResult<CreateMrpPurchaseResult>> {
  try {
    await requireResourcePermission("MRP", "CREATE")
    await requireResourcePermission("PURCHASE_ORDER", "CREATE")
    const actor = await requireRole("OPERATOR")
    const tenantId = actor.tenantId
    const requestId = (input.requestId ?? "").trim()
    if (!/^[A-Za-z0-9_-]{8,128}$/.test(requestId)) throw new UserError("요청 식별자가 올바르지 않습니다. 화면을 새로고침한 뒤 다시 시도해 주세요.")
    if (!input.selections || input.selections.length === 0) throw new UserError("발주할 제안을 선택해 주세요.")
    const seen = new Set<string>()
    for (const s of input.selections) {
      if (seen.has(s.suggestionId)) throw new UserError("같은 제안이 중복 선택되었습니다.")
      seen.add(s.suggestionId)
    }
    // 같은 요청 ID 의 재전송: 이미 만든 발주를 그대로 돌려준다(새로 만들지 않음)
    const replay = async () => {
      const rows = await prisma.mrpRunPurchase.findMany({ where: { tenantId, requestId }, include: { purchaseOrder: { select: { id: true, orderNo: true, supplierId: true, items: { select: { id: true } } } } } })
      if (rows.length === 0) return null
      const byPo = new Map(rows.map((r) => [r.purchaseOrderId, r.purchaseOrder]))
      return { replayed: true, purchaseOrders: Array.from(byPo.values()).map((p) => ({ id: p.id, orderNo: p.orderNo, supplierId: p.supplierId, itemCount: p.items.length })) }
    }
    const earlier = await replay()
    if (earlier) return actionOk(earlier)

    const site = await prisma.site.findFirst({ where: { id: input.siteId, tenantId }, select: { id: true } })
    if (!site) throw new UserError("사업장을 찾을 수 없습니다.")

    const created = await withUniqueBusinessNumberRetry(async () => prisma.$transaction(async (tx) => {
      // 테넌트 단위 직렬화: 검증과 생성이 다른 MRP 발주 요청과 겹치지 않는다
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`MRP-PO|${tenantId}`}))`
      const again = await tx.mrpRunPurchase.findFirst({ where: { tenantId, requestId }, select: { id: true } })
      if (again) return null // 다른 요청이 같은 ID 로 먼저 만들었다 → 밖에서 replay 로 돌려준다

      const run = await tx.mrpRun.findFirst({ where: { id: input.runId, tenantId } })
      if (!run) throw new UserError("MRP 실행이력을 찾을 수 없습니다.")
      const suggestions = await tx.mrpRunSuggestion.findMany({ where: { id: { in: input.selections.map((s) => s.suggestionId) }, runId: run.id }, include: { item: { select: { code: true, name: true } }, purchases: { select: { qty: true } } } })
      if (suggestions.length !== input.selections.length) throw new UserError("선택한 제안이 이 MRP 실행에 없습니다.")

      // 1) 제안 잔여 수량(제안 - 이미 발주 연결) 검증
      type Line = { sug: (typeof suggestions)[number]; qty: bigint; supplierId: string }
      const lines: Line[] = []
      for (const sel of input.selections) {
        const sug = suggestions.find((x) => x.id === sel.suggestionId)!
        let qty: bigint
        try { qty = toScaledQty(sel.qty, "발주수량") } catch (e) { throw new UserError(e instanceof Error ? e.message : "발주수량이 올바르지 않습니다.") }
        if (qty <= BigInt(0)) throw new UserError(`${sug.item.code}: 발주수량은 0보다 커야 합니다.`)
        const remaining = toScaledQty(sug.suggestedQty) - sug.purchases.reduce((s, p) => s + toScaledQty(p.qty), BigInt(0))
        if (qty > remaining) throw new UserError(`${sug.item.code}: 이 제안의 남은 수량(${formatScaledQty(remaining > BigInt(0) ? remaining : BigInt(0))})을 넘을 수 없습니다. 이미 발주된 수량이 있습니다.`)
        lines.push({ sug, qty, supplierId: sel.supplierId })
      }

      // 2) 공급처 검증: 해당 품목의 활성 ItemSupplier 만 허용(임의 발주 금지)
      const supplierLinks = await tx.itemSupplier.findMany({ where: { tenantId, isActive: true, OR: lines.map((l) => ({ itemId: l.sug.itemId, supplierId: l.supplierId })) } })
      for (const l of lines) {
        if (!supplierLinks.some((x) => x.itemId === l.sug.itemId && x.supplierId === l.supplierId)) throw new UserError(`${l.sug.item.code}: 선택한 공급처가 이 품목의 활성 공급처가 아닙니다.`)
      }

      // 3) 오래된 결과 방지: 지금 다시 계산(작성중 발주 포함)한 필요량을 넘는 발주는 거부 → 다시 계산하도록 안내
      const params = (run.params ?? {}) as MrpParams
      const fresh = calculateMrp((await buildMrpInput(tenantId, { ...params, includeDraftReceipts: true })).input)
      const needByItem = new Map(fresh.materials.map((m) => [m.itemId, toScaledQty(m.netRequirement)]))
      const requestedByItem = new Map<string, bigint>()
      for (const l of lines) requestedByItem.set(l.sug.itemId, (requestedByItem.get(l.sug.itemId) ?? BigInt(0)) + l.qty)
      for (const [itemId, qty] of Array.from(requestedByItem.entries())) {
        // 허용 상한 = 현재 필요량에 같은 공급처의 구매조건(최소발주수량·배수)을 적용한 수량(제안수량이 올림된 값이므로 그 값까지는 허용)
        const needRaw = needByItem.get(itemId) ?? BigInt(0)
        const firstLine = lines.find((l) => l.sug.itemId === itemId)!
        const link = supplierLinks.find((x) => x.itemId === itemId && x.supplierId === firstLine.supplierId)
        const termed = link && needRaw > BigInt(0) ? applySupplierTerms(Number(formatScaledQty(needRaw)), { moq: link.moq === null ? null : Number(link.moq), orderMultiple: link.orderMultiple === null ? null : Number(link.orderMultiple) }) : null
        const need = termed && termed.ok ? toScaledQty(termed.qty) : needRaw
        if (qty > need) {
          const code = lines.find((l) => l.sug.itemId === itemId)!.sug.item.code
          throw new UserError(`${code}: 현재 기준 필요량(${formatScaledQty(need)})을 넘는 발주입니다. 재고·기존 발주·수요가 바뀌었으니 MRP 를 다시 실행해 주세요.`)
        }
      }

      // 4) 공급처별 작성중 발주서 생성(한 트랜잭션: 하나라도 실패하면 전부 롤백)
      const asOf = kstDateString()
      const bySupplier = new Map<string, Line[]>()
      for (const l of lines) bySupplier.set(l.supplierId, [...(bySupplier.get(l.supplierId) ?? []), l])
      const out: CreateMrpPurchaseResult["purchaseOrders"] = []
      for (const [supplierId, group] of Array.from(bySupplier.entries())) {
        const orderNo = await allocatePurchaseOrderNo(tx, tenantId)
        const needDates = group.map((g) => g.sug.firstShortageOn?.toISOString().slice(0, 10) ?? asOf).sort()
        const expected = needDates[0] < asOf ? asOf : needDates[0]
        const prices = await tx.itemPrice.findMany({ where: { tenantId, partnerId: supplierId, priceType: "PURCHASE", itemId: { in: group.map((g) => g.sug.itemId) }, effectiveFrom: { lte: new Date() }, OR: [{ effectiveTo: null }, { effectiveTo: { gte: new Date() } }] }, orderBy: { effectiveFrom: "desc" } })
        const stocks = await tx.inventoryBalance.groupBy({ by: ["itemId"], where: { tenantId, itemId: { in: group.map((g) => g.sug.itemId) } }, _sum: { qtyOnHand: true } })
        const po = await tx.purchaseOrder.create({
          data: {
            tenantId, siteId: site.id, supplierId, orderNo, orderDate: new Date(`${asOf}T00:00:00.000Z`), expectedDate: new Date(`${expected}T00:00:00.000Z`), status: "DRAFT",
            note: `[MRP 제안] 실행 ${run.id.slice(-8)} · 작성중 — 내용 확인 후 기존 절차로 확정`,
            items: { create: group.map((g) => ({ itemId: g.sug.itemId, qty: formatScaledQty(g.qty), unitPrice: prices.find((p) => p.itemId === g.sug.itemId)?.unitPrice ?? 0, stockAtOrder: stocks.find((s) => s.itemId === g.sug.itemId)?._sum.qtyOnHand ?? 0, note: prices.some((p) => p.itemId === g.sug.itemId) ? null : "구매단가 미등록(0) — 확인 필요" })) },
          },
          include: { items: { select: { id: true } } },
        })
        for (const g of group) await tx.mrpRunPurchase.create({ data: { tenantId, suggestionId: g.sug.id, purchaseOrderId: po.id, qty: formatScaledQty(g.qty), requestId, createdByName: actor.name } })
        await recordAuditLog(tx, { tenantId, actor, entityType: "PurchaseOrder", entityId: po.id, action: "CREATE", menuName: "발주관리", afterData: { orderNo, source: "MRP", mrpRunId: run.id, supplierId, status: "DRAFT", items: group.map((g) => ({ itemId: g.sug.itemId, qty: formatScaledQty(g.qty) })) } })
        out.push({ id: po.id, orderNo, supplierId, itemCount: po.items.length })
      }
      return { replayed: false, purchaseOrders: out }
    }, { maxWait: 15000, timeout: 60000 }), { fields: ["tenantId", "orderNo"], message: "발주번호 생성 중 중복이 반복되었습니다. 다시 시도해 주세요." })

    const final = created ?? (await replay())
    if (!final) throw new UserError("발주서를 만들지 못했습니다. 잠시 후 다시 시도해 주세요.")
    revalidatePath("/app/mes/purchase-orders")
    revalidatePath("/app/mes/mrp")
    return actionOk(final)
  } catch (e) {
    return actionError(e, "작성중 발주서를 만들지 못했습니다. 잠시 후 다시 시도해 주세요.", "createDraftPurchaseOrdersFromMrpRun")
  }
}

void addDays
