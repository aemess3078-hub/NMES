/**
 * 기본 BOM(isDefault) 단일성 보호 (A-10). 'use server' 없음. 반드시 트랜잭션 안에서 호출한다.
 *
 * - 같은 품목에서 기본 BOM 을 지정하면 다른 BOM 의 기본 지정을 해제한다(품목 단위 advisory lock 으로 동시 저장 직렬화).
 * - 이미 기본 BOM 이 여러 개인 기존 데이터는 자동 수정하지 않는다. ECN 은 대상 BOM 을 확정할 수 없으면 적용을 막고 안내한다.
 */
import type { Prisma } from "@prisma/client"
import { UserError } from "@/lib/errors/user-error"

export async function lockBomItem(tx: Prisma.TransactionClient, tenantId: string, itemId: string): Promise<void> {
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`bom-default:${tenantId}:${itemId}`}, 0))`
}

/** 이 BOM 을 기본으로 지정하기 전에 같은 품목의 다른 기본 BOM 을 해제한다. 해제 건수를 돌려준다. */
export async function demoteOtherDefaultBoms(
  tx: Prisma.TransactionClient,
  tenantId: string,
  itemId: string,
  exceptBomId: string | null,
): Promise<number> {
  const result = await tx.bOM.updateMany({
    where: { tenantId, itemId, isDefault: true, ...(exceptBomId ? { id: { not: exceptBomId } } : {}) },
    data: { isDefault: false },
  })
  return result.count
}

export function assertDefaultBomIsActive(isDefault: boolean, status: string): void {
  if (isDefault && status !== "ACTIVE") {
    throw new UserError("기본 BOM은 사용(ACTIVE) 상태여야 합니다. 상태를 바꾸거나 기본 BOM 지정을 해제해 주세요.", "BOM_DEFAULT_NOT_ACTIVE")
  }
}

/**
 * ECN 이 개정할 BOM 을 정확히 하나로 확정한다.
 * 1) 기본이면서 ACTIVE 인 BOM 이 정확히 1개 → 그것
 * 2) 기본+ACTIVE 가 2개 이상 → 모호하므로 오류(기존 데이터는 자동 수정하지 않음)
 * 3) 기본+ACTIVE 가 없고 ACTIVE BOM 이 정확히 1개 → 그것
 * 4) 그 외(ACTIVE 가 없거나 여러 개) → 오류
 */
export function resolveEcnTargetBom<T extends { id: string }>(
  candidates: Array<T & { isDefault: boolean; status: string }>,
): T | null {
  const active = candidates.filter((b) => b.status === "ACTIVE")
  const defaults = active.filter((b) => b.isDefault)
  if (defaults.length === 1) return defaults[0]
  if (defaults.length > 1) {
    throw new UserError("이 품목에 기본 BOM이 여러 개 지정되어 있어 ECN을 적용할 수 없습니다. BOM 관리에서 기본 BOM을 하나만 남긴 뒤 다시 시도해 주세요.", "ECN_AMBIGUOUS_DEFAULT_BOM")
  }
  if (active.length === 1) return active[0]
  if (active.length === 0) return null
  throw new UserError("이 품목에 사용 중인 BOM이 여러 개이고 기본 BOM이 지정되어 있지 않아 ECN을 적용할 수 없습니다. 기본 BOM을 먼저 지정해 주세요.", "ECN_AMBIGUOUS_ACTIVE_BOM")
}
