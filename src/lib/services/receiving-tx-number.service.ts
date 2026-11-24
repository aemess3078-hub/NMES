/**
 * 입고 거래번호(RCV-YYYYMMDD-NNNN) 채번 (A-02). 반드시 입고 트랜잭션 안에서 호출한다.
 *
 * 예전에는 트랜잭션 밖에서 "마지막 번호+1" 을 조회해, 동시 입고 시 같은 번호를 받고 재시도도 다시 충돌했다.
 * 이제 (tenant, KST 일자) 단위 advisory lock 을 트랜잭션 안에서 잡고 번호를 조회·사용한다.
 * 잠금은 트랜잭션이 끝날 때 자동으로 풀린다. 잠금을 InventoryBalance 조회 전에 잡으면 같은 날의 입고가
 * 직렬화되어 비LOT 재고행의 동시 생성 경합도 함께 사라진다.
 */
import type { Prisma } from "@prisma/client"
import { kstDateParts } from "@/lib/business-numbering"

export async function allocateReceivingTxNo(
  tx: Prisma.TransactionClient,
  tenantId: string,
  date: Date = new Date(),
): Promise<string> {
  const { yyyymmdd } = kstDateParts(date)
  // $queryRaw 는 PostgreSQL void 결과를 역직렬화하지 못하므로 $executeRaw 를 쓴다.
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`rcv-txno:${tenantId}:${yyyymmdd}`}, 0))`
  const prefix = `RCV-${yyyymmdd}-`
  const last = await tx.inventoryTransaction.findFirst({
    where: { tenantId, txNo: { startsWith: prefix } },
    orderBy: { txNo: "desc" },
    select: { txNo: true },
  })
  const lastSeq = last ? Number.parseInt(last.txNo.slice(prefix.length), 10) || 0 : 0
  return `${prefix}${String(lastSeq + 1).padStart(4, "0")}`
}
