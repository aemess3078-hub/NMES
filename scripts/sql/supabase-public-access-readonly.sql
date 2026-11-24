-- NMES 2.0 Phase 1 (H-13) — READ-ONLY check of Supabase "public" schema exposure. Run BEFORE production deployment.
--
-- Usage (psql 10+):  psql "<connection string>" -v ON_ERROR_STOP=1 -f scripts/sql/supabase-public-access-readonly.sql
-- Runs in a READ ONLY transaction and rolls back. SELECT only. Prints no credentials or row data.
-- Purpose: the application reads/writes the database only through Prisma (server side) and never uses the Supabase
-- client libraries or the anon key. If the Supabase Data API (PostgREST) is enabled for the project, tables in the
-- public schema may nevertheless be reachable with the public anon key unless RLS/grants block it. This script
-- shows whether that is possible. It does NOT change RLS, GRANT, REVOKE or any Data API setting.

BEGIN READ ONLY;

\echo '=== 1. API roles present on this server (Supabase only; empty on plain PostgreSQL) ==='
SELECT rolname FROM pg_roles WHERE rolname IN ('anon', 'authenticated', 'service_role') ORDER BY rolname;

SELECT (to_regrole('anon') IS NOT NULL) AS has_anon FROM (SELECT 1) s
\gset

\echo '=== 2. public tables and whether row level security is enabled ==='
SELECT count(*) FILTER (WHERE c.relrowsecurity)       AS tables_with_rls,
       count(*) FILTER (WHERE NOT c.relrowsecurity)   AS tables_without_rls,
       count(*)                                       AS tables_total
FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
WHERE n.nspname = 'public' AND c.relkind = 'r' AND c.relname <> '_prisma_migrations';

\if :has_anon
  \echo '=== 3. public tables the anon / authenticated roles can SELECT (should be 0 rows if the Data API must stay closed) ==='
  SELECT c.relname AS table_name,
         has_table_privilege('anon', c.oid, 'SELECT')          AS anon_select,
         has_table_privilege('anon', c.oid, 'INSERT')          AS anon_insert,
         has_table_privilege('authenticated', c.oid, 'SELECT') AS authenticated_select,
         c.relrowsecurity                                      AS rls_enabled
  FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
  WHERE n.nspname = 'public' AND c.relkind = 'r'
    AND (has_table_privilege('anon', c.oid, 'SELECT') OR has_table_privilege('authenticated', c.oid, 'SELECT'))
    AND NOT c.relrowsecurity
  ORDER BY c.relname;

  \echo '=== 4. default privileges that grant new public tables to the API roles ==='
  SELECT pg_get_userbyid(d.defaclrole) AS grantor, d.defaclobjtype AS objtype, d.defaclacl::text AS acl
  FROM pg_default_acl d JOIN pg_namespace n ON n.oid = d.defaclnamespace
  WHERE n.nspname = 'public';
\else
  \echo 'anon role not found: not a Supabase server (or roles removed). Sections 3-4 skipped.'
\endif

\echo '=== interpretation ==='
\echo ' * Section 3 returns rows AND the Data API is enabled for the project: tables are readable/writable with the public anon key,'
\echo '   bypassing application login. Report to the project owner; fix is a Supabase-side decision (enable RLS / revoke grants / disable Data API).'
\echo ' * The application itself does not depend on the Data API, so closing it should not affect NMES (verify in staging first).'
\echo ' * Whether the Data API is enabled is a project setting this script cannot see: check it in the Supabase dashboard.'

ROLLBACK;
