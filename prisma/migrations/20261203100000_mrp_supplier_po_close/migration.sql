-- D-06 품목 공급처·안전재고 / D-07 MRP 실행이력 / D-08 발주 잔량 종결 (추가 전용)
-- 추가 전용 마이그레이션(기존 테이블·데이터 변경 없음).

-- AlterTable
ALTER TABLE "Item" ADD COLUMN     "safetyStock" DECIMAL(18,6) NOT NULL DEFAULT 0;

-- AlterTable
ALTER TABLE "PurchaseOrder" ADD COLUMN     "closeReason" TEXT,
ADD COLUMN     "closedAt" TIMESTAMP(3),
ADD COLUMN     "closedByName" TEXT;

-- AlterTable
ALTER TABLE "PurchaseOrderItem" ADD COLUMN     "closedQty" DECIMAL(18,6) NOT NULL DEFAULT 0;

-- CreateTable
CREATE TABLE "ItemSupplier" (
    "id" TEXT NOT NULL,
    "tenantId" TEXT NOT NULL,
    "itemId" TEXT NOT NULL,
    "supplierId" TEXT NOT NULL,
    "isDefault" BOOLEAN NOT NULL DEFAULT false,
    "priority" INTEGER NOT NULL DEFAULT 100,
    "leadTimeDays" INTEGER,
    "moq" DECIMAL(18,6),
    "orderMultiple" DECIMAL(18,6),
    "isActive" BOOLEAN NOT NULL DEFAULT true,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "ItemSupplier_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "MrpRun" (
    "id" TEXT NOT NULL,
    "tenantId" TEXT NOT NULL,
    "requestKey" TEXT NOT NULL,
    "runType" TEXT NOT NULL DEFAULT 'ORDER_MRP',
    "params" JSONB NOT NULL,
    "inputSnapshot" JSONB NOT NULL,
    "resultSnapshot" JSONB NOT NULL,
    "demandCount" INTEGER NOT NULL,
    "materialCount" INTEGER NOT NULL,
    "shortMaterialCount" INTEGER NOT NULL,
    "warningCount" INTEGER NOT NULL,
    "createdById" TEXT,
    "createdByName" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "MrpRun_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "MrpRunSuggestion" (
    "id" TEXT NOT NULL,
    "runId" TEXT NOT NULL,
    "itemId" TEXT NOT NULL,
    "supplierId" TEXT,
    "requiredQty" DECIMAL(18,6) NOT NULL,
    "shortageQty" DECIMAL(18,6) NOT NULL,
    "safetyTopUp" DECIMAL(18,6) NOT NULL,
    "suggestedQty" DECIMAL(18,6) NOT NULL,
    "firstShortageOn" DATE,
    "leadTimeDays" INTEGER,
    "suggestedOrderOn" DATE,
    "needsReview" BOOLEAN NOT NULL DEFAULT false,
    "reviewReason" TEXT,

    CONSTRAINT "MrpRunSuggestion_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "MrpRunPurchase" (
    "id" TEXT NOT NULL,
    "tenantId" TEXT NOT NULL,
    "suggestionId" TEXT NOT NULL,
    "purchaseOrderId" TEXT NOT NULL,
    "qty" DECIMAL(18,6) NOT NULL,
    "requestId" TEXT NOT NULL,
    "createdByName" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "MrpRunPurchase_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "ItemSupplier_tenantId_itemId_idx" ON "ItemSupplier"("tenantId", "itemId");

-- CreateIndex
CREATE INDEX "ItemSupplier_tenantId_supplierId_idx" ON "ItemSupplier"("tenantId", "supplierId");

-- CreateIndex
CREATE UNIQUE INDEX "ItemSupplier_tenantId_itemId_supplierId_key" ON "ItemSupplier"("tenantId", "itemId", "supplierId");

-- CreateIndex
CREATE INDEX "MrpRun_tenantId_createdAt_idx" ON "MrpRun"("tenantId", "createdAt");

-- CreateIndex
CREATE UNIQUE INDEX "MrpRun_tenantId_requestKey_key" ON "MrpRun"("tenantId", "requestKey");

-- CreateIndex
CREATE INDEX "MrpRunSuggestion_itemId_idx" ON "MrpRunSuggestion"("itemId");

-- CreateIndex
CREATE UNIQUE INDEX "MrpRunSuggestion_runId_itemId_key" ON "MrpRunSuggestion"("runId", "itemId");

-- CreateIndex
CREATE INDEX "MrpRunPurchase_suggestionId_idx" ON "MrpRunPurchase"("suggestionId");

-- CreateIndex
CREATE INDEX "MrpRunPurchase_purchaseOrderId_idx" ON "MrpRunPurchase"("purchaseOrderId");

-- CreateIndex
CREATE UNIQUE INDEX "MrpRunPurchase_requestId_suggestionId_key" ON "MrpRunPurchase"("requestId", "suggestionId");

-- AddForeignKey
ALTER TABLE "ItemSupplier" ADD CONSTRAINT "ItemSupplier_tenantId_fkey" FOREIGN KEY ("tenantId") REFERENCES "Tenant"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ItemSupplier" ADD CONSTRAINT "ItemSupplier_itemId_fkey" FOREIGN KEY ("itemId") REFERENCES "Item"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ItemSupplier" ADD CONSTRAINT "ItemSupplier_supplierId_fkey" FOREIGN KEY ("supplierId") REFERENCES "BusinessPartner"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "MrpRun" ADD CONSTRAINT "MrpRun_tenantId_fkey" FOREIGN KEY ("tenantId") REFERENCES "Tenant"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "MrpRunSuggestion" ADD CONSTRAINT "MrpRunSuggestion_runId_fkey" FOREIGN KEY ("runId") REFERENCES "MrpRun"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "MrpRunSuggestion" ADD CONSTRAINT "MrpRunSuggestion_itemId_fkey" FOREIGN KEY ("itemId") REFERENCES "Item"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "MrpRunPurchase" ADD CONSTRAINT "MrpRunPurchase_suggestionId_fkey" FOREIGN KEY ("suggestionId") REFERENCES "MrpRunSuggestion"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "MrpRunPurchase" ADD CONSTRAINT "MrpRunPurchase_purchaseOrderId_fkey" FOREIGN KEY ("purchaseOrderId") REFERENCES "PurchaseOrder"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- ── 수동 제약(Prisma 스키마로 표현되지 않는 DB 제약) ───────────────────────────
-- 안전재고는 음수일 수 없다(H-15: Decimal(18,6), 미설정 0)
ALTER TABLE "Item" ADD CONSTRAINT "Item_safetyStock_nonneg_chk" CHECK ("safetyStock" >= 0 AND "safetyStock" < 1000000000000);
-- 구매조건 값 범위
ALTER TABLE "ItemSupplier" ADD CONSTRAINT "ItemSupplier_terms_chk" CHECK (("moq" IS NULL OR "moq" > 0) AND ("orderMultiple" IS NULL OR "orderMultiple" > 0) AND ("leadTimeDays" IS NULL OR "leadTimeDays" >= 0));
-- 활성 기본 공급처는 품목당 1개 (부분 유니크 인덱스 — Prisma 가 표현하지 못해 verify-migrations 의 차이 검사 허용 목록에 이 이름 하나만 등록한다)
CREATE UNIQUE INDEX "ItemSupplier_one_default_per_item" ON "ItemSupplier"("tenantId", "itemId") WHERE "isDefault" AND "isActive";
-- 종결수량은 음수일 수 없다
ALTER TABLE "PurchaseOrderItem" ADD CONSTRAINT "PurchaseOrderItem_closedQty_nonneg_chk" CHECK ("closedQty" >= 0);

-- ── MRP 실행 스냅샷 불변성 ────────────────────────────────────────────────────
-- MrpRun / MrpRunSuggestion: 저장 후 UPDATE·DELETE 모두 거부. MrpRunPurchase: UPDATE 거부(삭제는 발주 삭제 연쇄만 허용).
CREATE FUNCTION "mrp_snapshot_immutable"() RETURNS trigger AS $fn$
BEGIN
  RAISE EXCEPTION 'MRP 실행 이력은 저장 후 수정하거나 삭제할 수 없습니다 (%).', TG_TABLE_NAME USING ERRCODE = 'check_violation';
END;
$fn$ LANGUAGE plpgsql;
CREATE TRIGGER "MrpRun_immutable" BEFORE UPDATE OR DELETE ON "MrpRun" FOR EACH ROW EXECUTE FUNCTION "mrp_snapshot_immutable"();
CREATE TRIGGER "MrpRunSuggestion_immutable" BEFORE UPDATE OR DELETE ON "MrpRunSuggestion" FOR EACH ROW EXECUTE FUNCTION "mrp_snapshot_immutable"();
CREATE TRIGGER "MrpRunPurchase_no_update" BEFORE UPDATE ON "MrpRunPurchase" FOR EACH ROW EXECUTE FUNCTION "mrp_snapshot_immutable"();
