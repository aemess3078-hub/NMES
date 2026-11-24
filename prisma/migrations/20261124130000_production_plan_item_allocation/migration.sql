-- D-01: 생산계획 품목에 생산유형·충당수량·여유사유를 추가한다. 추가 전용(기존 컬럼·ID·수량은 변경하지 않음).
-- 기존 데이터는 증거가 분명한 행만 분류하고, 나머지는 NULL(미분류)로 남긴다 — 자동으로 임의 유형을 부여하지 않는다.
-- 사전 점검(읽기 전용): scripts/sql/production-plan-allocation-precheck.sql

-- CreateEnum
CREATE TYPE "ProductionKind" AS ENUM ('ORDER', 'ORDER_EXTRA', 'STOCK');

-- AlterTable
ALTER TABLE "ProductionPlanItem"
  ADD COLUMN "productionKind" "ProductionKind",
  ADD COLUMN "allocatedQty" DECIMAL(18,6),
  ADD COLUMN "extraReason" TEXT;

-- CreateIndex
CREATE INDEX "ProductionPlanItem_salesOrderItemId_idx" ON "ProductionPlanItem"("salesOrderItemId");

-- 분류 1) 수주 연결이 없는 행 → 재고생산(STOCK), 충당 0
UPDATE "ProductionPlanItem"
   SET "productionKind" = 'STOCK', "allocatedQty" = 0
 WHERE "salesOrderItemId" IS NULL;

-- 분류 2) 수주 연결이 있고, (취소된 계획이거나) 같은 수주품목의 비취소 계획수량 합계가 수주수량 이하 → 수주생산(ORDER), 계획 전량 충당
UPDATE "ProductionPlanItem" AS ppi
   SET "productionKind" = 'ORDER', "allocatedQty" = ppi."plannedQty"
  FROM "ProductionPlan" AS pp
 WHERE ppi."planId" = pp."id"
   AND ppi."salesOrderItemId" IS NOT NULL
   AND ppi."productionKind" IS NULL
   AND (
        pp."status" = 'CANCELLED'
        OR (
          SELECT COALESCE(SUM(x."plannedQty"), 0)
            FROM "ProductionPlanItem" AS x
            JOIN "ProductionPlan" AS xp ON xp."id" = x."planId"
           WHERE x."salesOrderItemId" = ppi."salesOrderItemId"
             AND xp."status" <> 'CANCELLED'
        ) <= (SELECT soi."qty" FROM "SalesOrderItem" AS soi WHERE soi."id" = ppi."salesOrderItemId")
   );
-- 위 두 조건에 해당하지 않는 행(수주수량을 넘겨 계획된 기존 데이터)은 NULL(미분류)로 남는다.

-- 일관성 제약: 종류·수주연결·충당수량·여유사유가 서로 맞아야 한다. 미분류(NULL) 행은 세 컬럼 모두 비어 있어야 한다.
ALTER TABLE "ProductionPlanItem" ADD CONSTRAINT "ProductionPlanItem_allocation_consistency_check" CHECK (
     ("productionKind" IS NULL AND "allocatedQty" IS NULL AND "extraReason" IS NULL)
  OR ("productionKind" = 'STOCK' AND "salesOrderItemId" IS NULL AND "allocatedQty" = 0 AND "extraReason" IS NULL)
  OR ("productionKind" = 'ORDER' AND "salesOrderItemId" IS NOT NULL AND "allocatedQty" >= 0 AND "allocatedQty" = "plannedQty" AND "extraReason" IS NULL)
  OR ("productionKind" = 'ORDER_EXTRA' AND "salesOrderItemId" IS NOT NULL AND "allocatedQty" > 0 AND "allocatedQty" < "plannedQty" AND "extraReason" IS NOT NULL AND length(btrim("extraReason")) > 0)
);
