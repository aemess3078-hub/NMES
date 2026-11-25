"use server"

import { getErrorMessage } from "@/lib/utils"
import { naturalLanguageQuery, isAIEnabled } from "@/lib/services/mes-ai.service"
import { getCurrentUser } from "@/lib/auth"

export async function sendAIChatMessage(message: string, context?: string) {
  // S-16: 로그인 사용자만. 테넌트는 세션 기준(기존 하드코딩 데모 테넌트 제거).
  const user = await getCurrentUser()
  if (!user) return { error: "로그인이 필요합니다." }
  const tenantId = user.tenantId
  if (!isAIEnabled()) {
    return { error: "AI 기능이 비활성화되어 있습니다." }
  }
  try {
    const reply = await naturalLanguageQuery(tenantId, message, context)
    return { reply }
  } catch (e: unknown) {
    const msg = getErrorMessage(e)
    return { error: msg }
  }
}

export async function checkAIStatus() {
  return { enabled: isAIEnabled() }
}
