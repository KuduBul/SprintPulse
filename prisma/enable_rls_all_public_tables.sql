-- Lock the Supabase Data API out of every table in the public schema.
--
-- WHY: Supabase exposes the `public` schema through its Data API (PostgREST).
-- The `anon` key ships to every browser for sign-in, so a table without Row
-- Level Security can be read or changed by anyone holding that key.
--
-- WHAT IT DOES (idempotent, one transaction, changes NO data):
--   1. Enables RLS on every ordinary table in `public` that does not have it.
--      No policies are added, so `anon` and `authenticated` see no rows.
--   2. Revokes all table privileges in `public` from `anon` and `authenticated`
--      (TRUNCATE is not covered by RLS, so the grants are removed as well).
--   3. Stops Supabase from granting those roles access to tables created later.
--
-- WHY THE APP IS UNAFFECTED: SprintPulse reaches the database only through
-- Prisma as the `postgres` role, which has BYPASSRLS. The sign-up trigger
-- `handle_new_facilitator` is SECURITY DEFINER owned by `postgres`. Supabase
-- Auth and Storage use their own schemas and are not touched.
--
-- Apply to DEV first; apply to PRODUCTION only on the owner's explicit command.
-- Safe to run more than once.

BEGIN;

DO $$
DECLARE
  t record;
BEGIN
  FOR t IN
    SELECT c.relname
    FROM pg_class c
    JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'public'
      AND c.relkind IN ('r', 'p')
      AND NOT c.relrowsecurity
  LOOP
    EXECUTE format('ALTER TABLE public.%I ENABLE ROW LEVEL SECURITY', t.relname);
  END LOOP;
END
$$;

REVOKE ALL ON ALL TABLES IN SCHEMA public FROM anon, authenticated;
REVOKE ALL ON ALL SEQUENCES IN SCHEMA public FROM anon, authenticated;

ALTER DEFAULT PRIVILEGES FOR ROLE postgres IN SCHEMA public REVOKE ALL ON TABLES FROM anon, authenticated;
ALTER DEFAULT PRIVILEGES FOR ROLE postgres IN SCHEMA public REVOKE ALL ON SEQUENCES FROM anon, authenticated;

COMMIT;

-- Check (read-only): both numbers should be 0 after this script.
SELECT
  (SELECT count(*) FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
     WHERE n.nspname = 'public' AND c.relkind IN ('r', 'p') AND NOT c.relrowsecurity) AS tables_without_rls,
  (SELECT count(DISTINCT table_name) FROM information_schema.role_table_grants
     WHERE table_schema = 'public' AND grantee IN ('anon', 'authenticated')) AS tables_granted_to_public_roles;
