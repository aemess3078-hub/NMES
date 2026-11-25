/**
 * 설비 모니터링의 "최신값" 조회 (서버 전용, 'use server' 아님).
 *
 * A-28: 태그별·설비별 최신 1건을 `unnest(id 목록) CROSS JOIN LATERAL (... ORDER BY 시각 DESC LIMIT 1)` 로 가져온다.
 *  - 이전 방식 `DISTINCT ON (tagId) ... ORDER BY tagId, timestamp DESC` 는 대상 태그의 **모든 스냅샷 행을 읽은 뒤** 마지막 것만 남겼다
 *    (PostgreSQL 은 DISTINCT ON 에 skip-scan 을 쓰지 못한다). LATERAL 은 (tagId, timestamp) 인덱스로 태그당 1행만 읽는다.
 *  - Prisma 중첩 include 의 `take: 1`(관계별 별도 조회)도 이 함수 한 번으로 바꿔 쿼리 수를 줄인다.
 *  - 결과 값·조회 조건은 이전과 같다(동일 데이터에서 일치함을 test:ncwatch-snapshot-db 가 비교한다).
 */
import { Prisma } from "@prisma/client"
import { prisma } from "@/lib/db/prisma"

export type LatestSnapshot = { tagId: string; value: string | null; timestamp: Date }
export type LatestEvent = { equipmentId: string; eventType: string; startedAt: Date; endedAt: Date | null }

export async function getLatestSnapshots(tagIds: string[]): Promise<Map<string, LatestSnapshot>> {
  const out = new Map<string, LatestSnapshot>()
  if (tagIds.length === 0) return out
  const rows = await prisma.$queryRaw<LatestSnapshot[]>(Prisma.sql`
    SELECT ids.id AS "tagId", s."value", s."timestamp"
    FROM unnest(${tagIds}::text[]) AS ids(id)
    CROSS JOIN LATERAL (
      SELECT "value", "timestamp" FROM "TagSnapshot" WHERE "tagId" = ids.id ORDER BY "timestamp" DESC LIMIT 1
    ) s
  `)
  for (const r of rows) out.set(r.tagId, r)
  return out
}

export async function getLatestEvents(equipmentIds: string[]): Promise<Map<string, LatestEvent>> {
  const out = new Map<string, LatestEvent>()
  if (equipmentIds.length === 0) return out
  const rows = await prisma.$queryRaw<LatestEvent[]>(Prisma.sql`
    SELECT ids.id AS "equipmentId", e."eventType"::text AS "eventType", e."startedAt", e."endedAt"
    FROM unnest(${equipmentIds}::text[]) AS ids(id)
    CROSS JOIN LATERAL (
      SELECT "eventType", "startedAt", "endedAt" FROM "EquipmentEvent" WHERE "equipmentId" = ids.id ORDER BY "startedAt" DESC LIMIT 1
    ) e
  `)
  for (const r of rows) out.set(r.equipmentId, r)
  return out
}
