-- 재고실사(StockCount/StockCountLine): 신규 테이블만 추가(비파괴). 기존 데이터·컬럼 무변경.

-- CreateEnum
CREATE TYPE "StockCountStatus" AS ENUM ('IN_PROGRESS', 'CONFIRMED', 'CANCELLED');

-- CreateTable
CREATE TABLE "StockCount" (
    "id" TEXT NOT NULL,
    "tenantId" TEXT NOT NULL,
    "warehouseId" TEXT NOT NULL,
    "countNo" TEXT NOT NULL,
    "status" "StockCountStatus" NOT NULL DEFAULT 'IN_PROGRESS',
    "scopeNote" TEXT,
    "note" TEXT,
    "startedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "startedById" TEXT,
    "startedByName" TEXT,
    "confirmedAt" TIMESTAMP(3),
    "confirmedById" TEXT,
    "confirmedByName" TEXT,
    "confirmRequestId" TEXT,
    "cancelReason" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "StockCount_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "StockCountLine" (
    "id" TEXT NOT NULL,
    "stockCountId" TEXT NOT NULL,
    "balanceId" TEXT,
    "itemId" TEXT NOT NULL,
    "itemCode" TEXT NOT NULL,
    "itemName" TEXT NOT NULL,
    "uom" TEXT NOT NULL,
    "lotId" TEXT,
    "lotNo" TEXT,
    "systemQty" DECIMAL(18,6) NOT NULL,
    "countedQty" DECIMAL(18,6),
    "countedAt" TIMESTAMP(3),
    "countedByName" TEXT,
    "bookQtyAtCount" DECIMAL(18,6),
    "reason" TEXT,
    "adjustTxNo" TEXT,
    "adjustedDiff" DECIMAL(18,6),
    "adjustedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "StockCountLine_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "StockCount_tenantId_startedAt_idx" ON "StockCount"("tenantId", "startedAt");

-- CreateIndex
CREATE INDEX "StockCount_tenantId_warehouseId_status_idx" ON "StockCount"("tenantId", "warehouseId", "status");

-- CreateIndex
CREATE UNIQUE INDEX "StockCount_tenantId_countNo_key" ON "StockCount"("tenantId", "countNo");

-- CreateIndex
CREATE INDEX "StockCountLine_stockCountId_idx" ON "StockCountLine"("stockCountId");

-- CreateIndex
CREATE INDEX "StockCountLine_balanceId_idx" ON "StockCountLine"("balanceId");

-- AddForeignKey
ALTER TABLE "StockCount" ADD CONSTRAINT "StockCount_warehouseId_fkey" FOREIGN KEY ("warehouseId") REFERENCES "Warehouse"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "StockCountLine" ADD CONSTRAINT "StockCountLine_stockCountId_fkey" FOREIGN KEY ("stockCountId") REFERENCES "StockCount"("id") ON DELETE CASCADE ON UPDATE CASCADE;
