-- NMES 2.0 Phase 0 / R1 (H1): clean-replay repair for 20260328150000_inventory_balance_to_warehouse.
--
-- Problem: 20260328061000 turns "InventoryBalance_tenantId_itemId_locationId_key" into a UNIQUE CONSTRAINT.
-- 20260328150000 then runs DROP INDEX on that name, which PostgreSQL rejects (2BP01: the index is owned by the
-- constraint). On an empty database the chain therefore stops at 20260328150000.
--
-- This migration is intentionally dated BEFORE 20260328150000 and does not edit any existing migration.
-- It drops only the constraint (the index owned by it goes with it) so the following DROP INDEX IF EXISTS is a no-op.
--
-- Safety / idempotency:
--   * No-op when the table or constraint does not exist.
--   * No-op when 20260328150000 is already recorded as applied in _prisma_migrations (existing databases).
--   * Touches no rows.

DO $$
DECLARE
  v_applied boolean := false;
BEGIN
  IF to_regclass('"InventoryBalance"') IS NULL THEN
    RETURN;
  END IF;

  IF to_regclass('"_prisma_migrations"') IS NOT NULL THEN
    EXECUTE $q$
      SELECT EXISTS (
        SELECT 1 FROM "_prisma_migrations"
        WHERE migration_name = '20260328150000_inventory_balance_to_warehouse'
          AND finished_at IS NOT NULL AND rolled_back_at IS NULL
      )
    $q$ INTO v_applied;
  END IF;

  IF v_applied THEN
    RETURN;
  END IF;

  IF EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'InventoryBalance_tenantId_itemId_locationId_key'
      AND conrelid = to_regclass('"InventoryBalance"')
  ) THEN
    ALTER TABLE "InventoryBalance" DROP CONSTRAINT "InventoryBalance_tenantId_itemId_locationId_key";
  END IF;
END $$;
