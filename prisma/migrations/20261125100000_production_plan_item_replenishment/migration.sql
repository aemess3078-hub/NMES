-- R-1 보충생산: 부족한 충당 수량을 채우는 새 생산계획 품목이 원본 계획 품목과 사유를 보존한다. 추가 전용 — 기존 행·컬럼 무변경.
-- 보충생산은 기존 생산유형(수주생산 ORDER)을 그대로 쓴다.

-- AlterTable
ALTER TABLE "ProductionPlanItem"
  ADD COLUMN "replenishOfPlanItemId" TEXT,
  ADD COLUMN "replenishReason" TEXT;

-- CreateIndex
CREATE INDEX "ProductionPlanItem_replenishOfPlanItemId_idx" ON "ProductionPlanItem"("replenishOfPlanItemId");

-- AddForeignKey
ALTER TABLE "ProductionPlanItem" ADD CONSTRAINT "ProductionPlanItem_replenishOfPlanItemId_fkey" FOREIGN KEY ("replenishOfPlanItemId") REFERENCES "ProductionPlanItem"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- 일관성: 원본 연결과 사유는 함께 있어야 하고, 보충생산 품목은 수주생산(ORDER)이며 자기 자신을 원본으로 삼을 수 없다.
ALTER TABLE "ProductionPlanItem" ADD CONSTRAINT "ProductionPlanItem_replenishment_consistency_check" CHECK (
     ("replenishOfPlanItemId" IS NULL AND "replenishReason" IS NULL)
  OR ("replenishOfPlanItemId" IS NOT NULL AND "replenishOfPlanItemId" <> "id" AND "productionKind" = 'ORDER'
      AND "replenishReason" IS NOT NULL AND length(btrim("replenishReason")) > 0)
);
