-- Phase 8-A: 구버전 앱으로 롤백하기 "직전"에 실행하는 호환 준비 SQL (수동 실행, 운영은 별도 승인·백업 확인 후 / 로컬 리허설 완료)
--
-- 배경: 신버전이 업무 데이터를 만든 뒤 구버전으로 되돌리면 구버전 Prisma 모델이 두 곳에서 읽기 오류를 낸다.
--   1) QualityInspection.inspectionSpecId 가 NULL(검사표준 없는 불량, A-01)인 행  → 구버전은 NOT NULL 로 읽는다
--   2) EdgeGateway.apiKey 가 NULL(해시 전환 후 평문 제거, S-10)인 행            → 구버전은 NOT NULL 로 읽는다
-- 이 SQL 은 (1) 원래 NULL 이던 행의 ID 를 백업 테이블에 남기고, 작업지시 공정의 (품목·라우팅 공정) 기준으로 "롤백용 표준 없음"
-- 검사표준(DRAFT)을 만들어 연결하고, (2) NULL 인 apiKey 에 자리표시 값을 채운다(해당 게이트웨이는 구버전에서 인증되지 않는다).
-- 신버전으로 다시 올릴 때는 맨 아래 "복구" 구간을 실행한다. 데이터 삭제는 하지 않는다.
BEGIN;

CREATE TABLE IF NOT EXISTS "_rollback_prep_inspection" (id text PRIMARY KEY);
INSERT INTO "_rollback_prep_inspection" (id)
  SELECT id FROM "QualityInspection" WHERE "inspectionSpecId" IS NULL
  ON CONFLICT DO NOTHING;

-- (품목, 라우팅 공정)마다 롤백용 검사표준 1건(DRAFT, 버전 'ROLLBACK-NOSPEC')
INSERT INTO "InspectionSpec" (id, "tenantId", "itemId", "routingOperationId", version, status, "updatedAt")
SELECT 'rbk-' || md5(w."tenantId" || w."itemId" || o."routingOperationId"), w."tenantId", w."itemId", o."routingOperationId", 'ROLLBACK-NOSPEC', 'DRAFT', now()
FROM (
  SELECT DISTINCT wo."tenantId", wo."itemId", op."routingOperationId"
  FROM "QualityInspection" q
  JOIN "WorkOrderOperation" op ON op.id = q."workOrderOperationId"
  JOIN "WorkOrder" wo ON wo.id = op."workOrderId"
  WHERE q."inspectionSpecId" IS NULL
) AS w(  "tenantId", "itemId", "routingOperationId")
JOIN (SELECT DISTINCT "routingOperationId" FROM "WorkOrderOperation") o ON o."routingOperationId" = w."routingOperationId"
ON CONFLICT ("tenantId", "itemId", "routingOperationId", version) DO NOTHING;

UPDATE "QualityInspection" q
SET "inspectionSpecId" = 'rbk-' || md5(wo."tenantId" || wo."itemId" || op."routingOperationId")
FROM "WorkOrderOperation" op, "WorkOrder" wo
WHERE q."inspectionSpecId" IS NULL AND op.id = q."workOrderOperationId" AND wo.id = op."workOrderId";

UPDATE "EdgeGateway" SET "apiKey" = 'hashed:' || id WHERE "apiKey" IS NULL;

-- 검증: 둘 다 0 이어야 한다
SELECT (SELECT count(*) FROM "QualityInspection" WHERE "inspectionSpecId" IS NULL) AS inspections_without_spec,
       (SELECT count(*) FROM "EdgeGateway" WHERE "apiKey" IS NULL) AS gateways_without_key;

COMMIT;

-- ── 복구(신버전으로 다시 올릴 때만, 별도 실행) ─────────────────────────────────────────
-- BEGIN;
-- UPDATE "QualityInspection" SET "inspectionSpecId" = NULL WHERE id IN (SELECT id FROM "_rollback_prep_inspection");
-- DELETE FROM "InspectionSpec" s WHERE s.version = 'ROLLBACK-NOSPEC' AND NOT EXISTS (SELECT 1 FROM "QualityInspection" q WHERE q."inspectionSpecId" = s.id);
-- UPDATE "EdgeGateway" SET "apiKey" = NULL WHERE "apiKey" LIKE 'hashed:%' AND "apiKeyHash" IS NOT NULL;
-- DROP TABLE "_rollback_prep_inspection";
-- COMMIT;
