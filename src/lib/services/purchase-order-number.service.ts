/**
 * 발주번호(PO-YYYY-NNN) 채번 (A-03). 반드시 발주 생성 트랜잭션 안에서 호출한다.
 * 번호 형식은 NMES 기존 규칙(PO-연도-3자리 순번)을 그대로 유지하고, 동시 채번 보호만 추가한다:
 * (tenant, 연도) 단위 advisory lock 을 트랜잭션 안에서 잡은 뒤 마지막 번호를 조회한다.
 */
import type { Prisma } from "@prisma/client"
import { kstDateParts } from "@/lib/business-numbering"

export async function allocatePurchaseOrderNo(
  tx: Prisma.TransactionClient,
  tenantId: string,
  date: Date = new Date(),
): Promise<string> {
  const { year } = kstDateParts(date)
  // $queryRaw 는 PostgreSQL void 결과를 역직렬화하지 못하므로 $executeRaw 를 쓴다.
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`po-no:${tenantId}:${year}`}, 0))`
  const prefix = `PO-${year}-`
  const last = await tx.purchaseOrder.findFirst({
    where: { tenantId, orderNo: { startsWith: prefix } },
    orderBy: { orderNo: "desc" },
    select: { orderNo: true },
  })
  const lastSeq = last ? Number.parseInt(last.orderNo.slice(prefix.length), 10) || 0 : 0
  return `${prefix}${String(lastSeq + 1).padStart(3, "0")}`
}
