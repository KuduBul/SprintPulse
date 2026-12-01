-- Flow experiment support: additive schema (spec flow-experiment-support, task 2.2).
--
-- Purpose: creates the three experiment tables ("FlowExperiment",
-- "FlowExperimentIteration", "BackfillRun"), adds nine nullable/defaulted columns to
-- "EvidenceSnapshot" and "ExtractionJob", and adds one partial unique index (at most one
-- active Backfill_Run per connection scope).
--
-- DEV DATABASE ONLY until the owner explicitly orders otherwise. Not yet applied anywhere.
-- Owner review first. Apply to the DEV database (.env.local) with:
--   node scripts/prisma-dev.js db execute --file prisma/flow_experiment_support.sql --schema prisma/schema.prisma
-- Never apply with a raw `npx prisma` command (it reads .env, which holds production).
--
-- Idempotent and safe to re-run: every CREATE uses IF NOT EXISTS, every ADD COLUMN uses
-- IF NOT EXISTS, and the one foreign key is guarded by a pg_constraint lookup (Postgres
-- has no IF NOT EXISTS for ADD CONSTRAINT). Everything runs in one transaction, so a
-- failure leaves no partial change.
--
-- Applies no DROP, no RENAME and no ALTER COLUMN ... TYPE. It touches no existing
-- column or row: the new columns on existing tables are nullable or carry a default.
--
-- Generated without a database connection by:
--   npx prisma migrate diff --from-schema-datamodel <HEAD prisma/schema.prisma> \
--     --to-schema-datamodel prisma/schema.prisma --script
-- Edits after generation: this header, BEGIN/COMMIT, IF NOT EXISTS on every statement,
-- the guarded foreign key, and the raw partial unique index below.
-- Prisma "@updatedAt" columns ("updatedAt") have no database default, matching schema.prisma.
--
-- Immutability note (prisma/diagnostics_evidence_engine_raw.sql): the trigger
-- "diag_snapshot_guard" on "EvidenceSnapshot" raises SNAPSHOT_FROZEN only when
-- OLD."frozen" is true or OLD."status" = 'published'. Staged rows are writable, so the new
-- columns ("measureSetVersion", "definitionHash", "blockingSignal", "closeLagHours",
-- "populationInfo") are written during STAGING (INSERT, or UPDATE of a staged row) and are
-- read-only once the row is published, as intended. This file adds ADD COLUMN only, which
-- fires no row trigger and leaves existing published rows untouched (the defaulted
-- "measureSetVersion" is applied by Postgres as a table-level default, not a row UPDATE).

BEGIN;

-- ---------------------------------------------------------------------------
-- New tables
-- ---------------------------------------------------------------------------

-- CreateTable
CREATE TABLE IF NOT EXISTS "FlowExperiment" (
    "id" TEXT NOT NULL,
    "tenantKey" TEXT NOT NULL,
    "connectionScopeId" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "description" TEXT,
    "status" TEXT NOT NULL DEFAULT 'draft',
    "plannedIterationCount" INTEGER NOT NULL DEFAULT 3,
    "startedAt" TIMESTAMPTZ(3),
    "isDeleted" BOOLEAN NOT NULL DEFAULT false,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "FlowExperiment_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE IF NOT EXISTS "FlowExperimentIteration" (
    "id" TEXT NOT NULL,
    "tenantKey" TEXT NOT NULL,
    "experimentId" TEXT NOT NULL,
    "iterationId" TEXT NOT NULL,
    "period" TEXT NOT NULL,
    "ordinal" INTEGER NOT NULL,

    CONSTRAINT "FlowExperimentIteration_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE IF NOT EXISTS "BackfillRun" (
    "id" TEXT NOT NULL,
    "tenantKey" TEXT NOT NULL,
    "connectionScopeId" TEXT NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'queued',
    "iterationIds" JSONB NOT NULL,
    "currentIndex" INTEGER NOT NULL DEFAULT 0,
    "results" JSONB NOT NULL DEFAULT '[]',
    "isDeleted" BOOLEAN NOT NULL DEFAULT false,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ(3) NOT NULL,
    "finishedAt" TIMESTAMPTZ(3),

    CONSTRAINT "BackfillRun_pkey" PRIMARY KEY ("id")
);

-- ---------------------------------------------------------------------------
-- Additive columns on existing tables (nullable or defaulted)
-- ---------------------------------------------------------------------------

-- AlterTable
ALTER TABLE "EvidenceSnapshot" ADD COLUMN IF NOT EXISTS "measureSetVersion" INTEGER NOT NULL DEFAULT 1;
ALTER TABLE "EvidenceSnapshot" ADD COLUMN IF NOT EXISTS "definitionHash" TEXT;
ALTER TABLE "EvidenceSnapshot" ADD COLUMN IF NOT EXISTS "blockingSignal" TEXT;
ALTER TABLE "EvidenceSnapshot" ADD COLUMN IF NOT EXISTS "closeLagHours" DOUBLE PRECISION;
ALTER TABLE "EvidenceSnapshot" ADD COLUMN IF NOT EXISTS "populationInfo" JSONB;

-- AlterTable
ALTER TABLE "ExtractionJob" ADD COLUMN IF NOT EXISTS "kind" TEXT NOT NULL DEFAULT 'refresh';
ALTER TABLE "ExtractionJob" ADD COLUMN IF NOT EXISTS "sourceJobId" TEXT;
ALTER TABLE "ExtractionJob" ADD COLUMN IF NOT EXISTS "requestedFields" JSONB;
ALTER TABLE "ExtractionJob" ADD COLUMN IF NOT EXISTS "backfillRunId" TEXT;

-- ---------------------------------------------------------------------------
-- Indexes
-- ---------------------------------------------------------------------------

-- CreateIndex
CREATE INDEX IF NOT EXISTS "FlowExperiment_tenantKey_idx" ON "FlowExperiment"("tenantKey");

-- CreateIndex
CREATE INDEX IF NOT EXISTS "FlowExperiment_connectionScopeId_idx" ON "FlowExperiment"("connectionScopeId");

-- CreateIndex
CREATE INDEX IF NOT EXISTS "FlowExperimentIteration_tenantKey_idx" ON "FlowExperimentIteration"("tenantKey");

-- CreateIndex
CREATE UNIQUE INDEX IF NOT EXISTS "FlowExperimentIteration_experimentId_iterationId_key" ON "FlowExperimentIteration"("experimentId", "iterationId");

-- CreateIndex
CREATE INDEX IF NOT EXISTS "BackfillRun_tenantKey_idx" ON "BackfillRun"("tenantKey");

-- One active Backfill_Run per Connection_Scope (R16.3). Prisma cannot express a partial
-- index, so it is raw SQL here and invisible to schema.prisma.
CREATE UNIQUE INDEX IF NOT EXISTS "BackfillRun_connectionScopeId_active_key"
  ON "BackfillRun" ("connectionScopeId")
  WHERE "status" IN ('queued', 'running') AND "isDeleted" = false;

-- ---------------------------------------------------------------------------
-- Foreign key (guarded: re-run safe)
-- ---------------------------------------------------------------------------

-- AddForeignKey
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'FlowExperimentIteration_experimentId_fkey'
  ) THEN
    ALTER TABLE "FlowExperimentIteration"
      ADD CONSTRAINT "FlowExperimentIteration_experimentId_fkey"
      FOREIGN KEY ("experimentId") REFERENCES "FlowExperiment"("id")
      ON DELETE RESTRICT ON UPDATE CASCADE;
  END IF;
END
$$;

COMMIT;
