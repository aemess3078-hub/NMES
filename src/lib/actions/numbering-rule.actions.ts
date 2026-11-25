"use server"

import { prisma } from "@/lib/db/prisma"
import { revalidatePath } from "next/cache"
import type { Token, ContextKey } from "@/lib/types/numbering-rule"
import { isMissingDbObjectError } from "@/lib/db/prisma-error"
import { requireLogin, requireResourcePermission } from "@/lib/auth/role-permissions"
import { getCurrentUser, type CurrentUser } from "@/lib/auth"
import { canManageNumberingRules } from "@/lib/developer"
import { recordAuditLog } from "@/lib/audit-log"
import { ROLE_PERMISSION_DENIED_MESSAGE } from "@/lib/auth/role-permissions"
import { actionError, type ActionResult } from "@/lib/errors/action-result"
import {
  computePeriodKey,
  isNumberingRuleType,
  renderNumber,
  validateNumberingRuleTokens,
} from "@/lib/numbering-rule-core"
import { kstDateParts } from "@/lib/business-numbering"
import { computeNextRuleNumber } from "@/lib/lot-numbering/rule-allocation"

// 번호 규칙 "관리"(조회·저장·빌더 공통코드 조회)는 Developer/OWNER/ADMIN 만 (H-07).
// 번호 유형(LOT, SERIAL=제조번호)은 모두 같은 정책이며, 새 유형이 추가되면 isNumberingRuleType 검증에서 막힌다.
async function requireNumberingRuleManager(): Promise<CurrentUser> {
  const user = await getCurrentUser()
  if (!user) throw new Error("UNAUTHORIZED")
  if (!canManageNumberingRules(user)) throw new Error(ROLE_PERMISSION_DENIED_MESSAGE)
  return user
}

// ─── 규칙 조회 ────────────────────────────────────────────────────────────────

export async function getNumberingRules(_tenantId: string) {
  const user = await requireNumberingRuleManager()
  const tenantId = user.tenantId
  let rules: any[]
  try {
    rules = await prisma.numberingRule.findMany({
      where: { tenantId },
    })
  } catch (error) {
    if (!isMissingDbObjectError(error)) throw error
    rules = []
  }
  return {
    LOT: rules.find((r) => r.type === "LOT") ?? null,
    SERIAL: rules.find((r) => r.type === "SERIAL") ?? null,
  }
}

// ─── 규칙 저장 (upsert) ───────────────────────────────────────────────────────

export async function upsertNumberingRule(
  _tenantId: string,
  type: "LOT" | "SERIAL",
  tokens: Token[]
): Promise<ActionResult> {
  const user = await requireNumberingRuleManager()
  const tenantId = user.tenantId

  if (!isNumberingRuleType(type)) return { success: false, error: "올바르지 않은 번호 규칙 유형입니다." }
  const validation = validateNumberingRuleTokens(tokens)
  if (!validation.ok) return { success: false, error: validation.errors.join(" ") }

  try {
    // 규칙 저장과 감사로그는 한 트랜잭션. 기존 발급 번호·시퀀스는 변경하지 않는다(규칙 행만 갱신).
    await prisma.$transaction(async (tx) => {
      const before = await tx.numberingRule.findUnique({ where: { tenantId_type: { tenantId, type } } })
      const saved = await tx.numberingRule.upsert({
        where: { tenantId_type: { tenantId, type } },
        update: { tokens: tokens as any },
        create: { tenantId, type, tokens: tokens as any },
      })
      await recordAuditLog(tx, {
        tenantId,
        actor: user,
        entityType: "NumberingRule",
        entityId: saved.id,
        action: before ? "UPDATE" : "CREATE",
        beforeData: before ? { type: before.type, isActive: before.isActive, tokens: before.tokens } : undefined,
        afterData: { type: saved.type, isActive: saved.isActive, tokens: saved.tokens },
        menuName: "번호 규칙",
      })
    })
  } catch (error) {
    return actionError(error, "번호 규칙을 저장하지 못했습니다. 잠시 후 다시 시도해 주세요.", "upsertNumberingRule")
  }
  revalidatePath("/app/mes/lot-rules")
  return { success: true, data: undefined }
}

// ─── 다음 발급 번호 미리보기 (B-22 2단계) ─────────────────────────────────────
// 실제 발급(작업지시 제조번호·자재입고 LOT·제조번호 없는 완제품 LOT)과 같은 함수·같은 원장 기준으로 계산한다.
// 읽기 전용이라 번호를 소모하지 않는다. 저장된 규칙이 없거나 비활성이면 null.
export async function previewNextNumber(_tenantId: string, type: "LOT" | "SERIAL"): Promise<string | null> {
  const user = await requireNumberingRuleManager()
  if (!isNumberingRuleType(type)) return null
  return computeNextRuleNumber(prisma, {
    tenantId: user.tenantId,
    type,
    ledger: type === "SERIAL" ? "MANUFACTURING" : "LOT",
    context: {},
    date: new Date(),
  })
}

// ─── 빌더용 공통코드 그룹 목록 ───────────────────────────────────────────────

export async function getCodeGroupsForBuilder(_tenantId: string) {
  const user = await requireNumberingRuleManager()
  const tenantId = user.tenantId
  return prisma.codeGroup.findMany({
    where: { tenantId, isActive: true },
    select: { groupCode: true, groupName: true },
    orderBy: { groupCode: "asc" },
  })
}

// ─── 컨텍스트 토큰 목록 조회 ─────────────────────────────────────────────────

export async function getRuleContextTokens(
  tenantId: string,
  type: "LOT" | "SERIAL"
): Promise<Array<{ key: ContextKey; fallback?: string; codeGroupCode?: string }>> {
  await requireLogin()
  let rule
  try {
    rule = await prisma.numberingRule.findUnique({
      where: { tenantId_type: { tenantId, type } },
    })
  } catch (error) {
    if (isMissingDbObjectError(error)) return []
    throw error
  }
  if (!rule) return []
  const tokens = rule.tokens as Token[]
  return tokens
    .filter((t): t is Extract<Token, { type: "CONTEXT" }> => t.type === "CONTEXT")
    .map((t) => ({ key: t.key, fallback: t.fallback, codeGroupCode: t.codeGroupCode }))
}

// ─── LOT 등록용 컨텍스트 코드 옵션 조회 ──────────────────────────────────────

export async function getContextCodeOptions(
  tenantId: string,
  type: "LOT" | "SERIAL"
): Promise<Record<string, { code: string; name: string }[]>> {
  await requireLogin()
  let rule
  try {
    rule = await prisma.numberingRule.findUnique({
      where: { tenantId_type: { tenantId, type } },
    })
  } catch (error) {
    if (isMissingDbObjectError(error)) return {}
    throw error
  }
  if (!rule) return {}

  const tokens = rule.tokens as Token[]
  const contextTokens = tokens.filter(
    (t): t is Extract<Token, { type: "CONTEXT" }> => t.type === "CONTEXT" && !!t.codeGroupCode
  )
  if (contextTokens.length === 0) return {}

  const groupCodes = Array.from(new Set(contextTokens.map((t) => t.codeGroupCode!)))
  const groups = await prisma.codeGroup.findMany({
    where: { tenantId, groupCode: { in: groupCodes }, isActive: true },
    include: {
      codes: {
        where: { isActive: true },
        orderBy: { displayOrder: "asc" },
        select: { code: true, name: true },
      },
    },
  })

  const result: Record<string, { code: string; name: string }[]> = {}
  for (const token of contextTokens) {
    const group = groups.find((g) => g.groupCode === token.codeGroupCode)
    if (group) result[token.key] = group.codes
  }
  return result
}

// ─── 번호 생성 ────────────────────────────────────────────────────────────────

export async function generateNumber(
  tenantId: string,
  type: "LOT" | "SERIAL",
  context?: Partial<Record<ContextKey, string>>
): Promise<string> {
  // 번호 발급은 "규칙 관리"가 아니라 LOT 등록 업무이므로 LOT CREATE 권한으로 호출을 제한한다.
  // (비로그인/권한 없는 호출이 시퀀스를 소모하는 것을 막는다. 규칙 변경은 별도 권한 — S-05)
  await requireResourcePermission("LOT", "CREATE")

  let rule
  try {
    rule = await prisma.numberingRule.findUnique({
      where: { tenantId_type: { tenantId, type } },
    })
  } catch (error) {
    if (!isMissingDbObjectError(error)) throw error
    rule = null
  }

  if (!rule || !rule.isActive) {
    // 규칙 없을 때 기본 생성 (기존 방식 유지, 날짜만 KST 기준)
    const today = new Date()
    const prefix = type === "LOT" ? "LOT" : "SN"
    const date = kstDateParts(today).yyyymmdd
    const count = await prisma.lot.count({
      where: { tenantId, lotNo: { startsWith: `${prefix}-${date}` } },
    })
    return `${prefix}-${date}-${String(count + 1).padStart(4, "0")}`
  }

  const tokens = rule.tokens as Token[]
  const today = new Date()
  // 기간 키·날짜 토큰은 KST(Asia/Seoul) 기준 — 서버가 UTC 여도 한국 날짜와 어긋나지 않는다 (B-22 1단계)
  const periodKey = computePeriodKey(tokens, today)

  // 이미 발급·예약·수동 입력으로 쓰인 번호는 건너뛴다(수동 입력과의 충돌 방지). 순번 카운터와 원장이 어긋나도 중복 번호를 돌려주지 않는다.
  return prisma.$transaction(async (tx) => {
    let rendered = ""
    for (let guard = 0; guard < 1000; guard++) {
      const seqRecord = await tx.numberingSequence.upsert({
        where: { ruleId_periodKey: { ruleId: rule.id, periodKey } },
        update: { current: { increment: 1 } },
        create: { ruleId: rule.id, periodKey, current: 1 },
      })
      rendered = renderNumber(tokens, seqRecord.current, context ?? {}, today)
      const used = type === "SERIAL"
        ? await tx.workOrder.findFirst({ where: { tenantId, manufacturingNo: rendered }, select: { id: true } })
        : (await tx.lot.findFirst({ where: { tenantId, lotNo: rendered }, select: { id: true } })) ??
          (await tx.lotNumberReservation.findFirst({ where: { tenantId, lotNo: rendered }, select: { id: true } }))
      if (!used) return rendered
    }
    throw new Error("사용 가능한 번호를 찾지 못했습니다. 번호 규칙의 순번 자릿수를 확인해 주세요.")
  })
}
