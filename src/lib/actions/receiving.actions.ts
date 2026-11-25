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

export type CreateReceivingInspectionInput = {
  /** 멱등성 키(B-14). 같은 입고를 다시 보낼 때(응답 유실·재시도) 같은 값을 보낸다. 8~128자 영숫자/-/_ */
  requestId: string
  purchaseOrderItemId: string
  purchaseOrderId: string
  warehouseId: string          // 사용자가 명시적으로 선택한 창고
  siteId: string               // PO의 사이트 (서버 검증용)
  inspectorId?: string
  /** 수량은 사용자가 입력한 문자열 그대로 보내는 것을 권장한다(소수점 6자리, 부동소수점 오차 방지). */
  receivedQty: number | string
  acceptedQty: number | string
  rejectedQty: number | string
  result: ReceivingInspectionResult
  note?: string
  lotNo?: string               // 입력 시 해당 LOT 사용, 미입력 + isLotTracked 시 자동생성
  lotReservationId?: string    // 자동채번 미리보기(reserveReceivingLotNumber)로 발급받은 예약 id
  // 하위 호환용 (무시됨)
  tenantId?: string
}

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

/** 원자재 LOT 번호 자동생성 헬퍼.
 * CNS quick rule: YY + month letter(A-L) + DD + "-" + daily sequence.
 * 수동 LOT 입력은 createReceivingInspection에서 우선 처리한다.
 */
export async function generateReceivingLotNo(
  tenantId: string,
  itemContext: CnsItemRuleContext = {},
  sequenceOffset = 0,
): Promise<string> {
  return generateMaterialReceiptLotNoRuleAware(prisma, tenantId, itemContext, new Date(), sequenceOffset)
}

const AUTO_LOT_COLLISION = "AUTO_LOT_COLLISION"

export type CreateReceivingInspectionResult =
  | { success: true; message?: string; replayed?: boolean; receivingInspectionId?: string }
  | { success: false; message: string; code?: "CONFLICT" | "VALIDATION" | "FAILED" }

class RequestConflictError extends Error {
  constructor() {
    super("REQUEST_CONFLICT")
    Object.setPrototypeOf(this, RequestConflictError.prototype)
  }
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

async function createReceivingInspectionInternal(
  data: CreateReceivingInspectionInput,
): Promise<CreateReceivingInspectionResult> {
  const user = await requireRole("OPERATOR")
  const tenantId = user.tenantId

  // ── 0. 요청 형식 · 수량 검증 (정수 연산, 오차 허용 없음) ─────────────────────
  if (typeof data.requestId !== "string" || !REQUEST_ID_PATTERN.test(data.requestId)) {
    throw new UserError("입고 요청 식별자가 올바르지 않습니다. 화면을 새로고침한 뒤 다시 시도해 주세요.")
  }
  const quantities = validateReceivingQuantities({
    receivedQty: data.receivedQty,
    acceptedQty: data.acceptedQty,
    rejectedQty: data.rejectedQty,
  })
  const receivedQtyText = formatScaledQty(quantities.received)
  const acceptedQtyText = formatScaledQty(quantities.accepted)
  const rejectedQtyText = formatScaledQty(quantities.rejected)

  // 멱등성 해시: 같은 requestId 로 "같은 내용"이 다시 오면 기존 결과를 돌려주고, 다르면 충돌.
  const requestHash = computeReceivingRequestHash({
    purchaseOrderId: data.purchaseOrderId,
    purchaseOrderItemId: data.purchaseOrderItemId,
    warehouseId: data.warehouseId,
    receivedQty: receivedQtyText,
    acceptedQty: acceptedQtyText,
    rejectedQty: rejectedQtyText,
    result: data.result,
    note: data.note?.trim() ?? "",
    lotNo: data.lotNo?.trim() ?? "",
    lotReservationId: data.lotReservationId ?? "",
    inspectorId: data.inspectorId ?? "",
  })

  // 이미 처리된 요청(응답 유실 후 재전송)은 발주 상태·잔량 검증보다 먼저 확인한다.
  // 마지막 입고가 끝나 발주가 RECEIVED 가 되었거나 잔량이 0 이어도, 같은 요청의 재전송은 오류가 아니라 기존 결과를 돌려줘야 한다.
  const earlier = await prisma.receivingRequest.findUnique({
    where: { tenantId_requestId: { tenantId, requestId: data.requestId } },
    select: { requestHash: true, receivingInspectionId: true },
  })
  if (earlier) {
    if (earlier.requestHash !== requestHash) throw new RequestConflictError()
    return {
      success: true,
      replayed: true,
      receivingInspectionId: earlier.receivingInspectionId ?? undefined,
      message: "이미 처리된 입고 요청입니다.",
    }
  }

  // ── 1. 창고 존재 및 테넌트 소속 확인 ──────────────────────────────────────
  const warehouse = await prisma.warehouse.findFirst({
    where: { id: data.warehouseId, tenantId },
  })
  if (!warehouse) {
    throw new UserError("선택한 창고를 찾을 수 없습니다.")
  }

  // ── 2. PO 품목 조회 (isLotTracked 포함) 및 사이트-창고 정합성 검증 ────────
  const purchaseOrderItem = await prisma.purchaseOrderItem.findFirst({
    where: { id: data.purchaseOrderItemId, purchaseOrder: { tenantId } },
    include: {
      purchaseOrder: { select: { id: true, siteId: true, status: true } },
      item: {
        select: {
          code: true,
          itemType: true,
          lotNumberingType: true,
          lotPrefix: true,
          manualLotPolicy: true,
          isLotTracked: true,
          uom: true,
          itemGroup: { select: { code: true } },
          category: { select: { code: true } },
        },
      },
    },
  })
  if (!purchaseOrderItem) {
    throw new UserError("발주 품목을 찾을 수 없습니다.")
  }
  // 다른 발주의 purchaseOrderId 를 지정해 입고/상태 갱신이 엉뚱한 발주에 반영되는 것을 막는다.
  if (purchaseOrderItem.purchaseOrder.id !== data.purchaseOrderId) {
    throw new UserError("발주 품목이 해당 발주에 속해 있지 않습니다.")
  }
  if (purchaseOrderItem.purchaseOrder.status !== "ORDERED" && purchaseOrderItem.purchaseOrder.status !== "PARTIAL_RECEIVED") {
    throw new UserError("입고할 수 없는 발주 상태입니다. 발주 상태를 확인해 주세요.")
  }
  const poSiteId = purchaseOrderItem.purchaseOrder.siteId
  if (warehouse.siteId !== poSiteId) {
    throw new UserError(
      `입고 창고의 사이트가 발주 사이트와 다릅니다. ` +
      `창고는 반드시 발주의 사이트에 속해야 합니다.`
    )
  }

  // 잔량은 트랜잭션 안(잠금 후)에서 다시 검증한다. 여기서는 빠른 실패용 사전 검증.
  assertWithinRemaining(quantities.received, purchaseOrderItem.qty, purchaseOrderItem.receivedQty, purchaseOrderItem.item.uom)

  const isLotTracked = purchaseOrderItem.item.isLotTracked ?? false

  // ── 3. LOT 번호 결정 ───────────────────────────────────────────────────────
  // isLotTracked=false → 입력값 무시, 항상 null (비LOT 출고 흐름 보존)
  // isLotTracked=true  → 아래 4가지 모드 중 하나
  //   RESERVED: 자동채번 미리보기(lotReservationId)로 확정된 번호 그대로 사용
  //   MANUAL:   공급사 LOT 직접 입력
  //   AUTO:     미입력(또는 DISABLED 정책) → 입고 확정 시 서버가 즉시 채번
  //   NONE:     비LOT 품목
  const manualLotNo = isLotTracked ? data.lotNo?.trim() || null : null
  const manualLotPolicy = purchaseOrderItem.item.manualLotPolicy ?? "ALLOWED"
  const lotNumberingType = purchaseOrderItem.item.lotNumberingType ?? "DEFAULT"
  const shouldIgnoreManualLotNo = manualLotPolicy === "DISABLED"
  if (isLotTracked && (lotNumberingType === "MANUAL" || manualLotPolicy === "REQUIRED") && !manualLotNo) {
    throw new UserError("LOT 번호를 직접 입력해야 하는 품목입니다.")
  }

  type LotResolutionMode = "NONE" | "AUTO" | "MANUAL" | "RESERVED"
  let lotResolutionMode: LotResolutionMode
  if (!isLotTracked) {
    lotResolutionMode = "NONE"
  } else if (data.lotReservationId) {
    // 유효한 예약(자동채번 미리보기)이 있으면 정책(ALLOWED/DISABLED)과 무관하게 그 번호를 그대로 사용한다.
    // reserveReceivingLotNumber 자체가 REQUIRED/MANUAL 품목에는 예약 발급을 거부하므로 안전하다.
    // 이미 라벨이 출력됐을 수 있으므로 미리보기 번호와 실제 저장 번호가 달라지면 안 된다.
    lotResolutionMode = "RESERVED"
  } else if (shouldIgnoreManualLotNo) {
    // DISABLED 정책 + 예약 미사용 → 입력값과 무관하게 서버가 즉시 자동 발행한다.
    lotResolutionMode = "AUTO"
  } else if (manualLotNo) {
    lotResolutionMode = "MANUAL"
  } else {
    lotResolutionMode = "AUTO"
  }

  const itemRuleContext: CnsItemRuleContext = {
    itemCode: purchaseOrderItem.item.code,
    itemGroupCode: purchaseOrderItem.item.itemGroup?.code,
    itemCategoryCode: purchaseOrderItem.item.category?.code,
    itemType: purchaseOrderItem.item.itemType,
    lotNumberingType,
    lotPrefix: purchaseOrderItem.item.lotPrefix,
    manualLotPolicy,
  }

  // ── 4. 트랜잭션 처리 ───────────────────────────────────────────────────────
  // AUTO LOT 만 충돌 시 재시도(최대 5회). RESERVED/MANUAL/NONE 은 재시도 없이 그대로 확정하거나 실패시킨다.
  // 입고 거래번호는 트랜잭션 안에서 advisory lock 으로 채번하므로(A-02) 더 이상 번호 충돌로 재시도하지 않는다.
  //
  // AUTO 경로도 LotNumberReservation 을 "단일 발행 원장"으로 사용한다: 번호를 계산한 뒤 곧바로
  // 같은 트랜잭션 안에서 CONSUMED 상태로 예약 행을 만들어(=원자적 클레임) Lot 을 생성한다.
  const maxAttempts = lotResolutionMode === "AUTO" ? BUSINESS_NUMBER_MAX_ATTEMPTS : 1
  let outcome: { replayed: boolean; receivingInspectionId: string | null } = { replayed: false, receivingInspectionId: null }

  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    try {
      await prisma.$transaction(async (tx) => {
        // 4-A. 발주품목 행 잠금을 가장 먼저 잡는다. claim INSERT 의 FK 검사가 같은 행에 KEY SHARE 잠금을 걸기 때문에,
        //      잠금 없이 claim 부터 넣으면 동시 요청끼리 KEY SHARE → FOR UPDATE 승격에서 교착이 생긴다(실DB 테스트로 확인).
        await lockPurchaseOrderItemsForUpdate(tx, tenantId, [data.purchaseOrderItemId])

        // 4-B. 멱등성 claim — 같은 트랜잭션에서. 같은 requestId 의 동시 요청은 위 잠금에서 순서대로 처리된다.
        const claim = await claimReceivingRequest(tx, {
          tenantId,
          requestId: data.requestId,
          requestHash,
          purchaseOrderItemId: data.purchaseOrderItemId,
        })
        if (claim.kind === "CONFLICT") throw new RequestConflictError()
        if (claim.kind === "REPLAY") {
          outcome = { replayed: true, receivingInspectionId: claim.receivingInspectionId }
          return
        }

        const lockedPurchaseOrderItem = await tx.purchaseOrderItem.findFirst({
          where: {
            id: data.purchaseOrderItemId,
            purchaseOrder: { tenantId },
          },
          select: {
            qty: true,
            receivedQty: true,
            closedQty: true,
            item: { select: { uom: true } },
            purchaseOrder: { select: { status: true } },
          },
        })
        if (!lockedPurchaseOrderItem) {
          throw new UserError("발주 품목을 찾을 수 없습니다.")
        }
        // D-08: 잠금을 잡은 뒤 발주 상태를 다시 확인한다(그 사이 미납 잔량이 종결됐을 수 있다). 종결·취소·입고완료 발주에는 입고하지 않는다.
        if (lockedPurchaseOrderItem.purchaseOrder.status !== "ORDERED" && lockedPurchaseOrderItem.purchaseOrder.status !== "PARTIAL_RECEIVED") {
          throw new UserError("입고할 수 없는 발주 상태입니다. 발주 상태를 확인해 주세요.")
        }
        // 유효 잔량 = 발주 - 입고 - 종결(D-08). 종결수량은 입고 가능 잔량에서 뺀다.
        assertWithinRemaining(quantities.received, lockedPurchaseOrderItem.qty, formatScaledQty(toScaledQty(lockedPurchaseOrderItem.receivedQty) + toScaledQty(lockedPurchaseOrderItem.closedQty)), lockedPurchaseOrderItem.item.uom)

        let consumedReservationId: string | null = null
        let resolvedLotNo: string | null = null

        // 4-0. 자동채번 미리보기(RESERVED) 검증 — 예약이 유효할 때만 그 번호를 그대로 사용한다.
        //      임의로 다른 순번을 대신 발행하지 않는다: 이미 라벨이 출력됐을 수 있기 때문.
        if (lotResolutionMode === "RESERVED") {
          resolvedLotNo = manualLotNo
          const reservation = await tx.lotNumberReservation.findFirst({
            where: { id: data.lotReservationId!, tenantId },
          })
          if (
            !reservation ||
            reservation.itemId !== purchaseOrderItem.itemId ||
            reservation.purchaseOrderItemId !== data.purchaseOrderItemId ||
            reservation.lotNo !== resolvedLotNo
          ) {
            throw new UserError("자동채번 예약이 만료되었습니다. 다시 자동채번한 후 라벨을 출력해주세요.")
          }
          if (reservation.status === "RESERVED" && reservation.expiresAt < new Date()) {
            // lazy expiration: 검증 시점에 만료가 확인되면 그 자리에서 정리한다.
            //   - 라벨 미출력: 행 삭제(번호 재사용 가능) / 라벨 출력됨: EXPIRED로 남김(번호 영구 재사용 금지)
            if (reservation.printedAt) {
              await tx.lotNumberReservation.update({
                where: { id: reservation.id },
                data: { status: "EXPIRED" },
              })
            } else {
              await tx.lotNumberReservation.delete({ where: { id: reservation.id } })
            }
            throw new UserError("자동채번 예약이 만료되었습니다. 다시 자동채번한 후 라벨을 출력해주세요.")
          }
          if (reservation.status !== "RESERVED") {
            throw new UserError("자동채번 예약이 만료되었습니다. 다시 자동채번한 후 라벨을 출력해주세요.")
          }
          consumedReservationId = reservation.id
        }

        // 4-0-B. MANUAL: 다른 발주품목이 예약(RESERVED, 미만료) 중인 번호를 그대로 수동입력하면 차단
        if (lotResolutionMode === "MANUAL") {
          resolvedLotNo = manualLotNo
          const conflictingReservation = await tx.lotNumberReservation.findFirst({
            where: {
              tenantId,
              lotNo: resolvedLotNo!,
              status: "RESERVED",
              purchaseOrderItemId: { not: data.purchaseOrderItemId },
            },
          })
          if (conflictingReservation && conflictingReservation.expiresAt > new Date()) {
            throw new UserError(
              `LOT 번호 '${resolvedLotNo}'는 다른 입고 건에 예약되어 있습니다. 잠시 후 다시 시도해주세요.`
            )
          }
        }

        // 4-0-C. AUTO: 번호 계산과 "예약 원장에 CONSUMED로 즉시 클레임"을 같은 트랜잭션에서 원자적으로 수행.
        //        claim insert가 unique 충돌(P2002)나면 트랜잭션 전체가 롤백되고 바깥 루프가 다음 attempt로 재시도한다.
        if (lotResolutionMode === "AUTO") {
          resolvedLotNo = await computeNextMaterialReceiptLotNo(tx, tenantId, itemRuleContext, new Date(), attempt, true)
          const claimed = await tx.lotNumberReservation.create({
            data: {
              tenantId,
              itemId: purchaseOrderItem.itemId,
              purchaseOrderId: data.purchaseOrderId,
              purchaseOrderItemId: data.purchaseOrderItemId,
              lotNo: resolvedLotNo,
              status: "CONSUMED",
              reservedBy: user.id,
              expiresAt: new Date(),
              consumedAt: new Date(),
            },
          })
          consumedReservationId = claimed.id
        }

        // 4-1. LOT 조회 또는 생성
        let lotId: string | null = null
        if (resolvedLotNo) {
          const existingLot = await tx.lot.findFirst({
            where: { tenantId, lotNo: resolvedLotNo },
          })
          if (existingLot) {
            if (existingLot.itemId !== purchaseOrderItem.itemId) {
              throw new UserError(
                `LOT 번호 '${resolvedLotNo}'는 다른 품목에 이미 사용 중입니다. 다른 번호를 입력해주세요.`
              )
            }
            if (lotResolutionMode === "AUTO") {
              throw new Error(AUTO_LOT_COLLISION)
            }
            lotId = existingLot.id
          } else {
            const newLot = await tx.lot.create({
              data: {
                tenantId,
                itemId: purchaseOrderItem.itemId,
                lotNo: resolvedLotNo,
                status: "ACTIVE",
                manufactureDate: new Date(),
              },
            })
            lotId = newLot.id
          }
        }

        // 4-1-B. 예약을 사용했다면 실제 Lot 생성과 같은 트랜잭션에서 CONSUMED 처리
        //        (트랜잭션이 실패하면 이 갱신도 함께 롤백되어 "입고 실패 시 CONSUMED 처리 금지"가 보장된다)
        if (consumedReservationId) {
          await tx.lotNumberReservation.update({
            where: { id: consumedReservationId },
            data: { status: "CONSUMED", consumedAt: new Date() },
          })
        }

        // 4-2. ReceivingInspection 생성 (수량은 정규화된 문자열 → Decimal(18,6) 정확 저장)
        const inspection = await tx.receivingInspection.create({
          data: {
            purchaseOrderItemId: data.purchaseOrderItemId,
            inspectorId: data.inspectorId ?? null,
            receivedQty: receivedQtyText,
            acceptedQty: acceptedQtyText,
            rejectedQty: rejectedQtyText,
            result: data.result,
            note: data.note,
          },
        })
        await linkReceivingRequest(tx, { claimId: claim.claimId, receivingInspectionId: inspection.id })

        // 4-3. PurchaseOrderItem.receivedQty 갱신
        await tx.purchaseOrderItem.update({
          where: { id: data.purchaseOrderItemId },
          data: { receivedQty: { increment: acceptedQtyText } },
        })

        // 4-4. InventoryBalance 갱신 (합격 수량만)
        let txNo: string | null = null
        if (quantities.accepted > BigInt(0)) {
          // 입고 거래번호 채번 + 같은 날 입고 직렬화(advisory lock). 재고행 조회·생성 전에 잡는다.
          txNo = await allocateReceivingTxNo(tx, tenantId)
          const existingBalance = await tx.inventoryBalance.findFirst({
            where: {
              tenantId,
              itemId: purchaseOrderItem.itemId,
              warehouseId: warehouse.id,
              lotId,
            },
          })
          if (existingBalance) {
            await tx.inventoryBalance.update({
              where: { id: existingBalance.id },
              data: {
                qtyOnHand: { increment: acceptedQtyText },
                qtyAvailable: { increment: acceptedQtyText },
              },
            })
          } else {
            await tx.inventoryBalance.create({
              data: {
                tenantId,
                siteId: warehouse.siteId,
                itemId: purchaseOrderItem.itemId,
                warehouseId: warehouse.id,
                lotId,
                qtyOnHand: acceptedQtyText,
                qtyAvailable: acceptedQtyText,
                qtyHold: 0,
              },
            })
          }

          // 4-5. InventoryTransaction 생성
          await tx.inventoryTransaction.create({
            data: {
              tenantId,
              itemId: purchaseOrderItem.itemId,
              lotId,
              toLocationId: warehouse.id,
              txNo,
              txType: "RECEIPT",
              qty: acceptedQtyText,
              refType: "PURCHASE_ORDER",
              refId: data.purchaseOrderId,
              note: resolvedLotNo ? `LOT 입고: ${resolvedLotNo}` : (data.note ?? null),
            },
          })
        }

        // 4-6. PurchaseOrder 상태 갱신
        const allItems = await tx.purchaseOrderItem.findMany({
          where: { purchaseOrderId: data.purchaseOrderId },
        })
        const fullyReceived = allItems.every((i) => Number(i.receivedQty) >= Number(i.qty))
        if (fullyReceived) {
          await tx.purchaseOrder.update({
            where: { id: data.purchaseOrderId },
            data: { status: "RECEIVED" },
          })
        } else if (allItems.some((i) => Number(i.receivedQty) > 0)) {
          await tx.purchaseOrder.update({
            where: { id: data.purchaseOrderId },
            data: { status: "PARTIAL_RECEIVED" },
          })
        }
        await recordAuditLog(tx, {
          tenantId,
          actor: user,
          entityType: "ReceivingInspection",
          entityId: inspection.id,
          action: "CREATE",
          afterData: {
            requestId: data.requestId,
            purchaseOrderId: data.purchaseOrderId,
            purchaseOrderItemId: data.purchaseOrderItemId,
            itemId: purchaseOrderItem.itemId,
            warehouseId: warehouse.id,
            receivedQty: receivedQtyText,
            acceptedQty: acceptedQtyText,
            rejectedQty: rejectedQtyText,
            result: data.result,
            lotNo: resolvedLotNo,
            txNo,
          },
          menuName: "자재입고",
        })
        outcome = { replayed: false, receivingInspectionId: inspection.id }
        // 같은 날 입고는 advisory lock 으로 직렬화되므로 대기 시간을 고려해 기본값(2초/5초)보다 넉넉하게 둔다.
      }, { maxWait: 10000, timeout: 30000 })
      break
    } catch (error) {
      const txNoCollision = isUniqueConstraintError(error, ["tenantId", "txNo"])
      const autoLotCollision = lotResolutionMode === "AUTO" &&
        (isUniqueConstraintError(error) ||
          (error instanceof Error && error.message === AUTO_LOT_COLLISION))
      const canRetry = txNoCollision || autoLotCollision

      if (canRetry && attempt < maxAttempts - 1) {
        continue
      }

      if (autoLotCollision) {
        throw new UserError("LOT 자동발행 중 번호 충돌이 반복되었습니다. 다시 시도해 주세요.")
      }
      if (txNoCollision) {
        throw new UserError("입고거래번호 생성 중 중복이 반복되었습니다. 다시 시도해 주세요.")
      }

      throw error
    }
  }

  // 커밋 이후 처리: 캐시 갱신이 실패해도 이미 입고는 완료되었으므로 "실패"로 응답하지 않는다(중복 재제출 방지).
  try {
    revalidatePath("/app/mes/purchase-orders")
    revalidatePath("/app/mes/material-receipt")
    revalidatePath("/app/mes/material/stock")
    revalidatePath("/app/mes/inventory-transactions")
  } catch (error) {
    console.error("[createReceivingInspection] post-commit revalidate failed:", error instanceof Error ? error.message.split("\n")[0] : "unknown error")
  }

  return outcome.replayed
    ? { success: true, replayed: true, receivingInspectionId: outcome.receivingInspectionId ?? undefined, message: "이미 처리된 입고 요청입니다." }
    : { success: true, receivingInspectionId: outcome.receivingInspectionId ?? undefined }
}
