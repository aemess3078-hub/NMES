-- NMES 2.0 Phase 0 / R5 (D3): align two WorkStandardMapping index names with the names Prisma expects.
--
-- PostgreSQL truncates identifiers to 63 characters. 20260928120000_work_standard_operation_mapping created these two
-- indexes with the truncated names, while schema.prisma / Prisma expects the (shorter, hashed-suffix) names below.
-- `prisma migrate diff` therefore reports two RenameIndex statements.
--
-- Rename only: no index definition changes, no rows touched. Each rename runs only when the old name exists and the
-- new name does not (idempotent; no-op when already aligned, e.g. Cheongun databases after 20260930120000).
-- The LotRule table is deliberately NOT dropped here (data preservation policy).

DO $$
BEGIN
  IF to_regclass('"WorkStandardMapping_tenantId_documentId_itemId_routingOperation"') IS NOT NULL
     AND to_regclass('"WorkStandardMapping_tenantId_documentId_itemId_routingOpera_key"') IS NULL THEN
    ALTER INDEX "WorkStandardMapping_tenantId_documentId_itemId_routingOperation"
      RENAME TO "WorkStandardMapping_tenantId_documentId_itemId_routingOpera_key";
  END IF;

  IF to_regclass('"WorkStandardMapping_tenantId_itemId_routingOperationId_isActive"') IS NOT NULL
     AND to_regclass('"WorkStandardMapping_tenantId_itemId_routingOperationId_isAc_idx"') IS NULL THEN
    ALTER INDEX "WorkStandardMapping_tenantId_itemId_routingOperationId_isActive"
      RENAME TO "WorkStandardMapping_tenantId_itemId_routingOperationId_isAc_idx";
  END IF;
END $$;
