/**
 * 라우팅 공정 목록 검증 (A-11). 'use server' 없음, DB 접근 없음.
 * 순번 중복/누락, 공정코드·이름, 표준시간 범위를 서버에서 확인한다(클라이언트 검증을 신뢰하지 않는다).
 */
import { UserError } from "@/lib/errors/user-error"

export type RoutingOperationLike = {
  seq: number
  operationCode: string
  name: string
  workCenterId: string
  standardTime: number
}

const MAX_STANDARD_TIME = 99999999.99

export function validateRoutingOperations(operations: RoutingOperationLike[]): void {
  if (!Array.isArray(operations) || operations.length === 0) {
    throw new UserError("라우팅에는 공정이 1개 이상 필요합니다.", "ROUTING_EMPTY")
  }
  const seqs = new Set<number>()
  const codes = new Set<string>()
  operations.forEach((op, index) => {
    const row = `${index + 1}번째 공정`
    if (!Number.isInteger(op.seq) || op.seq < 1) {
      throw new UserError(`${row}의 순번은 1 이상의 정수여야 합니다.`, "ROUTING_SEQ_INVALID")
    }
    if (seqs.has(op.seq)) throw new UserError(`공정 순번 ${op.seq}이(가) 중복되었습니다.`, "ROUTING_SEQ_DUPLICATE")
    seqs.add(op.seq)
    const code = (op.operationCode ?? "").trim()
    if (!code) throw new UserError(`${row}의 공정 코드를 입력해 주세요.`, "ROUTING_CODE_REQUIRED")
    if (codes.has(code.toUpperCase())) throw new UserError(`공정 코드 ${code}이(가) 중복되었습니다.`, "ROUTING_CODE_DUPLICATE")
    codes.add(code.toUpperCase())
    if (!(op.name ?? "").trim()) throw new UserError(`${row}의 공정명을 입력해 주세요.`, "ROUTING_NAME_REQUIRED")
    if (!op.workCenterId) throw new UserError(`${row}의 작업장을 선택해 주세요.`, "ROUTING_WORKCENTER_REQUIRED")
    if (typeof op.standardTime !== "number" || !Number.isFinite(op.standardTime) || op.standardTime < 0 || op.standardTime > MAX_STANDARD_TIME) {
      throw new UserError(`${row}의 표준시간은 0 이상의 올바른 값이어야 합니다.`, "ROUTING_TIME_INVALID")
    }
    if (Math.round(op.standardTime * 100) / 100 !== op.standardTime) {
      throw new UserError(`${row}의 표준시간은 소수점 2자리까지 입력할 수 있습니다.`, "ROUTING_TIME_SCALE")
    }
  })
}
