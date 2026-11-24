-- B-14: 자재입고 서버측 멱등성 (ReceivingRequest). 추가 전용 — 기존 테이블·데이터는 변경하지 않는다.
-- CreateTable
CREATE TABLE "ReceivingRequest" (
    "id" TEXT NOT NULL,
    "tenantId" TEXT NOT NULL,
    "requestId" TEXT NOT NULL,
    "requestHash" TEXT NOT NULL,
    "purchaseOrderItemId" TEXT NOT NULL,
    "receivingInspectionId" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "ReceivingRequest_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "ReceivingRequest_receivingInspectionId_key" ON "ReceivingRequest"("receivingInspectionId");

-- CreateIndex
CREATE INDEX "ReceivingRequest_purchaseOrderItemId_idx" ON "ReceivingRequest"("purchaseOrderItemId");

-- CreateIndex
CREATE UNIQUE INDEX "ReceivingRequest_tenantId_requestId_key" ON "ReceivingRequest"("tenantId", "requestId");

-- AddForeignKey
ALTER TABLE "ReceivingRequest" ADD CONSTRAINT "ReceivingRequest_tenantId_fkey" FOREIGN KEY ("tenantId") REFERENCES "Tenant"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ReceivingRequest" ADD CONSTRAINT "ReceivingRequest_purchaseOrderItemId_fkey" FOREIGN KEY ("purchaseOrderItemId") REFERENCES "PurchaseOrderItem"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ReceivingRequest" ADD CONSTRAINT "ReceivingRequest_receivingInspectionId_fkey" FOREIGN KEY ("receivingInspectionId") REFERENCES "ReceivingInspection"("id") ON DELETE SET NULL ON UPDATE CASCADE;
