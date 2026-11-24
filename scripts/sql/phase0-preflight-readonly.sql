-- NMES 2.0 Phase 0 — READ-ONLY preflight for an EXISTING database, to be run BEFORE `npm run db:deploy`.
--
-- Usage (psql 10+):   psql "<connection string>" -v ON_ERROR_STOP=1 -f scripts/sql/phase0-preflight-readonly.sql
-- The whole script runs in a READ ONLY transaction and is rolled back: any write attempt fails.
-- It contains SELECT statements only (plus psql meta-commands). It does not touch data, does not create objects,
-- and prints no credentials. Sections that need a table which does not exist are skipped and say so.
-- Run it per database (customer) and keep the output with the deployment record.

BEGIN READ ONLY;

\echo '=== 1. server / schema ==='
SELECT version() AS server_version, current_database() AS database, current_schema() AS schema;

SELECT (to_regclass('"_prisma_migrations"') IS NOT NULL) AS has_history,
       (to_regclass('"WorkOrder"') IS NOT NULL)          AS has_workorder
\gset

\echo '=== 2. migration history (_prisma_migrations) ==='
\if :has_history
  \echo 'history table: present'
  SELECT count(*) AS rows_total,
         count(*) FILTER (WHERE finished_at IS NOT NULL AND rolled_back_at IS NULL) AS applied,
         count(*) FILTER (WHERE finished_at IS NULL AND rolled_back_at IS NULL)     AS failed_or_running,
         count(*) FILTER (WHERE rolled_back_at IS NOT NULL)                         AS rolled_back,
         max(migration_name) FILTER (WHERE finished_at IS NOT NULL)                 AS last_applied
  FROM "_prisma_migrations";

  \echo '--- migrations that are NOT cleanly applied (must be empty before deploy) ---'
  SELECT migration_name, started_at, finished_at, rolled_back_at
  FROM "_prisma_migrations"
  WHERE finished_at IS NULL OR rolled_back_at IS NOT NULL
  ORDER BY started_at;

  \echo '--- the three legacy migrations the Phase 0 repairs care about (expect applied=true on a running system) ---'
  SELECT m.name AS migration_name,
         EXISTS (SELECT 1 FROM "_prisma_migrations" p WHERE p.migration_name = m.name AND p.finished_at IS NOT NULL AND p.rolled_back_at IS NULL) AS applied
  FROM (VALUES
    ('20260328150000_inventory_balance_to_warehouse'),
    ('20260910000000_add_equipment_downtime_maintenance_integrity'),
    ('20260914190000_work_order_manufacturing_no_unique')
  ) AS m(name);

  \echo '--- Phase 0 repair migrations: recorded yet? (false before the first deploy of this release) ---'
  SELECT m.name AS migration_name,
         EXISTS (SELECT 1 FROM "_prisma_migrations" p WHERE p.migration_name = m.name AND p.finished_at IS NOT NULL AND p.rolled_back_at IS NULL) AS applied
  FROM (VALUES
    ('20260328145900_nmes2_repair_inventory_balance_location_unique'),
    ('20260909130000_nmes2_repair_lms_equipment_schema'),
    ('20260914100000_nmes2_repair_work_order_manufacturing_no_index'),
    ('20260929130000_nmes2_repair_numbering_support_schema'),
    ('20260930130000_nmes2_reconcile_index_names')
  ) AS m(name);
\else
  \echo 'history table: MISSING  ->  STOP. P3005 situation: do not run db:deploy; review `npm run db:baseline` (dry-run) with the DBA.'
\endif

\echo '=== 3. objects the repairs would create (exists=true means the repair is a no-op for that object) ==='
SELECT t.kind, t.name,
       CASE t.kind
         WHEN 'table' THEN to_regclass('"' || t.name || '"') IS NOT NULL
         ELSE EXISTS (SELECT 1 FROM pg_type ty JOIN pg_namespace n ON n.oid = ty.typnamespace WHERE ty.typname = t.name AND n.nspname = current_schema())
       END AS exists
FROM (VALUES
  ('table','EquipmentProblemType'), ('table','EquipmentRepairRequest'), ('table','EquipmentDailyCheck'),
  ('table','NumberingRule'), ('table','NumberingSequence'), ('table','SupportRequest'),
  ('enum','RepairRequestStatus'), ('enum','RepairPriority'), ('enum','CheckResult'),
  ('enum','NumberingRuleType'), ('enum','SupportType'), ('enum','SupportStatus'), ('enum','SupportPriority')
) AS t(kind, name)
ORDER BY t.kind, t.name;

\echo '=== 4. constraint / index state used by R1 and R3 ==='
SELECT 'InventoryBalance_tenantId_itemId_locationId_key' AS name,
       EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'InventoryBalance_tenantId_itemId_locationId_key') AS is_constraint,
       to_regclass('"InventoryBalance_tenantId_itemId_locationId_key"') IS NOT NULL AS relation_exists;

SELECT 'WorkOrder_tenantId_manufacturingNo_key' AS name,
       EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'WorkOrder_tenantId_manufacturingNo_key' AND conrelid = to_regclass('"WorkOrder"')) AS is_constraint,
       (SELECT (i.indpred IS NOT NULL) FROM pg_index i JOIN pg_class c ON c.oid = i.indexrelid
         WHERE c.relname = 'WorkOrder_tenantId_manufacturingNo_key' AND i.indrelid = to_regclass('"WorkOrder"')) AS index_is_partial,
       (SELECT i.indisunique FROM pg_index i JOIN pg_class c ON c.oid = i.indexrelid
         WHERE c.relname = 'WorkOrder_tenantId_manufacturingNo_key' AND i.indrelid = to_regclass('"WorkOrder"')) AS index_is_unique;

\echo '--- InventoryBalance unique indexes with a WHERE clause (non-LOT / with-LOT uniqueness) ---'
SELECT indexname, indexdef FROM pg_indexes WHERE tablename = 'InventoryBalance' AND indexdef ILIKE '%WHERE%' ORDER BY indexname;

\echo '=== 5. data conditions that would make the final unique constraint fail (must be 0 rows) ==='
\if :has_workorder
  SELECT "tenantId", "manufacturingNo", count(*) AS duplicates
  FROM "WorkOrder"
  WHERE "manufacturingNo" IS NOT NULL
  GROUP BY "tenantId", "manufacturingNo"
  HAVING count(*) > 1;
\else
  \echo 'WorkOrder table absent: skipped.'
\endif

\echo '=== 6. LotRule (legacy table, preserved by Phase 0; presence only) ==='
SELECT CASE WHEN to_regclass('"LotRule"') IS NULL THEN 'table absent' ELSE 'table present' END AS lotrule_table;

\echo '=== 7. foreign keys schema.prisma now declares as ON DELETE RESTRICT (confdeltype: r=RESTRICT, n=SET NULL, a=NO ACTION) ==='
SELECT conrelid::regclass AS table_name, conname, confdeltype
FROM pg_constraint
WHERE contype = 'f' AND conname IN (
  'DefectCorrectiveAction_assigneeId_fkey', 'DefectRecurrencePrevention_assigneeId_fkey', 'DefectRecurrencePrevention_verifierId_fkey',
  'EquipmentUsageHistory_itemId_fkey', 'EquipmentUsageHistory_operatorId_fkey', 'EquipmentUsageHistory_workOrderOperationId_fkey',
  'PurchaseOrderItem_workOrderOperationId_fkey', 'QualityInspection_lotId_fkey')
ORDER BY conname;

\echo '=== 8. WorkStandardMapping index names ==='
SELECT indexname FROM pg_indexes WHERE tablename = 'WorkStandardMapping' ORDER BY indexname;

\echo '=== interpretation ==='
\echo ' * failed_or_running > 0 or rolled_back > 0: STOP. Resolve per docs/NMES2-PHASE0-MIGRATION.md before deploying.'
\echo ' * history table MISSING: STOP. Do not run db:deploy; review `npm run db:baseline` (dry-run) with the DBA.'
\echo ' * section 5 returns rows: STOP. Duplicate manufacturing numbers must be resolved by the business owner first.'
\echo ' * the three legacy migrations applied=true and section 3 all exists=true: the repairs are expected to be no-ops.'
\echo ' * anything else (missing objects on a running system): record it and ask before deploying.'

ROLLBACK;
