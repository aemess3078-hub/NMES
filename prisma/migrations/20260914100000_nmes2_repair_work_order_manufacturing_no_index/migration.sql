-- NMES 2.0 Phase 0 / R3 (H3): resolve the name collision before 20260914190000_work_order_manufacturing_no_unique.
--
-- Problem: 20260521000000 creates a PARTIAL unique INDEX named "WorkOrder_tenantId_manufacturingNo_key"
-- (WHERE "manufacturingNo" IS NOT NULL). 20260914190000 then runs
--   ALTER TABLE "WorkOrder" ADD CONSTRAINT "WorkOrder_tenantId_manufacturingNo_key" UNIQUE (...)
-- which fails with 42P07 (relation already exists) on a database built from migrations.
--
-- This migration is dated BEFORE 20260914190000 and AFTER the Cheongun repair 20260914090000.
-- Uniqueness policy is preserved: a UNIQUE CONSTRAINT on (tenantId, manufacturingNo) allows multiple NULLs, which
-- is exactly what the partial index allowed, and non-NULL duplicates stay rejected.
--
-- Behaviour (all guarded, no rows touched):
--   * The name belongs to a CONSTRAINT                          -> no-op (already in the final state).
--   * No such index                                             -> no-op.
--   * A stand-alone index with that name exists:
--       - 20260914190000 not yet applied  -> drop it; 20260914190000 creates the equivalent constraint right after.
--       - 20260914190000 already recorded as applied (e.g. resolved/baselined database) and the index is the legacy
--         PARTIAL index -> drop it and create the UNIQUE CONSTRAINT here, so uniqueness is never lost.
--       - already applied and the index is a plain unique index -> leave it untouched (equivalent policy).

DO $$
DECLARE
  v_applied boolean := false;
  v_oid oid;
  v_partial boolean;
  v_unique boolean;
BEGIN
  IF to_regclass('"WorkOrder"') IS NULL THEN
    RETURN;
  END IF;

  IF EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'WorkOrder_tenantId_manufacturingNo_key' AND conrelid = to_regclass('"WorkOrder"')
  ) THEN
    RETURN;
  END IF;

  SELECT i.indexrelid, (i.indpred IS NOT NULL), i.indisunique
    INTO v_oid, v_partial, v_unique
  FROM pg_index i JOIN pg_class c ON c.oid = i.indexrelid
  WHERE c.relname = 'WorkOrder_tenantId_manufacturingNo_key'
    AND i.indrelid = to_regclass('"WorkOrder"')
    AND c.relnamespace = (SELECT oid FROM pg_namespace WHERE nspname = current_schema());

  IF v_oid IS NULL THEN
    RETURN;
  END IF;

  IF to_regclass('"_prisma_migrations"') IS NOT NULL THEN
    EXECUTE $q$
      SELECT EXISTS (
        SELECT 1 FROM "_prisma_migrations"
        WHERE migration_name = '20260914190000_work_order_manufacturing_no_unique'
          AND finished_at IS NOT NULL AND rolled_back_at IS NULL
      )
    $q$ INTO v_applied;
  END IF;

  IF NOT v_applied THEN
    DROP INDEX "WorkOrder_tenantId_manufacturingNo_key";
  ELSIF v_partial THEN
    DROP INDEX "WorkOrder_tenantId_manufacturingNo_key";
    ALTER TABLE "WorkOrder" ADD CONSTRAINT "WorkOrder_tenantId_manufacturingNo_key" UNIQUE ("tenantId", "manufacturingNo");
  END IF;
END $$;
