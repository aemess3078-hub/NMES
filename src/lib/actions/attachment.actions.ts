"use server"


import { PermissionAction } from "@prisma/client"
import { prisma } from "@/lib/db/prisma"
import { requireRole, getTenantId, type CurrentUser } from "@/lib/auth"
import { revalidatePath } from "next/cache"
import { getErrorMessage } from "@/lib/utils"
import { createAttachmentSignedUrl, deleteAttachmentFile } from "@/lib/storage/attachment-storage"
import {
  ATTACHMENT_ENTITY_TYPES,
  getAttachmentPermissionResource,
  isValidAttachmentEntityType,
  serializeAttachmentRow,
  type AttachmentEntityType,
  type AttachmentRow,
} from "./attachment.helpers"
import {
  getCurrentPermissionSnapshot,
  getResourcePermissionFlags,
  hasResourcePermission,
  requireResourcePermission,
  type ResourcePermissionFlags,
} from "@/lib/auth/role-permissions"
import { MENU_NAME, ATTACHMENT_PARENT_DELETE_MESSAGE, revalidateAttachmentPaths, getRequiredAttachmentResource, getReadableAttachmentTypes, workOrderLabel, buildEntityLabelMap, type AttachmentPermissionAction, type AttachmentCountClient, type AttachmentFilter } from "./attachment.internal"
import { assertAttachmentEntityOwnership, assertAttachmentDeleteAllowed, recordAttachmentStorageCleanupFailure } from "./attachment.internal"
export type { AttachmentRow, AttachmentEntityType }
export type { AttachmentFilter } from "./attachment.internal"



export async function requireAttachmentEntityPermission(
  entityType: AttachmentEntityType,
  action: AttachmentPermissionAction,
  user?: CurrentUser | null
): Promise<CurrentUser> {
  return requireResourcePermission(getRequiredAttachmentResource(entityType), action, user)
}


export async function getAttachmentPermissionFlags(entityType: AttachmentEntityType): Promise<ResourcePermissionFlags> {
  await requireRole("VIEWER")
  const snapshot = await getCurrentPermissionSnapshot()
  return getResourcePermissionFlags(snapshot, getRequiredAttachmentResource(entityType))
}


export async function getAttachments(filter: AttachmentFilter = {}): Promise<AttachmentRow[]> {
  const actor = await requireRole("VIEWER")
  const tenantId = await getTenantId()
  const snapshot = await getCurrentPermissionSnapshot(actor)

  let readableTypes: AttachmentEntityType[]
  if (filter.entityType) {
    if (!isValidAttachmentEntityType(filter.entityType)) throw new Error("지원하지 않는 업무유형입니다.")
    if (!hasResourcePermission(snapshot, getRequiredAttachmentResource(filter.entityType), "READ")) {
      throw new Error("이 기능을 사용할 권한이 없습니다.")
    }
    if (filter.entityId) await assertAttachmentEntityOwnership(filter.entityType, filter.entityId, tenantId)
    readableTypes = [filter.entityType]
  } else {
    readableTypes = await getReadableAttachmentTypes(actor)
    if (readableTypes.length === 0) return []
  }

  const records = await prisma.attachment.findMany({
    where: {
      tenantId,
      entityType: { in: readableTypes },
      ...(filter.entityId && { entityId: filter.entityId }),
      ...(filter.extension && { fileName: { endsWith: `.${filter.extension}`, mode: "insensitive" } }),
      ...(filter.from && { createdAt: { gte: new Date(`${filter.from}T00:00:00.000`) } }),
      ...(filter.to && { createdAt: { lte: new Date(`${filter.to}T23:59:59.999`) } }),
    },
    select: {
      id: true,
      entityType: true,
      entityId: true,
      fileName: true,
      mimeType: true,
      fileSize: true,
      description: true,
      uploadedById: true,
      uploadedBy: { select: { name: true } },
      createdAt: true,
    },
    orderBy: { createdAt: "desc" },
  })

  const labelMap = await buildEntityLabelMap(tenantId, records)
  return records.map((record) => {
    const row = serializeAttachmentRow(record, labelMap)
    return {
      ...row,
      canDelete: isValidAttachmentEntityType(record.entityType)
        ? hasResourcePermission(snapshot, getRequiredAttachmentResource(record.entityType), "DELETE")
        : false,
    }
  })
}


export async function getAttachmentDownloadUrl(id: string): Promise<{ url: string; fileName: string }> {
  await requireRole("VIEWER")
  const tenantId = await getTenantId()

  const attachment = await prisma.attachment.findFirst({ where: { id, tenantId } })
  if (!attachment) throw new Error("첨부파일을 찾을 수 없습니다.")
  if (!isValidAttachmentEntityType(attachment.entityType)) throw new Error("지원하지 않는 업무유형입니다.")

  await requireAttachmentEntityPermission(attachment.entityType, "READ")
  await assertAttachmentEntityOwnership(attachment.entityType, attachment.entityId, tenantId)

  const url = await createAttachmentSignedUrl(attachment.storagePath, 60)
  return { url, fileName: attachment.fileName }
}


export async function deleteAttachment(id: string): Promise<{ ok: boolean; error?: string }> {
  try {
    const actor = await requireRole("OPERATOR")
    const tenantId = await getTenantId()

    const attachment = await prisma.attachment.findFirst({ where: { id, tenantId } })
    if (!attachment) throw new Error("첨부파일을 찾을 수 없습니다.")
    if (!isValidAttachmentEntityType(attachment.entityType)) throw new Error("지원하지 않는 업무유형입니다.")

    await requireAttachmentEntityPermission(attachment.entityType, "DELETE", actor)
    await assertAttachmentEntityOwnership(attachment.entityType, attachment.entityId, tenantId)
    await assertAttachmentDeleteAllowed(attachment.entityType, attachment.entityId, tenantId)

    await prisma.$transaction(async (tx) => {
      const result = await tx.attachment.deleteMany({ where: { id, tenantId } })
      if (result.count === 0) throw new Error("첨부파일을 찾을 수 없습니다.")
      await tx.auditLog.create({
        data: {
          tenantId,
          actorId: actor.id,
          actorLabel: actor.name,
          entityType: "Attachment",
          entityId: id,
          action: "DELETE",
          beforeData: {
            fileName: attachment.fileName,
            fileSize: attachment.fileSize,
            storagePath: attachment.storagePath,
            entityType: attachment.entityType,
            entityId: attachment.entityId,
          },
          menuName: MENU_NAME,
        },
      })
    })

    const storageResult = await deleteAttachmentFile(attachment.storagePath)
    if (!storageResult.ok) {
      await recordAttachmentStorageCleanupFailure({
        tenantId,
        actor,
        attachment,
        error: storageResult.error ?? "Storage cleanup failed",
      })
    }

    revalidateAttachmentPaths()
    return { ok: true }
  } catch (e) {
    return { ok: false, error: getErrorMessage(e) }
  }
}
