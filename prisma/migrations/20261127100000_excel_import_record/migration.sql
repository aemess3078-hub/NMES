-- 엑셀 일괄 등록 처리 기록(ExcelImportRecord): 신규 테이블만 추가(비파괴). 기존 데이터·컬럼 무변경.

-- CreateTable
CREATE TABLE "ExcelImportRecord" (
    "id" TEXT NOT NULL,
    "tenantId" TEXT NOT NULL,
    "kind" TEXT NOT NULL,
    "documentKey" TEXT NOT NULL,
    "contentHash" TEXT NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'CLAIMED',
    "entityId" TEXT,
    "entityNo" TEXT,
    "createdById" TEXT,
    "createdByName" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "ExcelImportRecord_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "ExcelImportRecord_tenantId_kind_createdAt_idx" ON "ExcelImportRecord"("tenantId", "kind", "createdAt");

-- CreateIndex
CREATE UNIQUE INDEX "ExcelImportRecord_tenantId_kind_documentKey_key" ON "ExcelImportRecord"("tenantId", "kind", "documentKey");
