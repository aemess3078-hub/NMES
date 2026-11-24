"use server"

import { prisma } from "@/lib/db/prisma"
import { getTenantId } from "@/lib/auth"
import { requireResourcePermission } from "@/lib/auth/role-permissions"
import { isSchemaCompatibilityError } from "@/lib/db/prisma-error"

export type TagCurrentValueRow = {
  tagId: string
  tagCode: string
  displayName: string
  unit: string | null
  value: string
  numericValue: number | null
  quality: string
  timestamp: Date
  equipmentId: string
  equipmentName: string
}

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

// ─── Get current values for all tags of an equipment ──────────────────────────

export async function getCurrentTagValuesByEquipment(
  equipmentId: string
): Promise<TagCurrentValueRow[]> {
  try {
    const rows = await prisma.tagCurrentValue.findMany({
      where: {
        tag: {
          connection: { equipmentId },
          isActive: true,
          isEnabled: true,
          isVisible: true,
        },
      },
      include: {
        tag: {
          select: {
            tagCode: true,
            displayName: true,
            unit: true,
            connection: {
              select: {
                equipment: { select: { id: true, name: true } },
              },
            },
          },
        },
      },
      orderBy: { tag: { tagCode: "asc" } },
    })

    return rows.map((r) => ({
      tagId: r.tagId,
      tagCode: r.tag.tagCode,
      displayName: r.tag.displayName,
      unit: r.tag.unit,
      value: r.value,
      numericValue: r.numericValue !== null ? Number(r.numericValue) : null,
      quality: r.quality,
      timestamp: r.timestamp,
      equipmentId: r.tag.connection.equipment.id,
      equipmentName: r.tag.connection.equipment.name,
    }))
  } catch (error) {
    if (!isSchemaCompatibilityError(error)) throw error
    const rows = await prisma.tagCurrentValue.findMany({
      where: {
        tag: {
          connection: { equipmentId },
          isActive: true,
        },
      },
      include: {
        tag: {
          select: {
            tagCode: true,
            displayName: true,
            unit: true,
            connection: {
              select: {
                equipment: { select: { id: true, name: true } },
              },
            },
          },
        },
      },
      orderBy: { tag: { tagCode: "asc" } },
    })

    return rows.map((r) => ({
      tagId: r.tagId,
      tagCode: r.tag.tagCode,
      displayName: r.tag.displayName,
      unit: r.tag.unit,
      value: r.value,
      numericValue: r.numericValue !== null ? Number(r.numericValue) : null,
      quality: r.quality,
      timestamp: r.timestamp,
      equipmentId: r.tag.connection.equipment.id,
      equipmentName: r.tag.connection.equipment.name,
    }))
  }
}

// ─── Parameter page types ─────────────────────────────────────────────────────

export type ParameterRow = {
  tagId: string
  tagCode: string
  displayName: string
  category: string
  dataType: string
  unit: string | null
  plcAddress: string
  currentValue: string | null
  numericValue: number | null
  quality: string | null
  receivedAt: Date | null
  equipmentId: string
  equipmentCode: string
  equipmentName: string
}

export type ParameterPageSummary = {
  totalEquipment: number
  connectedEquipment: number
  totalTags: number
  receivedTags: number
  noValueTags: number
}

// ─── Get all active tags with current values (optional equipment filter) ────────
//   - includes tags WITHOUT a current value (미수신) unlike getCurrentTagValuesByEquipment

export async function getParameterRows(equipmentId?: string): Promise<ParameterRow[]> {
  const tenantId = await getTenantId()

  try {
    const tags = await prisma.dataTag.findMany({
      where: {
        isActive: true,
        isEnabled: true,
        isVisible: true,
        connection: {
          isActive: true,
          equipment: {
            tenantId,
            ...(equipmentId ? { id: equipmentId } : {}),
          },
        },
      },
      include: {
        currentValue: true,
        connection: {
          select: {
            equipment: { select: { id: true, code: true, name: true } },
          },
        },
      },
      orderBy: [
        { connection: { equipment: { code: "asc" } } },
        { category: "asc" },
        { tagCode: "asc" },
      ],
    })

    return tags.map((tag) => ({
      tagId: tag.id,
      tagCode: tag.tagCode,
      displayName: tag.displayName,
      category: tag.category as string,
      dataType: tag.dataType as string,
      unit: tag.unit,
      plcAddress: tag.plcAddress,
      currentValue: tag.currentValue?.value ?? null,
      numericValue:
        tag.currentValue?.numericValue != null
          ? Number(tag.currentValue.numericValue)
          : null,
      quality: tag.currentValue?.quality ?? null,
      receivedAt: tag.currentValue?.timestamp ?? null,
      equipmentId: tag.connection.equipment.id,
      equipmentCode: tag.connection.equipment.code,
      equipmentName: tag.connection.equipment.name,
    }))
  } catch (error) {
    if (!isSchemaCompatibilityError(error)) throw error
    const tags = await prisma.dataTag.findMany({
      where: {
        isActive: true,
        connection: {
          isActive: true,
          equipment: {
            tenantId,
            ...(equipmentId ? { id: equipmentId } : {}),
          },
        },
      },
      include: {
        currentValue: true,
        connection: {
          select: {
            equipment: { select: { id: true, code: true, name: true } },
          },
        },
      },
      orderBy: [
        { connection: { equipment: { code: "asc" } } },
        { category: "asc" },
        { tagCode: "asc" },
      ],
    })

    return tags.map((tag) => ({
      tagId: tag.id,
      tagCode: tag.tagCode,
      displayName: tag.displayName,
      category: tag.category as string,
      dataType: tag.dataType as string,
      unit: tag.unit,
      plcAddress: tag.plcAddress,
      currentValue: tag.currentValue?.value ?? null,
      numericValue:
        tag.currentValue?.numericValue != null
          ? Number(tag.currentValue.numericValue)
          : null,
      quality: tag.currentValue?.quality ?? null,
      receivedAt: tag.currentValue?.timestamp ?? null,
      equipmentId: tag.connection.equipment.id,
      equipmentCode: tag.connection.equipment.code,
      equipmentName: tag.connection.equipment.name,
    }))
  }
}

// ─── Summary stats for parameter page ─────────────────────────────────────────

export async function getParameterPageSummary(): Promise<ParameterPageSummary> {
  const tenantId = await getTenantId()

  let totalEquipment: number
  let connectedEquipment: number
  let totalTags: number
  let receivedTags: number

  try {
    ;[totalEquipment, connectedEquipment, totalTags, receivedTags] =
      await Promise.all([
        prisma.equipment.count({ where: { tenantId } }),
        prisma.equipment.count({
          where: { tenantId, connections: { some: { isActive: true } } },
        }),
        prisma.dataTag.count({
          where: {
            isActive: true,
            isEnabled: true,
            isVisible: true,
            connection: { isActive: true, equipment: { tenantId } },
          },
        }),
        prisma.tagCurrentValue.count({
          where: {
            tag: {
              isActive: true,
              isEnabled: true,
              isVisible: true,
              connection: { isActive: true, equipment: { tenantId } },
            },
          },
        }),
      ])
  } catch (error) {
    if (!isSchemaCompatibilityError(error)) throw error
    ;[totalEquipment, connectedEquipment, totalTags, receivedTags] =
      await Promise.all([
        prisma.equipment.count({ where: { tenantId } }),
        prisma.equipment.count({
          where: { tenantId, connections: { some: { isActive: true } } },
        }),
        prisma.dataTag.count({
          where: {
            isActive: true,
            connection: { isActive: true, equipment: { tenantId } },
          },
        }),
        prisma.tagCurrentValue.count({
          where: {
            tag: {
              isActive: true,
              connection: { isActive: true, equipment: { tenantId } },
            },
          },
        }),
      ])
  }

  return {
    totalEquipment,
    connectedEquipment,
    totalTags,
    receivedTags,
    noValueTags: Math.max(0, totalTags - receivedTags),
  }
}

// ─── Get current values for a specific list of tagIds ─────────────────────────

export async function getCurrentTagValuesByTags(
  tagIds: string[]
): Promise<TagCurrentValueRow[]> {
  if (tagIds.length === 0) return []

  try {
    const rows = await prisma.tagCurrentValue.findMany({
      where: {
        tagId: { in: tagIds },
        tag: {
          isActive: true,
          isEnabled: true,
          isVisible: true,
        },
      },
      include: {
        tag: {
          select: {
            tagCode: true,
            displayName: true,
            unit: true,
            connection: {
              select: {
                equipment: { select: { id: true, name: true } },
              },
            },
          },
        },
      },
      orderBy: { tag: { tagCode: "asc" } },
    })

    return rows.map((r) => ({
      tagId: r.tagId,
      tagCode: r.tag.tagCode,
      displayName: r.tag.displayName,
      unit: r.tag.unit,
      value: r.value,
      numericValue: r.numericValue !== null ? Number(r.numericValue) : null,
      quality: r.quality,
      timestamp: r.timestamp,
      equipmentId: r.tag.connection.equipment.id,
      equipmentName: r.tag.connection.equipment.name,
    }))
  } catch (error) {
    if (!isSchemaCompatibilityError(error)) throw error
    const rows = await prisma.tagCurrentValue.findMany({
      where: {
        tagId: { in: tagIds },
        tag: {
          isActive: true,
        },
      },
      include: {
        tag: {
          select: {
            tagCode: true,
            displayName: true,
            unit: true,
            connection: {
              select: {
                equipment: { select: { id: true, name: true } },
              },
            },
          },
        },
      },
      orderBy: { tag: { tagCode: "asc" } },
    })

    return rows.map((r) => ({
      tagId: r.tagId,
      tagCode: r.tag.tagCode,
      displayName: r.tag.displayName,
      unit: r.tag.unit,
      value: r.value,
      numericValue: r.numericValue !== null ? Number(r.numericValue) : null,
      quality: r.quality,
      timestamp: r.timestamp,
      equipmentId: r.tag.connection.equipment.id,
      equipmentName: r.tag.connection.equipment.name,
    }))
  }
}
