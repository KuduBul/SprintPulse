-- Delivery Diagnostics / Jira Evidence Engine: raw SQL Prisma cannot express
-- (spec jira-evidence-engine, task 2.2; R27.5, R27.7, R27.9, R11.1, R7.10).
--
-- Run AFTER prisma/diagnostics_evidence_engine.sql. Idempotent: safe to re-run.
-- Adds partial unique indexes, the snapshot immutability functions and triggers.
-- It does not drop, rename or alter any table or column. "DROP TRIGGER IF EXISTS"
-- only removes this file's own triggers so they can be recreated on re-run.
--
-- Not yet applied anywhere. Owner review first. Apply to the DEV database with:
--   node scripts/prisma-dev.js db execute --file prisma/diagnostics_evidence_engine_raw.sql --schema prisma/schema.prisma
-- Apply to PRODUCTION only on the owner's explicit command.
--
-- Already present in diagnostics_evidence_engine.sql (not repeated here):
--   "EvidenceSnapshot_idempotencyHash_revision_key" UNIQUE ("idempotencyHash", "revision").
--
-- Retention bypass: a transaction that runs
--   SELECT set_config('sprintpulse.diag_purge', 'on', true);
-- may UPDATE/DELETE frozen rows. The setting is transaction-local.

BEGIN;

-- ---------------------------------------------------------------------------
-- Partial unique indexes
-- ---------------------------------------------------------------------------

-- One open job per idempotency key (R27.7, R11.1).
CREATE UNIQUE INDEX IF NOT EXISTS "ExtractionJob_idempotencyHash_open_key"
  ON "ExtractionJob" ("idempotencyHash")
  WHERE "state" IN ('queued', 'running', 'waiting_rate_limit');

-- One non-revoked connection per (tenantKey, siteId).
CREATE UNIQUE INDEX IF NOT EXISTS "DiagnosticsConnection_tenantKey_siteId_active_key"
  ON "DiagnosticsConnection" ("tenantKey", "siteId")
  WHERE "status" <> 'revoked' AND "isDeleted" = false;

-- One live mapping per (connectionId, scopeId) (R7.10).
CREATE UNIQUE INDEX IF NOT EXISTS "ConnectionScope_connectionId_scopeId_active_key"
  ON "ConnectionScope" ("connectionId", "scopeId")
  WHERE "isDeleted" = false;

-- ---------------------------------------------------------------------------
-- Immutability (R27.5): reject writes to frozen snapshots with P0001 SNAPSHOT_FROZEN
-- ---------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION diag_purge_allowed() RETURNS boolean AS $$
  SELECT coalesce(current_setting('sprintpulse.diag_purge', true), '') = 'on'
$$ LANGUAGE sql STABLE;

-- EvidenceSnapshot: the staged -> published UPDATE passes because OLD is not yet frozen.
CREATE OR REPLACE FUNCTION diag_guard_snapshot() RETURNS trigger AS $$
BEGIN
  IF diag_purge_allowed() THEN RETURN COALESCE(NEW, OLD); END IF;
  IF OLD."frozen" OR OLD."status" = 'published' THEN
    RAISE EXCEPTION 'SNAPSHOT_FROZEN' USING ERRCODE = 'P0001';
  END IF;
  RETURN COALESCE(NEW, OLD);
END
$$ LANGUAGE plpgsql;

-- Child tables: look up the parent snapshot (NEW for INSERT, OLD for DELETE).
CREATE OR REPLACE FUNCTION diag_guard_child() RETURNS trigger AS $$
DECLARE
  s_frozen boolean;
  s_status text;
BEGIN
  IF diag_purge_allowed() THEN RETURN COALESCE(NEW, OLD); END IF;
  IF TG_OP IN ('UPDATE', 'DELETE') THEN
    SELECT "frozen", "status" INTO s_frozen, s_status
      FROM "EvidenceSnapshot" WHERE "id" = OLD."snapshotId";
    IF s_frozen OR s_status = 'published' THEN
      RAISE EXCEPTION 'SNAPSHOT_FROZEN' USING ERRCODE = 'P0001';
    END IF;
  END IF;
  IF TG_OP IN ('INSERT', 'UPDATE') THEN
    SELECT "frozen", "status" INTO s_frozen, s_status
      FROM "EvidenceSnapshot" WHERE "id" = NEW."snapshotId";
    IF s_frozen OR s_status = 'published' THEN
      RAISE EXCEPTION 'SNAPSHOT_FROZEN' USING ERRCODE = 'P0001';
    END IF;
  END IF;
  RETURN COALESCE(NEW, OLD);
END
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS diag_snapshot_guard ON "EvidenceSnapshot";
CREATE TRIGGER diag_snapshot_guard BEFORE UPDATE OR DELETE ON "EvidenceSnapshot"
  FOR EACH ROW EXECUTE FUNCTION diag_guard_snapshot();

DROP TRIGGER IF EXISTS diag_child_guard ON "SnapshotWorkItem";
CREATE TRIGGER diag_child_guard BEFORE INSERT OR UPDATE OR DELETE ON "SnapshotWorkItem"
  FOR EACH ROW EXECUTE FUNCTION diag_guard_child();

DROP TRIGGER IF EXISTS diag_child_guard ON "SnapshotFlowEvent";
CREATE TRIGGER diag_child_guard BEFORE INSERT OR UPDATE OR DELETE ON "SnapshotFlowEvent"
  FOR EACH ROW EXECUTE FUNCTION diag_guard_child();

DROP TRIGGER IF EXISTS diag_child_guard ON "SnapshotMeasure";
CREATE TRIGGER diag_child_guard BEFORE INSERT OR UPDATE OR DELETE ON "SnapshotMeasure"
  FOR EACH ROW EXECUTE FUNCTION diag_guard_child();

DROP TRIGGER IF EXISTS diag_child_guard ON "SnapshotObservation";
CREATE TRIGGER diag_child_guard BEFORE INSERT OR UPDATE OR DELETE ON "SnapshotObservation"
  FOR EACH ROW EXECUTE FUNCTION diag_guard_child();

DROP TRIGGER IF EXISTS diag_child_guard ON "SnapshotQualityIssue";
CREATE TRIGGER diag_child_guard BEFORE INSERT OR UPDATE OR DELETE ON "SnapshotQualityIssue"
  FOR EACH ROW EXECUTE FUNCTION diag_guard_child();

DROP TRIGGER IF EXISTS diag_child_guard ON "ConfigurationSnapshot";
CREATE TRIGGER diag_child_guard BEFORE INSERT OR UPDATE OR DELETE ON "ConfigurationSnapshot"
  FOR EACH ROW EXECUTE FUNCTION diag_guard_child();

-- SnapshotAnnotation is append-only on published snapshots (R28.8): INSERT allowed.
DROP TRIGGER IF EXISTS diag_child_guard ON "SnapshotAnnotation";
CREATE TRIGGER diag_child_guard BEFORE UPDATE OR DELETE ON "SnapshotAnnotation"
  FOR EACH ROW EXECUTE FUNCTION diag_guard_child();

COMMIT;
