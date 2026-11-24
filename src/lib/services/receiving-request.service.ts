/**
 * 자재입고 서버측 멱등성 (B-14).
 *
 * - 클라이언트가 보낸 requestId(재시도 시 같은 값)와 요청 내용의 SHA-256 해시로 "같은 요청"을 판별한다.
 * - claim 행(ReceivingRequest)은 입고 처리와 같은 트랜잭션 안에서 만든다. 입고가 롤백되면 claim 도 사라지므로
 *   "처리 기록은 있는데 입고는 없는" 상태가 생기지 않고, 실패한 요청은 같은 requestId 로 다시 시도할 수 있다.
 * - 동시에 같은 requestId 가 들어오면 두 번째 INSERT 는 첫 번째 트랜잭션이 끝날 때까지 기다린 뒤
 *   (커밋 → 충돌로 감지해 기존 결과 반환 / 롤백 → 자신이 claim 하고 처리) 결정된다.
 */
import { createHash, randomUUID } from "node:crypto"
import type { Prisma } from "@prisma/client"

export const REQUEST_ID_PATTERN = /^[A-Za-z0-9_-]{8,128}$/

export type ReceivingRequestFingerprint = {
  purchaseOrderId: string
  purchaseOrderItemId: string
  warehouseId: string
  receivedQty: string
  acceptedQty: string
  rejectedQty: string
  result: string
  note: string
  lotNo: string
  lotReservationId: string
  inspectorId: string
}

/** 수량은 정규화된 문자열(formatScaledQty)로 받아 "5" 와 "5.0" 이 같은 요청으로 취급되게 한다. */
export function computeReceivingRequestHash(fingerprint: ReceivingRequestFingerprint): string {
  const ordered = Object.keys(fingerprint).sort().map((key) => [key, fingerprint[key as keyof ReceivingRequestFingerprint]])
  return createHash("sha256").update(JSON.stringify(ordered)).digest("hex")
}

export type ClaimOutcome =
  | { kind: "CLAIMED"; claimId: string }
  | { kind: "REPLAY"; receivingInspectionId: string | null; purchaseOrderItemId: string }
  | { kind: "CONFLICT" }

export async function claimReceivingRequest(
  tx: Prisma.TransactionClient,
  params: { tenantId: string; requestId: string; requestHash: string; purchaseOrderItemId: string },
): Promise<ClaimOutcome> {
  const claimId = randomUUID()
  const inserted = await tx.$queryRaw<Array<{ id: string }>>`
    INSERT INTO "ReceivingRequest" ("id", "tenantId", "requestId", "requestHash", "purchaseOrderItemId")
    VALUES (${claimId}, ${params.tenantId}, ${params.requestId}, ${params.requestHash}, ${params.purchaseOrderItemId})
    ON CONFLICT ("tenantId", "requestId") DO NOTHING
    RETURNING "id"
  `
  if (inserted.length > 0) return { kind: "CLAIMED", claimId }

  const existing = await tx.receivingRequest.findUnique({
    where: { tenantId_requestId: { tenantId: params.tenantId, requestId: params.requestId } },
    select: { requestHash: true, receivingInspectionId: true, purchaseOrderItemId: true },
  })
  if (!existing || existing.requestHash !== params.requestHash) return { kind: "CONFLICT" }
  return { kind: "REPLAY", receivingInspectionId: existing.receivingInspectionId, purchaseOrderItemId: existing.purchaseOrderItemId }
}

export async function linkReceivingRequest(
  tx: Prisma.TransactionClient,
  params: { claimId: string; receivingInspectionId: string },
): Promise<void> {
  await tx.receivingRequest.update({
    where: { id: params.claimId },
    data: { receivingInspectionId: params.receivingInspectionId },
  })
}
