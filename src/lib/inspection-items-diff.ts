/**
 * 검사항목 검증·비교 (A-11). 'use server' 없음, DB 접근 없음.
 * 항목은 순번(seq)으로 짝지어 비교한다. 변경 없는 항목은 건드리지 않고, 바뀐 항목은 같은 행(ID)을 수정해
 * SPC 프로파일·측정 이력이 가리키는 inspectionItemId 가 유지되도록 한다.
 */
import { UserError } from "@/lib/errors/user-error"

export type InspectionItemInput = {
  seq: number
  name: string
  inputType: "NUMERIC" | "TEXT" | "BOOLEAN" | "SELECT"
  lowerLimit?: number | null
  upperLimit?: number | null
  unit?: string | null
}

export type ExistingInspectionItem = {
  id: string
  seq: number
  name: string
  inputType: string
  lowerLimit: unknown
  upperLimit: unknown
  unit: string | null
}

const INPUT_TYPES = ["NUMERIC", "TEXT", "BOOLEAN", "SELECT"]

export function validateInspectionItems(items: InspectionItemInput[]): void {
  const seqs = new Set<number>()
  items.forEach((item, index) => {
    const row = `${index + 1}번째 검사항목`
    if (!Number.isInteger(item.seq) || item.seq < 1) throw new UserError(`${row}의 순번은 1 이상의 정수여야 합니다.`, "ITEM_SEQ_INVALID")
    if (seqs.has(item.seq)) throw new UserError(`검사항목 순번 ${item.seq}이(가) 중복되었습니다.`, "ITEM_SEQ_DUPLICATE")
    seqs.add(item.seq)
    if (!item.name || !item.name.trim()) throw new UserError(`${row}의 항목명을 입력해 주세요.`, "ITEM_NAME_REQUIRED")
    if (!INPUT_TYPES.includes(item.inputType)) throw new UserError(`${row}의 입력 유형이 올바르지 않습니다.`, "ITEM_TYPE_INVALID")
    const lower = item.lowerLimit ?? null
    const upper = item.upperLimit ?? null
    for (const limit of [lower, upper]) {
      if (limit !== null && (typeof limit !== "number" || !Number.isFinite(limit))) {
        throw new UserError(`${row}의 규격 한계값이 올바르지 않습니다.`, "ITEM_LIMIT_INVALID")
      }
    }
    if (lower !== null && upper !== null && lower > upper) {
      throw new UserError(`${row}의 하한값이 상한값보다 클 수 없습니다.`, "ITEM_LIMIT_ORDER")
    }
  })
}

function sameNumber(a: unknown, b: number | null | undefined): boolean {
  const left = a === null || a === undefined ? null : Number(a)
  const right = b === null || b === undefined ? null : b
  return left === right
}

export type InspectionItemDiff = {
  unchanged: ExistingInspectionItem[]
  toUpdate: Array<{ existing: ExistingInspectionItem; next: InspectionItemInput }>
  toCreate: InspectionItemInput[]
  toDelete: ExistingInspectionItem[]
}

export function diffInspectionItems(existing: ExistingInspectionItem[], incoming: InspectionItemInput[]): InspectionItemDiff {
  const bySeq = new Map(existing.map((e) => [e.seq, e]))
  const incomingSeqs = new Set(incoming.map((i) => i.seq))
  const diff: InspectionItemDiff = { unchanged: [], toUpdate: [], toCreate: [], toDelete: [] }
  for (const next of incoming) {
    const current = bySeq.get(next.seq)
    if (!current) { diff.toCreate.push(next); continue }
    const same =
      current.name === next.name.trim() &&
      current.inputType === next.inputType &&
      sameNumber(current.lowerLimit, next.lowerLimit) &&
      sameNumber(current.upperLimit, next.upperLimit) &&
      (current.unit ?? null) === ((next.unit ?? "").trim() || null)
    if (same) diff.unchanged.push(current)
    else diff.toUpdate.push({ existing: current, next })
  }
  for (const e of existing) if (!incomingSeqs.has(e.seq)) diff.toDelete.push(e)
  return diff
}

export function hasInspectionItemChanges(diff: InspectionItemDiff): boolean {
  return diff.toUpdate.length + diff.toCreate.length + diff.toDelete.length > 0
}
