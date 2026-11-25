"use server"


import { getTenantId, requireRole } from "@/lib/auth"
import { prisma } from "@/lib/db/prisma"
import { generateMaterialReceiptLotNoRuleAware } from "@/lib/lot-numbering/rule-aware"
import { computeNextMaterialReceiptLotNo } from "@/lib/lot-numbering/lot-reservation"
import type { CnsItemRuleContext } from "@/lib/lot-numbering/lot-rule-resolver"
import { Prisma, ReceivingInspectionResult } from "@prisma/client"
import { revalidatePath } from "next/cache"
import { requireLogin, requireResourcePermission } from "@/lib/auth/role-permissions"
import { lockPurchaseOrderItemsForUpdate } from "@/lib/quantity-concurrency"
import { recordAuditLog } from "@/lib/audit-log"
import { BUSINESS_NUMBER_MAX_ATTEMPTS, isUniqueConstraintError } from "@/lib/business-numbering"
import { assertWithinRemaining, validateReceivingQuantities } from "@/lib/receiving-quantity"
import { formatScaledQty, toScaledQty } from "@/lib/quantity-scale"
import { UserError, toUserMessage, sanitizeForLog, GENERIC_ERROR_MESSAGE } from "@/lib/errors/user-error"
import { allocateReceivingTxNo } from "@/lib/services/receiving-tx-number.service"
import {
  REQUEST_ID_PATTERN,
  claimReceivingRequest,
  computeReceivingRequestHash,
  linkReceivingRequest,
} from "@/lib/services/receiving-request.service"
import { AUTO_LOT_COLLISION, RequestConflictError, createReceivingInspectionInternal, type CreateReceivingInspectionInput, type CreateReceivingInspectionResult } from "./receiving.internal"
export type { CreateReceivingInspectionInput, CreateReceivingInspectionResult } from "./receiving.internal"



/** 특정 사이트에 속한 창고 목록 조회 (다이얼로그 창고 선택용) */
export async function getWarehousesForSite(siteId: string) {
  await requireLogin()
  const tenantId = await getTenantId()
  return prisma.warehouse.findMany({
    where: { siteId, tenantId },
    select: { id: true, code: true, name: true },
    orderBy: { code: "asc" },
  })
}


export async function createReceivingInspection(
  data: CreateReceivingInspectionInput,
): Promise<CreateReceivingInspectionResult> {
  try {
    await requireResourcePermission("PURCHASE_ORDER", "CREATE")
    return await createReceivingInspectionInternal(data)
  } catch (error) {
    if (error instanceof RequestConflictError) {
      return {
        success: false,
        code: "CONFLICT",
        message: "같은 요청 번호로 내용이 다른 입고가 이미 접수되었습니다. 화면을 새로고침한 뒤 다시 입력해 주세요.",
      }
    }
    // Next.js 프로덕션은 Server Action 이 throw 한 메시지를 지우므로 결과 객체로 돌려준다.
    // 사용자에게는 허용된 업무 메시지(UserError/한국어 업무 문구)만 보이고, 내부 오류(SQL·Prisma·스택)는 일반 안내로 대체한다.
    const message = toUserMessage(error, GENERIC_ERROR_MESSAGE)
    if (message === GENERIC_ERROR_MESSAGE) {
      console.error("[createReceivingInspection] internal error:", sanitizeForLog(error))
    }
    return { success: false, code: error instanceof UserError ? "VALIDATION" : "FAILED", message }
  }
}
