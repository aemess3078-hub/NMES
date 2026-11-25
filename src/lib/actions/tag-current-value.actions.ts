"use server"


import { prisma } from "@/lib/db/prisma"
import { getTenantId } from "@/lib/auth"
import { requireResourcePermission } from "@/lib/auth/role-permissions"
import { isSchemaCompatibilityError } from "@/lib/db/prisma-error"
import { type TagCurrentValueRow, type ParameterRow, type ParameterPageSummary } from "./tag-current-value.internal"
export type { TagCurrentValueRow, ParameterRow, ParameterPageSummary } from "./tag-current-value.internal"



// ─── Upsert latest value for a single tag ─────────────────────────────────────
// 로그인한 사용자(태그관리 UPDATE 권한)의 수동 보정용. 설비 수집(NCWatch 등 기계 간 연동)은
// 이 서버 액션이 아니라 전용 수집 경로(src/lib/ncwatch/transform.ts)를 사용하며 이 변경의 영향을 받지 않는다.

export async function upsertTagCurrentValue(
  tagId: string,
  value: string,
  numericValue: number | null,
  quality: string,
  timestamp: Date
): Promise<void> {
  await requireResourcePermission("TAG_MANAGEMENT", "UPDATE")

  if (typeof tagId !== "string" || tagId.length === 0) throw new Error("태그를 선택해주세요.")
  if (typeof value !== "string") throw new Error("올바르지 않은 태그 값입니다.")
  if (numericValue !== null && !Number.isFinite(numericValue)) throw new Error("올바르지 않은 숫자 값입니다.")
  if (!(timestamp instanceof Date) || Number.isNaN(timestamp.getTime())) throw new Error("올바르지 않은 시각입니다.")
  const tag = await prisma.dataTag.findUnique({ where: { id: tagId }, select: { id: true } })
  if (!tag) throw new Error("존재하지 않는 태그입니다.")

  await prisma.tagCurrentValue.upsert({
    where: { tagId },
    update: { value, numericValue, quality, timestamp },
    create: { tagId, value, numericValue, quality, timestamp },
  })
}
