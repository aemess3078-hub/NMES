-- NMES 2.0 Phase 0 / R4 (D1): create the numbering-rule and support-request objects that exist in schema.prisma
-- but were never created by any migration (NumberingRule, NumberingSequence, SupportRequest + 4 enums).
--
-- Dated AFTER the Cheongun repair 20260929120000, so a Cheongun replay finds everything present and this is a no-op.
-- Existing databases that already have these tables are not altered. No rows are touched, nothing is dropped.
-- Column definitions mirror prisma/schema.prisma.

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_type t JOIN pg_namespace n ON n.oid = t.typnamespace
    WHERE t.typname = 'NumberingRuleType' AND n.nspname = current_schema()
  ) THEN
    CREATE TYPE "NumberingRuleType" AS ENUM ('LOT', 'SERIAL');
  END IF;
END $$;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_type t JOIN pg_namespace n ON n.oid = t.typnamespace
    WHERE t.typname = 'SupportType' AND n.nspname = current_schema()
  ) THEN
    CREATE TYPE "SupportType" AS ENUM ('BUG_REPORT', 'FEATURE_REQUEST', 'IMPROVEMENT', 'OTHER');
  END IF;
END $$;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_type t JOIN pg_namespace n ON n.oid = t.typnamespace
    WHERE t.typname = 'SupportStatus' AND n.nspname = current_schema()
  ) THEN
    CREATE TYPE "SupportStatus" AS ENUM ('OPEN', 'IN_PROGRESS', 'ANSWERED', 'ON_HOLD', 'COMPLETED');
  END IF;
END $$;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_type t JOIN pg_namespace n ON n.oid = t.typnamespace
    WHERE t.typname = 'SupportPriority' AND n.nspname = current_schema()
  ) THEN
    CREATE TYPE "SupportPriority" AS ENUM ('LOW', 'NORMAL', 'HIGH', 'URGENT');
  END IF;
END $$;

CREATE TABLE IF NOT EXISTS "NumberingRule" (
  "id" TEXT NOT NULL,
  "tenantId" TEXT NOT NULL,
  "type" "NumberingRuleType" NOT NULL,
  "tokens" JSONB NOT NULL,
  "isActive" BOOLEAN NOT NULL DEFAULT true,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "NumberingRule_pkey" PRIMARY KEY ("id")
);

CREATE TABLE IF NOT EXISTS "NumberingSequence" (
  "id" TEXT NOT NULL,
  "ruleId" TEXT NOT NULL,
  "periodKey" TEXT NOT NULL,
  "current" INTEGER NOT NULL DEFAULT 0,
  CONSTRAINT "NumberingSequence_pkey" PRIMARY KEY ("id")
);

CREATE TABLE IF NOT EXISTS "SupportRequest" (
  "id" TEXT NOT NULL,
  "tenantId" TEXT NOT NULL,
  "authorId" TEXT NOT NULL,
  "type" "SupportType" NOT NULL,
  "priority" "SupportPriority" NOT NULL DEFAULT 'NORMAL',
  "title" TEXT NOT NULL,
  "content" TEXT NOT NULL,
  "status" "SupportStatus" NOT NULL DEFAULT 'OPEN',
  "imageUrl" TEXT,
  "answer" TEXT,
  "adminNote" TEXT,
  "handledById" TEXT,
  "handledAt" TIMESTAMP(3),
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "SupportRequest_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX IF NOT EXISTS "NumberingRule_tenantId_type_key" ON "NumberingRule"("tenantId", "type");
CREATE INDEX IF NOT EXISTS "NumberingRule_tenantId_idx" ON "NumberingRule"("tenantId");

CREATE UNIQUE INDEX IF NOT EXISTS "NumberingSequence_ruleId_periodKey_key" ON "NumberingSequence"("ruleId", "periodKey");

CREATE INDEX IF NOT EXISTS "SupportRequest_tenantId_idx" ON "SupportRequest"("tenantId");
CREATE INDEX IF NOT EXISTS "SupportRequest_authorId_idx" ON "SupportRequest"("authorId");
CREATE INDEX IF NOT EXISTS "SupportRequest_status_idx" ON "SupportRequest"("status");
CREATE INDEX IF NOT EXISTS "SupportRequest_tenantId_status_idx" ON "SupportRequest"("tenantId", "status");
CREATE INDEX IF NOT EXISTS "SupportRequest_tenantId_createdAt_idx" ON "SupportRequest"("tenantId", "createdAt");

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'NumberingRule_tenantId_fkey' AND conrelid = to_regclass('"NumberingRule"')
  ) THEN
    ALTER TABLE "NumberingRule" ADD CONSTRAINT "NumberingRule_tenantId_fkey"
      FOREIGN KEY ("tenantId") REFERENCES "Tenant"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
  END IF;
END $$;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'NumberingSequence_ruleId_fkey' AND conrelid = to_regclass('"NumberingSequence"')
  ) THEN
    ALTER TABLE "NumberingSequence" ADD CONSTRAINT "NumberingSequence_ruleId_fkey"
      FOREIGN KEY ("ruleId") REFERENCES "NumberingRule"("id") ON DELETE CASCADE ON UPDATE CASCADE;
  END IF;
END $$;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'SupportRequest_tenantId_fkey' AND conrelid = to_regclass('"SupportRequest"')
  ) THEN
    ALTER TABLE "SupportRequest" ADD CONSTRAINT "SupportRequest_tenantId_fkey"
      FOREIGN KEY ("tenantId") REFERENCES "Tenant"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
  END IF;
END $$;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'SupportRequest_authorId_fkey' AND conrelid = to_regclass('"SupportRequest"')
  ) THEN
    ALTER TABLE "SupportRequest" ADD CONSTRAINT "SupportRequest_authorId_fkey"
      FOREIGN KEY ("authorId") REFERENCES "Profile"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
  END IF;
END $$;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'SupportRequest_handledById_fkey' AND conrelid = to_regclass('"SupportRequest"')
  ) THEN
    ALTER TABLE "SupportRequest" ADD CONSTRAINT "SupportRequest_handledById_fkey"
      FOREIGN KEY ("handledById") REFERENCES "Profile"("id") ON DELETE SET NULL ON UPDATE CASCADE;
  END IF;
END $$;
