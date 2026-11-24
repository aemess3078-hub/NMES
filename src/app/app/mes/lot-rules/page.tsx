import { notFound } from "next/navigation"
import { getNumberingRules, getCodeGroupsForBuilder } from "@/lib/actions/numbering-rule.actions"
import { NumberingRuleBuilder } from "./numbering-rule-builder"
import type { Token } from "@/lib/types/numbering-rule"
import { getCurrentUser, getTenantId } from "@/lib/auth"
import { canManageNumberingRules } from "@/lib/developer"

export const dynamic = "force-dynamic"

export default async function NumberingRulesPage() {
  const user = await getCurrentUser()
  // 번호 규칙 관리: Developer/OWNER/ADMIN (H-07). 메뉴·페이지·서버 액션이 같은 기준을 쓴다.
  if (!canManageNumberingRules(user)) notFound()
  const tenantId = await getTenantId()

  const [rules, codeGroups] = await Promise.all([
    getNumberingRules(tenantId),
    getCodeGroupsForBuilder(tenantId),
  ])

  const lotTokens: Token[] = rules.LOT ? (rules.LOT.tokens as Token[]) : []
  const serialTokens: Token[] = rules.SERIAL ? (rules.SERIAL.tokens as Token[]) : []

  return (
    <div className="space-y-8">
      <div>
        <h1 className="text-[26px] font-semibold tracking-tight">번호 규칙 관리</h1>
        <p className="text-[15px] text-muted-foreground mt-1">
          자재입고 LOT, 작업지시 제조번호, 제조번호가 없는 완제품 LOT의 자동 생성 규칙을 설정합니다. 품목에 직접 설정된 LOT 규칙이 있으면 품목 설정이 우선합니다.
        </p>
      </div>

      <div className="space-y-8">
        <NumberingRuleBuilder
          type="LOT"
          label="LOT 번호 규칙 (자재입고·제조번호 없는 완제품)"
          initialTokens={lotTokens}
          tenantId={tenantId}
          codeGroups={codeGroups}
        />
        <div className="border-t" />
        <NumberingRuleBuilder
          type="SERIAL"
          label="제조번호 규칙 (작업지시)"
          initialTokens={serialTokens}
          tenantId={tenantId}
          codeGroups={codeGroups}
        />
      </div>
    </div>
  )
}
