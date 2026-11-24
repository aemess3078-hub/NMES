"use server"

import { prisma } from "@/lib/db/prisma"
import { revalidatePath } from "next/cache"
import { SupportType, SupportStatus, SupportPriority } from "@prisma/client"
import { isMissingDbObjectError } from "@/lib/db/prisma-error"
import { getCurrentUser } from "@/lib/auth"
import { canHandleSupportRequests, canViewAllSupportRequests } from "@/lib/support-request-access"

const SUPPORT_TYPES: readonly string[] = Object.values(SupportType)
const SUPPORT_PRIORITIES: readonly string[] = Object.values(SupportPriority)
const SUPPORT_STATUSES: readonly string[] = Object.values(SupportStatus)

const TITLE_MAX_LENGTH = 200
const CONTENT_MAX_LENGTH = 10000

// ─── Types ────────────────────────────────────────────────────────────────────

export type SupportRequestItem = {
  id: string
  tenantId: string
  authorId: string
  authorName: string
  authorEmail: string
  type: SupportType
  priority: SupportPriority
  title: string
  content: string
  status: SupportStatus
  imageUrl: string | null
  answer: string | null
  adminNote: string | null
  handledById: string | null
  handledByName: string | null
  handledAt: string | null   // ISO string
  createdAt: string          // ISO string
  updatedAt: string          // ISO string
}

// 작성자(authorId)·테넌트(tenantId)는 클라이언트 입력을 신뢰하지 않고 로그인 세션에서 가져온다.
export type CreateSupportRequestInput = {
  type: SupportType
  priority: SupportPriority
  title: string
  content: string
  imageUrl?: string | null
}

export type UpdateSupportRequestInput = {
  id: string
  status?: SupportStatus
  answer?: string | null
  adminNote?: string | null
}

// ─── Helpers ──────────────────────────────────────────────────────────────────

function toItem(row: {
  id: string
  tenantId: string
  authorId: string
  type: SupportType
  priority: SupportPriority
  title: string
  content: string
  status: SupportStatus
  imageUrl: string | null
  answer: string | null
  adminNote: string | null
  handledById: string | null
  handledAt: Date | null
  createdAt: Date
  updatedAt: Date
  author: { name: string; email: string }
  handledBy: { name: string } | null
}): SupportRequestItem {
  return {
    id: row.id,
    tenantId: row.tenantId,
    authorId: row.authorId,
    authorName: row.author.name,
    authorEmail: row.author.email,
    type: row.type,
    priority: row.priority,
    title: row.title,
    content: row.content,
    status: row.status,
    imageUrl: row.imageUrl,
    answer: row.answer,
    adminNote: row.adminNote,
    handledById: row.handledById,
    handledByName: row.handledBy?.name ?? null,
    handledAt: row.handledAt?.toISOString() ?? null,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  }
}

// ─── 조회 ──────────────────────────────────────────────────────────────────────

/**
 * 요청사항 목록 조회
 * - 관리자/개발자(isAdmin=true): 전체 조회
 * - 일반 사용자: 본인 요청만 조회
 */
export async function getSupportRequests(
  _tenantId: string,
  _currentProfileId: string,
  _isAdmin: boolean,
): Promise<SupportRequestItem[]> {
  // 인자(tenantId/profileId/isAdmin)는 클라이언트가 임의로 바꿔 호출할 수 있으므로 쓰지 않고,
  // 로그인 세션에서 사용자·테넌트·조회 범위를 다시 결정한다. (시그니처는 기존 호출부 호환용으로 유지)
  const user = await getCurrentUser()
  if (!user) throw new Error("UNAUTHORIZED")
  const canViewAll = canViewAllSupportRequests(user)
  try {
    const rows = await prisma.supportRequest.findMany({
      where: {
        tenantId: user.tenantId,
        ...(canViewAll ? {} : { authorId: user.profileId }),
      },
      include: {
        author: { select: { name: true, email: true } },
        handledBy: { select: { name: true } },
      },
      orderBy: { createdAt: "desc" },
    })
    return rows.map(toItem)
  } catch (error) {
    if (isMissingDbObjectError(error)) return []
    throw error
  }
}

export async function getSupportRequestById(id: string): Promise<SupportRequestItem | null> {
  const user = await getCurrentUser()
  if (!user) throw new Error("UNAUTHORIZED")
  try {
    const row = await prisma.supportRequest.findFirst({
      where: {
        id,
        tenantId: user.tenantId,
        ...(canViewAllSupportRequests(user) ? {} : { authorId: user.profileId }),
      },
      include: {
        author: { select: { name: true, email: true } },
        handledBy: { select: { name: true } },
      },
    })
    return row ? toItem(row) : null
  } catch (error) {
    if (isMissingDbObjectError(error)) return null
    throw error
  }
}

// ─── 등록 ──────────────────────────────────────────────────────────────────────

export async function createSupportRequest(
  input: CreateSupportRequestInput,
): Promise<SupportRequestItem> {
  // 로그인한 모든 역할이 등록 가능. 작성자·테넌트는 세션에서 결정한다(클라이언트 값 무시).
  const user = await getCurrentUser()
  if (!user) throw new Error("UNAUTHORIZED")

  const title = String(input.title ?? "").trim()
  const content = String(input.content ?? "").trim()
  if (!title) throw new Error("제목을 입력해주세요.")
  if (!content) throw new Error("상세 내용을 입력해주세요.")
  if (title.length > TITLE_MAX_LENGTH) throw new Error(`제목은 ${TITLE_MAX_LENGTH}자 이하로 입력해주세요.`)
  if (content.length > CONTENT_MAX_LENGTH) throw new Error(`상세 내용은 ${CONTENT_MAX_LENGTH}자 이하로 입력해주세요.`)
  if (!SUPPORT_TYPES.includes(input.type)) throw new Error("올바르지 않은 요청 유형입니다.")
  if (!SUPPORT_PRIORITIES.includes(input.priority)) throw new Error("올바르지 않은 우선순위입니다.")

  const row = await prisma.supportRequest.create({
    data: {
      tenantId: user.tenantId,
      authorId: user.profileId,
      type: input.type,
      priority: input.priority,
      title,
      content,
      imageUrl: input.imageUrl ?? null,
      status: "OPEN",
    },
    include: {
      author: { select: { name: true, email: true } },
      handledBy: { select: { name: true } },
    },
  })
  revalidatePath("/app/mes/support-requests")
  return toItem(row)
}

// ─── 상태/답변 수정 (관리자 전용) ────────────────────────────────────────────────

export async function updateSupportRequest(
  input: UpdateSupportRequestInput,
): Promise<SupportRequestItem> {
  // 공식 답변·처리상태 변경은 Developer 전용(H-25). 처리자(handledById)는 세션 사용자로 기록한다.
  const user = await getCurrentUser()
  if (!user) throw new Error("UNAUTHORIZED")
  if (!canHandleSupportRequests(user)) throw new Error("FORBIDDEN")

  if (input.status !== undefined && !SUPPORT_STATUSES.includes(input.status)) {
    throw new Error("올바르지 않은 처리 상태입니다.")
  }

  const existing = await prisma.supportRequest.findFirst({
    where: { id: input.id, tenantId: user.tenantId },
    select: { id: true },
  })
  if (!existing) throw new Error("요청사항을 찾을 수 없습니다.")

  const now = new Date()
  const isResolved =
    input.status === "ANSWERED" ||
    input.status === "COMPLETED"

  const row = await prisma.supportRequest.update({
    where: { id: existing.id },
    data: {
      ...(input.status !== undefined && { status: input.status }),
      ...(input.answer !== undefined && { answer: input.answer }),
      ...(input.adminNote !== undefined && { adminNote: input.adminNote }),
      handledById: user.profileId,
      ...(isResolved && { handledAt: now }),
    },
    include: {
      author: { select: { name: true, email: true } },
      handledBy: { select: { name: true } },
    },
  })
  revalidatePath("/app/mes/support-requests")
  return toItem(row)
}
