/**
 * 고객 번호 규칙(NumberingRule) 기반 자동채번 (B-22 2단계, D-18). 'use server' 없음.
 *
 * 순번은 "규칙으로 만든 번호가 실제로 쓰인 원장"에서 구한다 — 별도 시퀀스 카운터를 믿지 않는다.
 *   - 제조번호(SERIAL 규칙): WorkOrder.manufacturingNo
 *   - LOT(LOT 규칙): Lot.lotNo + LotNumberReservation.lotNo (예약·라벨 출력 이력 포함 — 이미 발급·예약된 번호는 다시 쓰지 않는다)
 * 규칙이 바뀌어도(이전 규칙으로 되돌려도) 이미 발급된 번호와 겹치지 않고, 수동 입력 번호와도 겹치지 않는다.
 * 기간(일/월/연) 초기화는 규칙의 날짜 토큰(KST)이 번호 접두에 들어가므로 자연히 이뤄진다.
 *
 * 우선순위(호출하는 쪽에서): 품목 설정(수동/Prefix 등) → 활성 번호 규칙 → 기존 코드 규칙·기본 자동채번. 활성 규칙이 없으면 null 을 돌려준다.
 * 동시성: 같은 번호 키는 advisory lock(트랜잭션 안) + (tenantId, 번호) 고유 제약 + 호출부의 충돌 재시도로 보호한다.
 */
import { Prisma } from "@prisma/client"
import type { ContextKey, Token } from "@/lib/types/numbering-rule"
import { renderNumber, validateNumberingRuleTokens } from "@/lib/numbering-rule-core"

export type RuleLedger = "LOT" | "MANUFACTURING"
export type RuleType = "LOT" | "SERIAL"

type RuleDb = {
  numberingRule: { findUnique(args: { where: { tenantId_type: { tenantId: string; type: RuleType } } }): Promise<{ id: string; isActive: boolean; tokens: unknown } | null> }
  $queryRaw<T = unknown>(query: Prisma.Sql): Promise<T>
}

export type RuleContext = Partial<Record<ContextKey, string>>

/** 품목에 수동/Prefix 등 품목 단위 번호 설정이 있으면 번호 규칙보다 우선한다(기존 정책 보호). */
export function hasItemLevelNumbering(context: { lotNumberingType?: unknown; manualLotPolicy?: unknown }): boolean {
  const type = typeof context.lotNumberingType === "string" ? context.lotNumberingType.trim().toUpperCase() : ""
  return type !== "" && type !== "DEFAULT"
}

export async function loadActiveNumberingRule(db: Pick<RuleDb, "numberingRule">, tenantId: string, type: RuleType): Promise<{ id: string; tokens: Token[] } | null> {
  let rule
  try {
    rule = await db.numberingRule.findUnique({ where: { tenantId_type: { tenantId, type } } })
  } catch (error) {
    // 테이블이 아직 없는 환경은 규칙 없음으로 본다.
    if (error instanceof Prisma.PrismaClientKnownRequestError && (error.code === "P2021" || error.code === "P2022")) return null
    throw error
  }
  if (!rule || !rule.isActive) return null
  const tokens = rule.tokens as Token[]
  const validation = validateNumberingRuleTokens(tokens)
  if (!validation.ok) {
    console.warn(`[numbering] 번호 규칙(${type})이 유효하지 않아 기존 자동채번을 사용합니다: ${validation.errors.join(" ")}`)
    return null
  }
  return { id: rule.id, tokens }
}

export type CompiledRule = { prefix: string; suffix: string; digits: number; render(seq: number): string }

/** 규칙 토큰을 오늘(KST) 날짜·문맥으로 접두/접미로 풀어, 순번 자리만 비워 둔 형태로 만든다. */
export function compileRule(tokens: Token[], context: RuleContext, date: Date): CompiledRule {
  const seqIndex = tokens.findIndex((t) => t.type === "SEQ")
  const seqToken = tokens[seqIndex] as Extract<Token, { type: "SEQ" }>
  const prefix = renderNumber(tokens.slice(0, seqIndex), 0, context, date)
  const suffix = renderNumber(tokens.slice(seqIndex + 1), 0, context, date)
  return { prefix, suffix, digits: seqToken.digits, render: (seq) => `${prefix}${String(seq).padStart(seqToken.digits, "0")}${suffix}` }
}

function escapeRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
}

export async function ledgerMaxSequence(db: Pick<RuleDb, "$queryRaw">, ledger: RuleLedger, tenantId: string, compiled: Pick<CompiledRule, "prefix" | "suffix">): Promise<number> {
  const pattern = `^${escapeRegex(compiled.prefix)}(\\d{1,18})${escapeRegex(compiled.suffix)}$`
  const rows = ledger === "MANUFACTURING"
    ? await db.$queryRaw<Array<{ maxSeq: string | null }>>(Prisma.sql`
        SELECT COALESCE(MAX(((regexp_match("manufacturingNo", ${pattern}))[1])::numeric), 0)::text AS "maxSeq"
          FROM "WorkOrder"
         WHERE "tenantId" = ${tenantId} AND "manufacturingNo" IS NOT NULL AND "manufacturingNo" ~ ${pattern}`)
    : await db.$queryRaw<Array<{ maxSeq: string | null }>>(Prisma.sql`
        SELECT COALESCE(MAX(seq), 0)::text AS "maxSeq" FROM (
          SELECT ((regexp_match("lotNo", ${pattern}))[1])::numeric AS seq FROM "Lot" WHERE "tenantId" = ${tenantId} AND "lotNo" ~ ${pattern}
          UNION ALL
          SELECT ((regexp_match("lotNo", ${pattern}))[1])::numeric AS seq FROM "LotNumberReservation" WHERE "tenantId" = ${tenantId} AND "lotNo" ~ ${pattern}
        ) numbered`)
  return Number(rows[0]?.maxSeq ?? 0)
}

/** 같은 번호 키(테넌트·원장·접두·접미)의 동시 채번을 트랜잭션 동안 직렬화한다. 트랜잭션 클라이언트에서만 호출한다. */
export async function lockRuleKey(tx: Prisma.TransactionClient, tenantId: string, ledger: RuleLedger, compiled: Pick<CompiledRule, "prefix" | "suffix">): Promise<void> {
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`numbering-rule:${tenantId}:${ledger}:${compiled.prefix}|${compiled.suffix}`}, 0))`
}

export type RuleNumberRequest = {
  tenantId: string
  type: RuleType
  ledger: RuleLedger
  context: RuleContext
  date: Date
  /** 충돌 재시도 횟수만큼 건너뛴다(같은 번호를 두 번 시도하지 않는다) */
  offset?: number
  /** 트랜잭션 안이면 true — 번호 키 advisory lock 을 잡는다 */
  lock?: boolean
}

/**
 * 활성 번호 규칙이 있으면 다음 번호를 돌려준다(없으면 null). 읽기 전용이다 — 화면 미리보기와 실제 발급이 같은 함수를 쓴다.
 * 실제 발급은 호출부가 같은 트랜잭션에서 원장(Lot/LotNumberReservation/WorkOrder)에 행을 만들어 확정한다.
 */
export async function computeNextRuleNumber(db: RuleDb | Prisma.TransactionClient, request: RuleNumberRequest): Promise<string | null> {
  const rule = await loadActiveNumberingRule(db as RuleDb, request.tenantId, request.type)
  if (!rule) return null
  const compiled = compileRule(rule.tokens, request.context, request.date)
  if (request.lock) await lockRuleKey(db as Prisma.TransactionClient, request.tenantId, request.ledger, compiled)
  const max = await ledgerMaxSequence(db as RuleDb, request.ledger, request.tenantId, compiled)
  return compiled.render(max + 1 + (request.offset ?? 0))
}

/** 품목 코드·유형을 번호 규칙의 문맥 토큰 값으로 바꾼다. 값이 없는 토큰은 규칙의 기본값을 쓴다. */
export function buildRuleContext(input: { itemCode?: string | null; itemType?: string | null; clientCode?: string | null }): RuleContext {
  const context: RuleContext = {}
  if (input.itemCode) { context.ITEM_CODE = input.itemCode; context.PROD_CODE = input.itemCode }
  if (input.itemType) context.ITEM_TYPE = input.itemType
  if (input.clientCode) context.CLIENT_CODE = input.clientCode
  return context
}
