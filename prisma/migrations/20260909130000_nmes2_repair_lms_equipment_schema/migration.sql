-- NMES 2.0 Phase 0 / R2 (H2): create the LMS equipment-management objects that exist in schema.prisma
-- but were never created by any migration (EquipmentProblemType, EquipmentRepairRequest, EquipmentDailyCheck).
--
-- Problem: 20260910000000_add_equipment_downtime_maintenance_integrity references "EquipmentRepairRequest",
-- which does not exist on a database built only from migrations (42P01).
--
-- This migration is dated BEFORE 20260910000000 and AFTER the Cheongun repair 20260909120000, so a Cheongun
-- clean replay finds everything already present and this migration is a no-op there.
-- Every statement is guarded; objects that already exist are never altered or dropped, and no rows are touched.
-- Column definitions mirror prisma/schema.prisma (verified with `prisma migrate diff`).

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_type t JOIN pg_namespace n ON n.oid = t.typnamespace
    WHERE t.typname = 'RepairRequestStatus' AND n.nspname = current_schema()
  ) THEN
    CREATE TYPE "RepairRequestStatus" AS ENUM ('OPEN', 'IN_PROGRESS', 'COMPLETED', 'CANCELLED');
  END IF;
END $$;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_type t JOIN pg_namespace n ON n.oid = t.typnamespace
    WHERE t.typname = 'RepairPriority' AND n.nspname = current_schema()
  ) THEN
    CREATE TYPE "RepairPriority" AS ENUM ('LOW', 'MEDIUM', 'HIGH', 'CRITICAL');
  END IF;
END $$;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_type t JOIN pg_namespace n ON n.oid = t.typnamespace
    WHERE t.typname = 'CheckResult' AND n.nspname = current_schema()
  ) THEN
    CREATE TYPE "CheckResult" AS ENUM ('PASS', 'FAIL', 'NA');
  END IF;
END $$;

CREATE TABLE IF NOT EXISTS "EquipmentProblemType" (
  "id" TEXT NOT NULL,
  "tenantId" TEXT NOT NULL,
  "code" TEXT NOT NULL,
  "name" TEXT NOT NULL,
  "category" TEXT,
  "description" TEXT,
  "isActive" BOOLEAN NOT NULL DEFAULT true,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "EquipmentProblemType_pkey" PRIMARY KEY ("id")
);

CREATE TABLE IF NOT EXISTS "EquipmentRepairRequest" (
  "id" TEXT NOT NULL,
  "tenantId" TEXT NOT NULL,
  "siteId" TEXT NOT NULL,
  "equipmentId" TEXT NOT NULL,
  "problemTypeId" TEXT,
  "requestNo" TEXT NOT NULL,
  "title" TEXT NOT NULL,
  "description" TEXT,
  "priority" "RepairPriority" NOT NULL DEFAULT 'MEDIUM',
  "status" "RepairRequestStatus" NOT NULL DEFAULT 'OPEN',
  "requestedBy" TEXT NOT NULL,
  "assignedTo" TEXT,
  "startedAt" TIMESTAMP(3),
  "completedAt" TIMESTAMP(3),
  "note" TEXT,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "EquipmentRepairRequest_pkey" PRIMARY KEY ("id")
);

CREATE TABLE IF NOT EXISTS "EquipmentDailyCheck" (
  "id" TEXT NOT NULL,
  "tenantId" TEXT NOT NULL,
  "siteId" TEXT NOT NULL,
  "equipmentId" TEXT NOT NULL,
  "checkDate" DATE NOT NULL,
  "checkedBy" TEXT NOT NULL,
  "result" "CheckResult" NOT NULL DEFAULT 'PASS',
  "note" TEXT,
  "items" JSONB,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "EquipmentDailyCheck_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX IF NOT EXISTS "EquipmentProblemType_tenantId_code_key" ON "EquipmentProblemType"("tenantId", "code");
CREATE INDEX IF NOT EXISTS "EquipmentProblemType_tenantId_idx" ON "EquipmentProblemType"("tenantId");

CREATE UNIQUE INDEX IF NOT EXISTS "EquipmentRepairRequest_tenantId_requestNo_key" ON "EquipmentRepairRequest"("tenantId", "requestNo");
CREATE INDEX IF NOT EXISTS "EquipmentRepairRequest_tenantId_idx" ON "EquipmentRepairRequest"("tenantId");
CREATE INDEX IF NOT EXISTS "EquipmentRepairRequest_equipmentId_idx" ON "EquipmentRepairRequest"("equipmentId");
CREATE INDEX IF NOT EXISTS "EquipmentRepairRequest_status_idx" ON "EquipmentRepairRequest"("status");

CREATE UNIQUE INDEX IF NOT EXISTS "EquipmentDailyCheck_equipmentId_checkDate_key" ON "EquipmentDailyCheck"("equipmentId", "checkDate");
CREATE INDEX IF NOT EXISTS "EquipmentDailyCheck_tenantId_idx" ON "EquipmentDailyCheck"("tenantId");
CREATE INDEX IF NOT EXISTS "EquipmentDailyCheck_equipmentId_checkDate_idx" ON "EquipmentDailyCheck"("equipmentId", "checkDate");

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'EquipmentProblemType_tenantId_fkey' AND conrelid = to_regclass('"EquipmentProblemType"')
  ) THEN
    ALTER TABLE "EquipmentProblemType" ADD CONSTRAINT "EquipmentProblemType_tenantId_fkey"
      FOREIGN KEY ("tenantId") REFERENCES "Tenant"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
  END IF;
END $$;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'EquipmentRepairRequest_tenantId_fkey' AND conrelid = to_regclass('"EquipmentRepairRequest"')
  ) THEN
    ALTER TABLE "EquipmentRepairRequest" ADD CONSTRAINT "EquipmentRepairRequest_tenantId_fkey"
      FOREIGN KEY ("tenantId") REFERENCES "Tenant"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
  END IF;
END $$;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'EquipmentRepairRequest_siteId_fkey' AND conrelid = to_regclass('"EquipmentRepairRequest"')
  ) THEN
    ALTER TABLE "EquipmentRepairRequest" ADD CONSTRAINT "EquipmentRepairRequest_siteId_fkey"
      FOREIGN KEY ("siteId") REFERENCES "Site"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
  END IF;
END $$;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'EquipmentRepairRequest_equipmentId_fkey' AND conrelid = to_regclass('"EquipmentRepairRequest"')
  ) THEN
    ALTER TABLE "EquipmentRepairRequest" ADD CONSTRAINT "EquipmentRepairRequest_equipmentId_fkey"
      FOREIGN KEY ("equipmentId") REFERENCES "Equipment"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
  END IF;
END $$;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'EquipmentRepairRequest_problemTypeId_fkey' AND conrelid = to_regclass('"EquipmentRepairRequest"')
  ) THEN
    ALTER TABLE "EquipmentRepairRequest" ADD CONSTRAINT "EquipmentRepairRequest_problemTypeId_fkey"
      FOREIGN KEY ("problemTypeId") REFERENCES "EquipmentProblemType"("id") ON DELETE SET NULL ON UPDATE CASCADE;
  END IF;
END $$;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'EquipmentRepairRequest_requestedBy_fkey' AND conrelid = to_regclass('"EquipmentRepairRequest"')
  ) THEN
    ALTER TABLE "EquipmentRepairRequest" ADD CONSTRAINT "EquipmentRepairRequest_requestedBy_fkey"
      FOREIGN KEY ("requestedBy") REFERENCES "Profile"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
  END IF;
END $$;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'EquipmentRepairRequest_assignedTo_fkey' AND conrelid = to_regclass('"EquipmentRepairRequest"')
  ) THEN
    ALTER TABLE "EquipmentRepairRequest" ADD CONSTRAINT "EquipmentRepairRequest_assignedTo_fkey"
      FOREIGN KEY ("assignedTo") REFERENCES "Profile"("id") ON DELETE SET NULL ON UPDATE CASCADE;
  END IF;
END $$;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'EquipmentDailyCheck_tenantId_fkey' AND conrelid = to_regclass('"EquipmentDailyCheck"')
  ) THEN
    ALTER TABLE "EquipmentDailyCheck" ADD CONSTRAINT "EquipmentDailyCheck_tenantId_fkey"
      FOREIGN KEY ("tenantId") REFERENCES "Tenant"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
  END IF;
END $$;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'EquipmentDailyCheck_siteId_fkey' AND conrelid = to_regclass('"EquipmentDailyCheck"')
  ) THEN
    ALTER TABLE "EquipmentDailyCheck" ADD CONSTRAINT "EquipmentDailyCheck_siteId_fkey"
      FOREIGN KEY ("siteId") REFERENCES "Site"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
  END IF;
END $$;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'EquipmentDailyCheck_equipmentId_fkey' AND conrelid = to_regclass('"EquipmentDailyCheck"')
  ) THEN
    ALTER TABLE "EquipmentDailyCheck" ADD CONSTRAINT "EquipmentDailyCheck_equipmentId_fkey"
      FOREIGN KEY ("equipmentId") REFERENCES "Equipment"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
  END IF;
END $$;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'EquipmentDailyCheck_checkedBy_fkey' AND conrelid = to_regclass('"EquipmentDailyCheck"')
  ) THEN
    ALTER TABLE "EquipmentDailyCheck" ADD CONSTRAINT "EquipmentDailyCheck_checkedBy_fkey"
      FOREIGN KEY ("checkedBy") REFERENCES "Profile"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
  END IF;
END $$;
