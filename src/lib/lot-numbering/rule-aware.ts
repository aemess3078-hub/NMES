/**
 * 번호 규칙 우선 적용 래퍼. 우선순위: 품목 설정(수동/Prefix 등) → 활성 번호 규칙 → 기존 코드 규칙·기본 자동채번.
 * 활성 규칙이 없거나 품목 단위 설정이 있으면 기존 생성기를 그대로 호출한다(기존 번호 체계·고객별 규칙 보호).
 * 'use server' 없음.
 */
import type { Prisma } from "@prisma/client"
import { generateCnsFinishedGoodsLotNo, generateCnsManufacturingNo, generateCnsMaterialReceiptLotNo } from "./lot-number-generator"
import type { CnsItemRuleContext } from "./lot-rule-resolver"
import { buildRuleContext, computeNextRuleNumber, hasItemLevelNumbering, type RuleLedger, type RuleType } from "./rule-allocation"

type AnyDb = Parameters<typeof generateCnsMaterialReceiptLotNo>[0] & Parameters<typeof generateCnsManufacturingNo>[0]
type RuleCapableDb = AnyDb & { numberingRule: Prisma.TransactionClient["numberingRule"] }

async function tryRule(
  db: RuleCapableDb,
  tenantId: string,
  context: CnsItemRuleContext,
  type: RuleType,
  ledger: RuleLedger,
  date: Date,
  offset: number,
  lock: boolean,
): Promise<string | null> {
  if (hasItemLevelNumbering(context)) return null
  return computeNextRuleNumber(db as never, {
    tenantId,
    type,
    ledger,
    context: buildRuleContext({ itemCode: context.itemCode, itemType: typeof context.itemType === "string" ? context.itemType : undefined }),
    date,
    offset,
    lock,
  })
}

/** 자재입고 LOT (공통 LOT 규칙). */
export async function generateMaterialReceiptLotNoRuleAware(db: RuleCapableDb, tenantId: string, context: CnsItemRuleContext, date = new Date(), offset = 0, lock = false): Promise<string> {
  return (await tryRule(db, tenantId, context, "LOT", "LOT", date, offset, lock)) ?? generateCnsMaterialReceiptLotNo(db, tenantId, context, date, offset)
}

/** 작업지시 제조번호 (제조번호 규칙 = SERIAL). */
export async function generateManufacturingNoRuleAware(db: RuleCapableDb, tenantId: string, context: CnsItemRuleContext, date = new Date(), offset = 0, lock = false): Promise<string> {
  return (await tryRule(db, tenantId, context, "SERIAL", "MANUFACTURING", date, offset, lock)) ?? generateCnsManufacturingNo(db, tenantId, context, date, offset)
}

/** 제조번호가 없는 완제품 LOT (공통 LOT 규칙). 제조번호가 있는 완제품 LOT 는 제조번호 기반을 유지하므로 이 함수를 쓰지 않는다. */
export async function generateFinishedGoodsLotNoRuleAware(db: RuleCapableDb, tenantId: string, context: CnsItemRuleContext, date = new Date(), offset = 0, lock = false): Promise<string> {
  return (await tryRule(db, tenantId, context, "LOT", "LOT", date, offset, lock)) ?? generateCnsFinishedGoodsLotNo(db, tenantId, context, date, offset)
}
