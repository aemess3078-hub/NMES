-- D-04 계측기 검교정 (MeasuringInstrument / InstrumentCalibration / InstrumentStatusHistory)
-- 추가 전용 마이그레이션(기존 테이블·데이터 변경 없음).

-- CreateEnum
CREATE TYPE "InstrumentStatus" AS ENUM ('ACTIVE', 'SUSPENDED', 'DISPOSED');

-- CreateEnum
CREATE TYPE "CalibrationStatus" AS ENUM ('SCHEDULED', 'COMPLETED', 'CANCELLED');

-- CreateEnum
CREATE TYPE "CalibrationResult" AS ENUM ('PASS', 'FAIL', 'CONDITIONAL');

-- CreateTable
CREATE TABLE "MeasuringInstrument" (
    "id" TEXT NOT NULL,
    "tenantId" TEXT NOT NULL,
    "assetNo" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "modelName" TEXT,
    "manufacturer" TEXT,
    "serialNo" TEXT,
    "measurementRange" TEXT,
    "accuracy" TEXT,
    "location" TEXT,
    "department" TEXT,
    "custodianName" TEXT,
    "status" "InstrumentStatus" NOT NULL DEFAULT 'ACTIVE',
    "calibrationCycleMonths" INTEGER,
    "lastCalibratedOn" DATE,
    "nextDueOn" DATE,
    "note" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "MeasuringInstrument_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "InstrumentCalibration" (
    "id" TEXT NOT NULL,
    "tenantId" TEXT NOT NULL,
    "instrumentId" TEXT NOT NULL,
    "status" "CalibrationStatus" NOT NULL DEFAULT 'SCHEDULED',
    "scheduledOn" DATE,
    "calibratedOn" DATE,
    "nextDueOn" DATE,
    "result" "CalibrationResult",
    "agency" TEXT,
    "certificateNo" TEXT,
    "performedBy" TEXT,
    "note" TEXT,
    "createdByName" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "InstrumentCalibration_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "InstrumentStatusHistory" (
    "id" TEXT NOT NULL,
    "tenantId" TEXT NOT NULL,
    "instrumentId" TEXT NOT NULL,
    "fromStatus" "InstrumentStatus",
    "toStatus" "InstrumentStatus" NOT NULL,
    "reason" TEXT,
    "changedByName" TEXT,
    "changedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "InstrumentStatusHistory_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "MeasuringInstrument_tenantId_status_idx" ON "MeasuringInstrument"("tenantId", "status");

-- CreateIndex
CREATE INDEX "MeasuringInstrument_tenantId_nextDueOn_idx" ON "MeasuringInstrument"("tenantId", "nextDueOn");

-- CreateIndex
CREATE UNIQUE INDEX "MeasuringInstrument_tenantId_assetNo_key" ON "MeasuringInstrument"("tenantId", "assetNo");

-- CreateIndex
CREATE INDEX "InstrumentCalibration_tenantId_instrumentId_idx" ON "InstrumentCalibration"("tenantId", "instrumentId");

-- CreateIndex
CREATE INDEX "InstrumentCalibration_tenantId_status_scheduledOn_idx" ON "InstrumentCalibration"("tenantId", "status", "scheduledOn");

-- CreateIndex
CREATE INDEX "InstrumentStatusHistory_tenantId_instrumentId_changedAt_idx" ON "InstrumentStatusHistory"("tenantId", "instrumentId", "changedAt");

-- AddForeignKey
ALTER TABLE "MeasuringInstrument" ADD CONSTRAINT "MeasuringInstrument_tenantId_fkey" FOREIGN KEY ("tenantId") REFERENCES "Tenant"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "InstrumentCalibration" ADD CONSTRAINT "InstrumentCalibration_instrumentId_fkey" FOREIGN KEY ("instrumentId") REFERENCES "MeasuringInstrument"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "InstrumentStatusHistory" ADD CONSTRAINT "InstrumentStatusHistory_instrumentId_fkey" FOREIGN KEY ("instrumentId") REFERENCES "MeasuringInstrument"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
