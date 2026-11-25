/**
 * 수주 기반 MRP 계산 엔진 (순수 함수). DB·Prisma·환경변수·현재 시각·난수·네트워크를 쓰지 않는다 — 같은 입력은 항상 같은 결과(결정적).
 * 대원정밀 NORMAL 엔진의 업무 규칙을 NMES 데이터 모델에 맞춰 새로 작성했다(고객 전용 EXCEL_COMPAT 모드는 없다).
 *
 * 계산 기준 (문서 37번에 같은 내용을 적는다)
 *  1) 수요 정렬: 납기일 오름차순(납기 없음은 맨 뒤) → 수주번호 → 품목 ID. 같은 재고·예정입고를 납기가 빠른 수요부터 차례로 배분한다.
 *  2) 완제품(최상위) 수요 = 미출하 수량(수주수량 - 출하수량) 에서 이미 진행 중인 작업지시의 남은 생산량(coveredQty)을 뺀 값.
 *     → 같은 수요를 수주와 작업지시에서 두 번 세지 않는다. 그 값에서 다시 완제품 가용재고를 납기순으로 차감한다(재고생산·여유생산·보충생산으로 이미 만들어 둔 재고).
 *  3) 진행 중 작업지시의 자재 소요는 "계획수량 기준 BOM 소요 - 이미 출고한 수량"(미투입분)만 수요로 넣는다 → 이미 출고된 자재를 다시 부족으로 세지 않는다.
 *  4) BOM 전개: 다단계. 소요량 = 상위 수량 × 단위소요량 × (1 + 손실률). 자체 생산 반제품(MAKE)은 반제품 가용재고를 먼저 차감(Netting)하고 부족분만 하위 전개한다.
 *     구매 반제품·원자재(PURCHASE)는 자재 소요로 모은다. 순환 참조·전개 깊이 초과·BOM 없음·잘못된 수량은 **경고와 함께 제외**하며 0 으로 조용히 계산하지 않는다.
 *  5) 재고 배분: 가용재고(보류·격리·유효기간 지난 LOT 제외 — 어댑터가 계산) → 예정입고(납기일 이전 입고예정일만 해당 수요를 충당) 순서.
 *     예정입고 중 납기보다 늦은 것·입고일 미정인 것은 그 수요의 결품을 가리지 않는다(별도 합계로 표시).
 *  6) 안전재고는 자재별로 한 번만 반영한다: 계산 후 남는 재고(+모든 예정입고) 가 안전재고보다 모자란 만큼을 발주제안수량에 더한다.
 *  7) What-if 는 입력을 가상으로 바꿔 이 함수를 다시 호출할 뿐 어떤 데이터도 쓰지 않는다.
 */

export const MRP_MAX_BOM_DEPTH = 10
const SCALE = 1e6
const round6 = (n: number) => Math.round(n * SCALE) / SCALE

export type MrpItemInfo = {
  code: string
  name: string
  uom: string
  /** 자체 생산(MAKE: 기본 BOM 으로 전개) / 구매·원자재(PURCHASE: 자재 소요로 집계) */
  procurement: "MAKE" | "PURCHASE"
  safetyStock: number
}
export type MrpBomLine = { componentItemId: string; qtyPer: number; scrapRate: number }
/** MAKE 품목의 BOM 상태. OK 가 아니면 그 품목을 전개할 수 없으므로 경고 후 제외한다. */
export type MrpBomEntry = { status: "OK"; lines: MrpBomLine[] } | { status: "MISSING" | "MULTIPLE_DEFAULT" | "INACTIVE" | "INVALID"; lines: [] }

export type MrpDemandInput = {
  demandId: string
  orderNo: string
  itemId: string
  /** YYYY-MM-DD, 없으면 null(맨 뒤) */
  dueDate: string | null
  /** 미출하 수량 */
  remainingQty: number
  /** 이미 진행 중인 작업지시가 앞으로 채울 수량(남은 생산량). remainingQty 에서 차감한다. */
  coveredQty: number
}
/** 진행 중 작업지시의 미투입 자재 수요(계획 BOM 소요 - 기출고). 이미 계산된 값이므로 전개하지 않고 자재 소요로 넣는다. */
export type MrpOpenMaterialNeed = { needId: string; workOrderNo: string; itemId: string; dueDate: string | null; qty: number }
export type MrpScheduledReceiptInput = { receiptId: string; orderNo: string; itemId: string; expectedDate: string | null; qty: number; confirmed: boolean }

export type MrpInput = {
  items: Map<string, MrpItemInfo>
  boms: Map<string, MrpBomEntry>
  demands: MrpDemandInput[]
  openMaterialNeeds: MrpOpenMaterialNeed[]
  /** 품목별 가용재고(어댑터가 보류·격리·만료 제외 후 합산) */
  stock: Map<string, number>
  scheduledReceipts: MrpScheduledReceiptInput[]
  /** 확정되지 않은(DRAFT) 발주를 예정입고로 쓸지 */
  includeDraftReceipts?: boolean
  /** 이 날짜까지의 수요만 계산(YYYY-MM-DD). null 이면 전체 */
  to?: string | null
  netSemiFinished?: boolean
  maxBomDepth?: number
}

export type MrpWarningCode = "BOM_MISSING" | "BOM_MULTIPLE_DEFAULT" | "BOM_INACTIVE" | "BOM_INVALID" | "BOM_CYCLE" | "BOM_DEPTH" | "ITEM_UNKNOWN" | "QTY_INVALID"
export type MrpWarning = { code: MrpWarningCode; itemId: string; itemCode: string; message: string; demandId?: string }

export type MrpMaterialLine = { sourceId: string; sourceNo: string; dueDate: string | null; grossQty: number; fromStock: number; fromReceipts: number; shortage: number }
export type MrpMaterialResult = {
  itemId: string
  itemCode: string
  itemName: string
  uom: string
  safetyStock: number
  openingStock: number
  grossRequirement: number
  fromStock: number
  /** 납기 이전 예정입고로 충당한 수량 */
  fromScheduled: number
  /** 납기까지 충당되지 않은 수량(시점 결품) */
  shortage: number
  /** 납기보다 늦게 들어오거나 입고일이 정해지지 않은 예정입고 합계(결품을 가리지 않음) */
  lateOrUndatedReceipts: number
  firstShortageDate: string | null
  /** 안전재고를 맞추기 위해 한 번만 더하는 수량 */
  safetyTopUp: number
  /** 발주제안 기준 부족수량 = shortage + safetyTopUp */
  netRequirement: number
  lines: MrpMaterialLine[]
}
export type MrpResult = {
  materials: MrpMaterialResult[]
  warnings: MrpWarning[]
  excludedDemandIds: string[]
  /** 반제품 Netting 으로 사용한 반제품 재고 */
  semiNetting: Array<{ itemId: string; itemCode: string; usedFromStock: number }>
  summary: { demands: number; includedDemands: number; materialsShort: number; materials: number }
}

type MaterialAcc = { info: MrpItemInfo; gross: number; fromStock: number; fromScheduled: number; shortage: number; firstShortage: string | null; lines: MrpMaterialLine[] }

const dateKey = (d: string | null) => d ?? "9999-99-99"

export function calculateMrp(input: MrpInput): MrpResult {
  const maxDepth = input.maxBomDepth ?? MRP_MAX_BOM_DEPTH
  const netSemi = input.netSemiFinished ?? true
  const warnings: MrpWarning[] = []
  const excluded = new Set<string>()
  const stockLeft = new Map<string, number>()
  for (const [id, q] of Array.from(input.stock.entries())) stockLeft.set(id, Math.max(0, round6(q)))

  const receipts = new Map<string, Array<MrpScheduledReceiptInput & { left: number }>>()
  const receiptsAllByItem = new Map<string, number>()
  for (const r of input.scheduledReceipts) {
    if (!(r.qty > 0)) continue
    if (!r.confirmed && !input.includeDraftReceipts) continue
    const list = receipts.get(r.itemId) ?? []
    list.push({ ...r, left: round6(r.qty) })
    receipts.set(r.itemId, list)
  }
  for (const list of Array.from(receipts.values())) list.sort((a, b) => dateKey(a.expectedDate).localeCompare(dateKey(b.expectedDate)) || a.receiptId.localeCompare(b.receiptId))

  const acc = new Map<string, MaterialAcc>()
  const semiUsed = new Map<string, number>()
  const info = (id: string) => input.items.get(id)
  const code = (id: string) => info(id)?.code ?? id
  const warn = (w: MrpWarning) => warnings.push(w)

  function accOf(itemId: string): MaterialAcc | null {
    const it = info(itemId)
    if (!it) return null
    let a = acc.get(itemId)
    if (!a) { a = { info: it, gross: 0, fromStock: 0, fromScheduled: 0, shortage: 0, firstShortage: null, lines: [] }; acc.set(itemId, a) }
    return a
  }

  /** 자재(구매품·원자재·구매 반제품) 한 건 소요를 재고 → 납기 이전 예정입고 순으로 충당한다. */
  function requireMaterial(itemId: string, qty: number, due: string | null, sourceId: string, sourceNo: string) {
    const a = accOf(itemId)
    if (!a || qty <= 0) return
    const gross = round6(qty)
    a.gross = round6(a.gross + gross)
    const fromStock = Math.min(gross, stockLeft.get(itemId) ?? 0)
    stockLeft.set(itemId, round6((stockLeft.get(itemId) ?? 0) - fromStock))
    let remaining = round6(gross - fromStock)
    let fromReceipts = 0
    for (const r of receipts.get(itemId) ?? []) {
      if (remaining <= 0) break
      if (r.left <= 0) continue
      // 입고일이 있고 납기일 이전(같은 날 포함)인 예정입고만 이 수요를 충당한다. 납기 없는 수요는 날짜 있는 입고로 충당.
      const onTime = r.expectedDate !== null && (due === null || r.expectedDate <= due)
      if (!onTime) continue
      const used = Math.min(r.left, remaining)
      r.left = round6(r.left - used)
      remaining = round6(remaining - used)
      fromReceipts = round6(fromReceipts + used)
    }
    a.fromStock = round6(a.fromStock + fromStock)
    a.fromScheduled = round6(a.fromScheduled + fromReceipts)
    a.shortage = round6(a.shortage + remaining)
    if (remaining > 0 && (a.firstShortage === null || dateKey(due) < dateKey(a.firstShortage))) a.firstShortage = due
    a.lines.push({ sourceId, sourceNo, dueDate: due, grossQty: gross, fromStock, fromReceipts, shortage: remaining })
  }

  /** 품목 한 건의 소요를 처리: MAKE 는 반제품 Netting 후 전개, PURCHASE 는 자재 소요. 문제가 있으면 경고하고 false. */
  function requireItem(itemId: string, qty: number, due: string | null, sourceId: string, sourceNo: string, path: string[], demandId: string): boolean {
    const it = info(itemId)
    if (!it) { warn({ code: "ITEM_UNKNOWN", itemId, itemCode: itemId, message: "품목 정보를 찾을 수 없습니다.", demandId }); return false }
    if (!Number.isFinite(qty) || qty < 0) { warn({ code: "QTY_INVALID", itemId, itemCode: it.code, message: "소요 수량이 올바르지 않습니다.", demandId }); return false }
    if (qty === 0) return true
    if (it.procurement === "PURCHASE") { requireMaterial(itemId, qty, due, sourceId, sourceNo); return true }

    // 자체 생산 반제품: 재고를 먼저 쓰고 부족분만 전개
    let need = qty
    if (netSemi) {
      const used = Math.min(need, stockLeft.get(itemId) ?? 0)
      if (used > 0) {
        stockLeft.set(itemId, round6((stockLeft.get(itemId) ?? 0) - used))
        semiUsed.set(itemId, round6((semiUsed.get(itemId) ?? 0) + used))
        need = round6(need - used)
      }
    }
    if (need <= 0) return true
    return explode(itemId, need, due, sourceId, sourceNo, path, demandId)
  }

  function explode(itemId: string, qty: number, due: string | null, sourceId: string, sourceNo: string, path: string[], demandId: string): boolean {
    const it = info(itemId)!
    if (path.includes(itemId)) { warn({ code: "BOM_CYCLE", itemId, itemCode: it.code, message: `BOM 순환 참조: ${[...path, itemId].map(code).join(" → ")}`, demandId }); return false }
    if (path.length >= maxDepth) { warn({ code: "BOM_DEPTH", itemId, itemCode: it.code, message: `BOM 전개 깊이(${maxDepth})를 넘었습니다.`, demandId }); return false }
    const bom = input.boms.get(itemId)
    if (!bom || bom.status !== "OK") {
      const code_: MrpWarningCode = !bom || bom.status === "MISSING" ? "BOM_MISSING" : bom.status === "MULTIPLE_DEFAULT" ? "BOM_MULTIPLE_DEFAULT" : bom.status === "INACTIVE" ? "BOM_INACTIVE" : "BOM_INVALID"
      const text = { BOM_MISSING: "사용 가능한 기본 BOM 이 없습니다.", BOM_MULTIPLE_DEFAULT: "기본 BOM 이 여러 개라 전개할 수 없습니다.", BOM_INACTIVE: "BOM 이 사용 중이 아닙니다.", BOM_INVALID: "BOM 의 수량·손실률이 올바르지 않습니다." }[code_ as "BOM_MISSING"]
      warn({ code: code_, itemId, itemCode: it.code, message: text, demandId })
      return false
    }
    // 하위 전개 결과를 임시로 모아 전부 성공할 때만 반영(일부만 반영되는 것을 막는다)
    const snapshot = snapshotState()
    let ok = true
    for (const line of bom.lines) {
      const req = round6(qty * line.qtyPer * (1 + line.scrapRate))
      if (!requireItem(line.componentItemId, req, due, sourceId, sourceNo, [...path, itemId], demandId)) ok = false
    }
    if (!ok) restoreState(snapshot)
    return ok
  }

  // 상태 스냅샷(한 수요의 전개가 실패하면 그 수요가 건드린 재고·예정입고·집계를 되돌린다)
  function snapshotState() {
    return {
      stock: new Map(stockLeft),
      semi: new Map(semiUsed),
      receipts: new Map(Array.from(receipts.entries()).map(([k, v]) => [k, v.map((r) => r.left)])),
      acc: new Map(Array.from(acc.entries()).map(([k, a]) => [k, { ...a, lines: [...a.lines] }])),
    }
  }
  function restoreState(s: ReturnType<typeof snapshotState>) {
    stockLeft.clear(); s.stock.forEach((v, k) => stockLeft.set(k, v))
    semiUsed.clear(); s.semi.forEach((v, k) => semiUsed.set(k, v))
    for (const [k, lefts] of Array.from(s.receipts.entries())) (receipts.get(k) ?? []).forEach((r, i) => { r.left = lefts[i] })
    acc.clear(); s.acc.forEach((v, k) => acc.set(k, v))
  }

  // ── 수요 정렬·처리 ─────────────────────────────────────────────────────────
  type Work = { kind: "DEMAND"; d: MrpDemandInput } | { kind: "OPEN"; n: MrpOpenMaterialNeed }
  const works: Work[] = [
    ...input.demands.map((d) => ({ kind: "DEMAND" as const, d })),
    ...input.openMaterialNeeds.map((n) => ({ kind: "OPEN" as const, n })),
  ]
  const keyOf = (w: Work) => (w.kind === "DEMAND" ? [dateKey(w.d.dueDate), w.d.orderNo, w.d.itemId, w.d.demandId] : [dateKey(w.n.dueDate), w.n.workOrderNo, w.n.itemId, w.n.needId])
  works.sort((a, b) => { const x = keyOf(a), y = keyOf(b); for (let i = 0; i < 4; i++) { const c = x[i].localeCompare(y[i]); if (c) return c } return 0 })

  let included = 0
  let demandCount = 0
  for (const w of works) {
    const due = w.kind === "DEMAND" ? w.d.dueDate : w.n.dueDate
    if (input.to && due !== null && due > input.to) continue
    if (w.kind === "OPEN") {
      requireItem(w.n.itemId, w.n.qty, due, w.n.needId, `${w.n.workOrderNo}(진행 중 작업지시)`, [], w.n.needId)
      continue
    }
    demandCount++
    const d = w.d
    const it = info(d.itemId)
    if (!it) { warn({ code: "ITEM_UNKNOWN", itemId: d.itemId, itemCode: d.itemId, message: "품목 정보를 찾을 수 없습니다.", demandId: d.demandId }); excluded.add(d.demandId); continue }
    if (!Number.isFinite(d.remainingQty) || d.remainingQty < 0 || !Number.isFinite(d.coveredQty) || d.coveredQty < 0) {
      warn({ code: "QTY_INVALID", itemId: d.itemId, itemCode: it.code, message: "수주 잔량 또는 진행 중 생산량이 올바르지 않습니다.", demandId: d.demandId }); excluded.add(d.demandId); continue
    }
    // 진행 중 작업지시가 채울 양을 뺀 뒤, 완제품 가용재고를 납기순으로 차감
    let toProduce = round6(Math.max(0, d.remainingQty - d.coveredQty))
    const fgUsed = Math.min(toProduce, stockLeft.get(d.itemId) ?? 0)
    if (fgUsed > 0) { stockLeft.set(d.itemId, round6((stockLeft.get(d.itemId) ?? 0) - fgUsed)); toProduce = round6(toProduce - fgUsed) }
    if (toProduce <= 0) { included++; continue }
    if (it.procurement === "PURCHASE") { requireMaterial(d.itemId, toProduce, d.dueDate, d.demandId, d.orderNo); included++; continue }
    if (explode(d.itemId, toProduce, d.dueDate, d.demandId, d.orderNo, [], d.demandId)) included++
    else excluded.add(d.demandId)
  }

  // ── 결과 정리 ──────────────────────────────────────────────────────────────
  const materials: MrpMaterialResult[] = []
  for (const [itemId, a] of Array.from(acc.entries())) {
    const receiptsLeft = round6((receipts.get(itemId) ?? []).reduce((s, r) => s + r.left, 0))
    const lateOrUndated = receiptsLeft
    // 안전재고: 소요를 모두 처리한 뒤 남는 재고(+ 남은 모든 예정입고)가 안전재고보다 모자란 만큼 한 번만 더한다.
    const projected = round6((stockLeft.get(itemId) ?? 0) + receiptsLeft)
    const safetyTopUp = round6(Math.max(0, a.info.safetyStock - projected))
    materials.push({
      itemId, itemCode: a.info.code, itemName: a.info.name, uom: a.info.uom, safetyStock: a.info.safetyStock,
      openingStock: round6(Math.max(0, input.stock.get(itemId) ?? 0)),
      grossRequirement: a.gross, fromStock: a.fromStock, fromScheduled: a.fromScheduled, shortage: a.shortage,
      lateOrUndatedReceipts: lateOrUndated, firstShortageDate: a.firstShortage, safetyTopUp,
      netRequirement: round6(a.shortage + safetyTopUp), lines: a.lines,
    })
  }
  materials.sort((x, y) => x.itemCode.localeCompare(y.itemCode))
  return {
    materials,
    warnings,
    excludedDemandIds: Array.from(excluded),
    semiNetting: Array.from(semiUsed.entries()).map(([itemId, usedFromStock]) => ({ itemId, itemCode: code(itemId), usedFromStock })).sort((a, b) => a.itemCode.localeCompare(b.itemCode)),
    summary: { demands: demandCount, includedDemands: included, materials: materials.length, materialsShort: materials.filter((m) => m.netRequirement > 0).length },
  }
}
