/**
 * BOM 저장 검증 (A-09). 'use server' 없음, DB 접근 없음 — 서버 액션과 테스트가 같이 쓴다.
 * 오류는 모두 한국어 업무 메시지(UserError)로 던진다.
 */
import { UserError } from "@/lib/errors/user-error"

export type BomItemLike = {
  componentItemId: string
  seq: number
  qtyPer: number
  scrapRate: number
}

export type BomComponentInfo = { id: string; code: string; status?: string | null }

export const MAX_QTY_PER = 999999
const MAX_DECIMALS = 6

function decimalPlaces(value: number): number {
  const text = String(value)
  if (/e/i.test(text)) return MAX_DECIMALS + 1
  const dot = text.indexOf(".")
  return dot < 0 ? 0 : text.length - dot - 1
}

/** 구조 검증(DB 불필요): 중복 자재, 자기 자신 참조, 수량·순번 범위. */
export function validateBomStructure(parentItemId: string, items: BomItemLike[]): void {
  if (!parentItemId) throw new UserError("BOM 대상 품목을 선택해 주세요.", "BOM_PARENT_REQUIRED")
  if (!Array.isArray(items) || items.length === 0) {
    throw new UserError("BOM에는 구성 자재가 1개 이상 필요합니다.", "BOM_EMPTY")
  }
  const seenComponents = new Set<string>()
  const seenSeq = new Set<number>()
  items.forEach((item, index) => {
    const row = `${index + 1}번째 구성 자재`
    if (!item.componentItemId) throw new UserError(`${row}를 선택해 주세요.`, "BOM_COMPONENT_REQUIRED")
    if (item.componentItemId === parentItemId) {
      throw new UserError("BOM 대상 품목을 자기 자신의 구성 자재로 등록할 수 없습니다.", "BOM_SELF_REFERENCE")
    }
    if (seenComponents.has(item.componentItemId)) {
      throw new UserError("같은 자재가 BOM에 중복 등록되어 있습니다. 한 줄로 합쳐 주세요.", "BOM_DUPLICATE_COMPONENT")
    }
    seenComponents.add(item.componentItemId)
    if (!Number.isInteger(item.seq) || item.seq < 1) {
      throw new UserError(`${row}의 순번은 1 이상의 정수여야 합니다.`, "BOM_SEQ_INVALID")
    }
    if (seenSeq.has(item.seq)) throw new UserError("BOM 순번이 중복되었습니다.", "BOM_DUPLICATE_SEQ")
    seenSeq.add(item.seq)
    if (typeof item.qtyPer !== "number" || !Number.isFinite(item.qtyPer) || item.qtyPer <= 0) {
      throw new UserError(`${row}의 소요량은 0보다 커야 합니다.`, "BOM_QTY_INVALID")
    }
    if (item.qtyPer > MAX_QTY_PER) throw new UserError(`${row}의 소요량이 너무 큽니다.`, "BOM_QTY_INVALID")
    if (decimalPlaces(item.qtyPer) > MAX_DECIMALS) {
      throw new UserError(`${row}의 소요량은 소수점 ${MAX_DECIMALS}자리까지 입력할 수 있습니다.`, "BOM_QTY_SCALE")
    }
    if (typeof item.scrapRate !== "number" || !Number.isFinite(item.scrapRate) || item.scrapRate < 0 || item.scrapRate > 9.9999) {
      throw new UserError(`${row}의 손실률 값이 허용 범위를 벗어났습니다.`, "BOM_SCRAP_INVALID")
    }
  })
}

/** 구성 자재 품목 존재·상태 검증(조회 결과를 받아 판단). */
export function validateBomComponents(items: BomItemLike[], found: BomComponentInfo[]): void {
  const byId = new Map(found.map((c) => [c.id, c]))
  for (const item of items) {
    const comp = byId.get(item.componentItemId)
    if (!comp) throw new UserError("존재하지 않거나 접근할 수 없는 자재가 포함되어 있습니다.", "BOM_COMPONENT_NOT_FOUND")
    if (comp.status && comp.status !== "ACTIVE") {
      throw new UserError(`사용 중지된 품목(${comp.code})은 BOM 구성 자재로 사용할 수 없습니다.`, "BOM_COMPONENT_INACTIVE")
    }
  }
}
