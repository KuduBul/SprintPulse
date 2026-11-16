-- Delivery Diagnostics / Jira Evidence Engine: additive tables (spec jira-evidence-engine, task 2.1).
--
-- ADDITIVE ONLY. Creates 20 new tables, their indexes and foreign keys. It does not
-- drop, rename, retype or alter any existing table or column. The only reference to an
-- existing table is the FK "ConnectionScope"."teamId" -> "Team"("id").
--
-- Apply to the DEV database first (.env.local). Apply to PRODUCTION only on the
-- owner's explicit command.
--
-- Generated without a database connection by:
--   npx prisma migrate diff --from-schema-datamodel <HEAD prisma/schema.prisma> \
--     --to-schema-datamodel prisma/schema.prisma --script
-- Edits after generation: this header, BEGIN/COMMIT, and IF NOT EXISTS on CREATE TABLE
-- and CREATE [UNIQUE] INDEX. Postgres has no IF NOT EXISTS for ADD CONSTRAINT, so a
-- re-run after a successful apply fails at the first FK and the whole transaction rolls
-- back with no change.
--
-- Precedent: prisma/phase_2b_columns.sql (hand-applied SQL, no prisma/migrations history).

BEGIN;

-- CreateTable
CREATE TABLE IF NOT EXISTS "DiagnosticsConnection" (
    "id" TEXT NOT NULL,
    "tenantKey" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "authType" TEXT NOT NULL,
    "siteId" TEXT NOT NULL,
    "siteUrl" TEXT NOT NULL,
    "siteName" VARCHAR(255) NOT NULL,
    "status" TEXT NOT NULL,
    "credentials" JSONB,
    "tokenExpiresAt" TIMESTAMPTZ(3),
    "grantedScopes" TEXT[],
    "capabilityReport" JSONB,
    "capabilityCheckedAt" TIMESTAMPTZ(3),
    "healthStatus" TEXT,
    "healthRemediation" TEXT,
    "healthCheckedAt" TIMESTAMPTZ(3),
    "rateSnapshot" JSONB,
    "isDeleted" BOOLEAN NOT NULL DEFAULT false,
    "revokedAt" TIMESTAMPTZ(3),
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "DiagnosticsConnection_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE IF NOT EXISTS "ConnectionScope" (
    "id" TEXT NOT NULL,
    "tenantKey" TEXT NOT NULL,
    "connectionId" TEXT NOT NULL,
    "scopeId" TEXT NOT NULL,
    "scopeName" VARCHAR(255) NOT NULL,
    "teamId" TEXT NOT NULL,
    "isDeleted" BOOLEAN NOT NULL DEFAULT false,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "ConnectionScope_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE IF NOT EXISTS "TeamConfigurationVersion" (
    "id" TEXT NOT NULL,
    "tenantKey" TEXT NOT NULL,
    "connectionScopeId" TEXT NOT NULL,
    "version" INTEGER NOT NULL,
    "config" JSONB NOT NULL,
    "isDeleted" BOOLEAN NOT NULL DEFAULT false,
    "createdBy" TEXT NOT NULL,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "TeamConfigurationVersion_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE IF NOT EXISTS "ExtractionJob" (
    "id" TEXT NOT NULL,
    "tenantKey" TEXT NOT NULL,
    "connectionId" TEXT NOT NULL,
    "connectionScopeId" TEXT NOT NULL,
    "iterationId" TEXT NOT NULL,
    "asOf" TIMESTAMPTZ(3) NOT NULL,
    "asOfMode" TEXT NOT NULL,
    "configVersion" INTEGER NOT NULL,
    "ruleSetVersion" TEXT NOT NULL,
    "idempotencyHash" TEXT NOT NULL,
    "repull" BOOLEAN NOT NULL DEFAULT false,
    "state" TEXT NOT NULL,
    "phase" TEXT NOT NULL DEFAULT 'DISCOVER',
    "phaseCursor" JSONB,
    "progressMarker" INTEGER NOT NULL DEFAULT 0,
    "lastClaimMarker" INTEGER NOT NULL DEFAULT -1,
    "stepAttempts" INTEGER NOT NULL DEFAULT 0,
    "leaseOwner" TEXT,
    "leaseExpiresAt" TIMESTAMPTZ(3),
    "resumeAt" TIMESTAMPTZ(3),
    "waitReason" TEXT,
    "rateWaitMs" INTEGER NOT NULL DEFAULT 0,
    "pagesCompleted" INTEGER NOT NULL DEFAULT 0,
    "itemsRetrieved" INTEGER NOT NULL DEFAULT 0,
    "failureReason" TEXT,
    "cancelRequestedAt" TIMESTAMPTZ(3),
    "requestCounts" JSONB,
    "snapshotId" TEXT,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ(3) NOT NULL,
    "finishedAt" TIMESTAMPTZ(3),

    CONSTRAINT "ExtractionJob_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE IF NOT EXISTS "ExtractionJobRequestCount" (
    "jobId" TEXT NOT NULL,
    "tenantKey" TEXT NOT NULL,
    "endpoint" TEXT NOT NULL,
    "count" INTEGER NOT NULL DEFAULT 0,
    "updatedAt" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "ExtractionJobRequestCount_pkey" PRIMARY KEY ("jobId","endpoint")
);

-- CreateTable
CREATE TABLE IF NOT EXISTS "PageLedgerEntry" (
    "id" TEXT NOT NULL,
    "tenantKey" TEXT NOT NULL,
    "jobId" TEXT NOT NULL,
    "phase" TEXT NOT NULL,
    "sequenceKey" TEXT NOT NULL,
    "pageIndex" INTEGER NOT NULL,
    "endpoint" TEXT NOT NULL,
    "itemSet" JSONB,
    "requestCursor" TEXT,
    "responseCursor" TEXT,
    "itemCount" INTEGER NOT NULL DEFAULT 0,
    "httpStatus" INTEGER,
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "status" TEXT NOT NULL,
    "failureCode" TEXT,
    "fetchedAt" TIMESTAMPTZ(3),
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "PageLedgerEntry_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE IF NOT EXISTS "RawPayload" (
    "id" TEXT NOT NULL,
    "tenantKey" TEXT NOT NULL,
    "ledgerId" TEXT NOT NULL,
    "body" JSONB NOT NULL,
    "fetchedAt" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "RawPayload_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE IF NOT EXISTS "EvidenceSnapshot" (
    "id" TEXT NOT NULL,
    "tenantKey" TEXT NOT NULL,
    "connectionScopeId" TEXT NOT NULL,
    "jobId" TEXT NOT NULL,
    "iterationId" TEXT NOT NULL,
    "iterationStart" TIMESTAMPTZ(3),
    "iteration" JSONB NOT NULL,
    "idempotencyHash" TEXT NOT NULL,
    "revision" INTEGER,
    "status" TEXT NOT NULL,
    "frozen" BOOLEAN NOT NULL DEFAULT false,
    "asOf" TIMESTAMPTZ(3) NOT NULL,
    "asOfMode" TEXT NOT NULL,
    "connectorVersion" TEXT NOT NULL,
    "configVersion" INTEGER NOT NULL,
    "config" JSONB NOT NULL,
    "schemaVersion" TEXT NOT NULL,
    "ruleSet" JSONB NOT NULL,
    "thresholds" JSONB NOT NULL,
    "completeness" JSONB NOT NULL,
    "qualityState" TEXT NOT NULL,
    "capabilityReport" JSONB NOT NULL,
    "continuityFlags" TEXT[],
    "continuityDetail" JSONB NOT NULL,
    "measures" JSONB NOT NULL,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "publishedAt" TIMESTAMPTZ(3),

    CONSTRAINT "EvidenceSnapshot_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE IF NOT EXISTS "SnapshotWorkItem" (
    "id" TEXT NOT NULL,
    "snapshotId" TEXT NOT NULL,
    "tenantKey" TEXT NOT NULL,
    "sourceId" TEXT NOT NULL,
    "data" JSONB NOT NULL,
    "assignee" JSONB,
    "results" JSONB NOT NULL,

    CONSTRAINT "SnapshotWorkItem_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE IF NOT EXISTS "SnapshotFlowEvent" (
    "id" TEXT NOT NULL,
    "snapshotId" TEXT NOT NULL,
    "tenantKey" TEXT NOT NULL,
    "eventId" TEXT NOT NULL,
    "workItemSourceId" TEXT NOT NULL,
    "seq" INTEGER NOT NULL,
    "data" JSONB NOT NULL,
    "actor" JSONB,

    CONSTRAINT "SnapshotFlowEvent_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE IF NOT EXISTS "SnapshotMeasure" (
    "id" TEXT NOT NULL,
    "snapshotId" TEXT NOT NULL,
    "tenantKey" TEXT NOT NULL,
    "measureKey" TEXT NOT NULL,
    "data" JSONB NOT NULL,

    CONSTRAINT "SnapshotMeasure_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE IF NOT EXISTS "SnapshotObservation" (
    "id" TEXT NOT NULL,
    "snapshotId" TEXT NOT NULL,
    "tenantKey" TEXT NOT NULL,
    "ordinal" INTEGER NOT NULL,
    "data" JSONB NOT NULL,

    CONSTRAINT "SnapshotObservation_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE IF NOT EXISTS "SnapshotQualityIssue" (
    "id" TEXT NOT NULL,
    "snapshotId" TEXT NOT NULL,
    "tenantKey" TEXT NOT NULL,
    "code" TEXT NOT NULL,
    "severity" TEXT NOT NULL,
    "data" JSONB NOT NULL,

    CONSTRAINT "SnapshotQualityIssue_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE IF NOT EXISTS "ConfigurationSnapshot" (
    "id" TEXT NOT NULL,
    "snapshotId" TEXT NOT NULL,
    "tenantKey" TEXT NOT NULL,
    "board" JSONB NOT NULL,
    "statuses" JSONB NOT NULL,
    "configVersion" INTEGER NOT NULL,

    CONSTRAINT "ConfigurationSnapshot_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE IF NOT EXISTS "SnapshotAnnotation" (
    "id" TEXT NOT NULL,
    "snapshotId" TEXT NOT NULL,
    "tenantKey" TEXT NOT NULL,
    "authorId" TEXT NOT NULL,
    "text" VARCHAR(2000) NOT NULL,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "SnapshotAnnotation_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE IF NOT EXISTS "RateBudget" (
    "key" TEXT NOT NULL,
    "tenantKey" TEXT NOT NULL,
    "windowStart" BIGINT NOT NULL,
    "used" INTEGER NOT NULL,
    "limit" INTEGER NOT NULL,
    "updatedAt" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "RateBudget_pkey" PRIMARY KEY ("key")
);

-- CreateTable
CREATE TABLE IF NOT EXISTS "RateGate" (
    "id" TEXT NOT NULL,
    "tenantKey" TEXT NOT NULL,
    "siteId" TEXT NOT NULL,
    "resumeAt" TIMESTAMPTZ(3) NOT NULL,
    "reason" TEXT NOT NULL,

    CONSTRAINT "RateGate_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE IF NOT EXISTS "AppQuota" (
    "id" TEXT NOT NULL DEFAULT 'jira',
    "tenantKey" TEXT NOT NULL DEFAULT 'app',
    "limit" INTEGER,
    "remaining" INTEGER,
    "resetAt" TIMESTAMPTZ(3),
    "receivedAt" TIMESTAMPTZ(3),

    CONSTRAINT "AppQuota_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE IF NOT EXISTS "OAuthState" (
    "id" TEXT NOT NULL,
    "tenantKey" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "stateHash" TEXT NOT NULL,
    "nonceHash" TEXT NOT NULL,
    "expiresAt" TIMESTAMPTZ(3) NOT NULL,
    "usedAt" TIMESTAMPTZ(3),
    "pendingCredential" JSONB,
    "pendingSites" JSONB,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "OAuthState_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE IF NOT EXISTS "DiagnosticsOpLog" (
    "id" TEXT NOT NULL,
    "tenantKey" TEXT,
    "level" TEXT NOT NULL,
    "event" TEXT NOT NULL,
    "data" JSONB,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "DiagnosticsOpLog_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX IF NOT EXISTS "DiagnosticsConnection_tenantKey_idx" ON "DiagnosticsConnection"("tenantKey");

-- CreateIndex
CREATE INDEX IF NOT EXISTS "DiagnosticsConnection_tenantKey_siteId_idx" ON "DiagnosticsConnection"("tenantKey", "siteId");

-- CreateIndex
CREATE INDEX IF NOT EXISTS "ConnectionScope_tenantKey_idx" ON "ConnectionScope"("tenantKey");

-- CreateIndex
CREATE INDEX IF NOT EXISTS "ConnectionScope_teamId_idx" ON "ConnectionScope"("teamId");

-- CreateIndex
CREATE INDEX IF NOT EXISTS "TeamConfigurationVersion_tenantKey_idx" ON "TeamConfigurationVersion"("tenantKey");

-- CreateIndex
CREATE UNIQUE INDEX IF NOT EXISTS "TeamConfigurationVersion_connectionScopeId_version_key" ON "TeamConfigurationVersion"("connectionScopeId", "version");

-- CreateIndex
CREATE INDEX IF NOT EXISTS "ExtractionJob_tenantKey_idx" ON "ExtractionJob"("tenantKey");

-- CreateIndex
CREATE INDEX IF NOT EXISTS "ExtractionJob_state_resumeAt_idx" ON "ExtractionJob"("state", "resumeAt");

-- CreateIndex
CREATE INDEX IF NOT EXISTS "ExtractionJob_idempotencyHash_idx" ON "ExtractionJob"("idempotencyHash");

-- CreateIndex
CREATE INDEX IF NOT EXISTS "ExtractionJobRequestCount_tenantKey_idx" ON "ExtractionJobRequestCount"("tenantKey");

-- CreateIndex
CREATE INDEX IF NOT EXISTS "PageLedgerEntry_tenantKey_idx" ON "PageLedgerEntry"("tenantKey");

-- CreateIndex
CREATE INDEX IF NOT EXISTS "PageLedgerEntry_jobId_status_idx" ON "PageLedgerEntry"("jobId", "status");

-- CreateIndex
CREATE UNIQUE INDEX IF NOT EXISTS "PageLedgerEntry_jobId_sequenceKey_pageIndex_key" ON "PageLedgerEntry"("jobId", "sequenceKey", "pageIndex");

-- CreateIndex
CREATE UNIQUE INDEX IF NOT EXISTS "RawPayload_ledgerId_key" ON "RawPayload"("ledgerId");

-- CreateIndex
CREATE INDEX IF NOT EXISTS "RawPayload_fetchedAt_idx" ON "RawPayload"("fetchedAt");

-- CreateIndex
CREATE INDEX IF NOT EXISTS "RawPayload_tenantKey_idx" ON "RawPayload"("tenantKey");

-- CreateIndex
CREATE UNIQUE INDEX IF NOT EXISTS "EvidenceSnapshot_jobId_key" ON "EvidenceSnapshot"("jobId");

-- CreateIndex
CREATE INDEX IF NOT EXISTS "EvidenceSnapshot_tenantKey_idx" ON "EvidenceSnapshot"("tenantKey");

-- CreateIndex
CREATE INDEX IF NOT EXISTS "EvidenceSnapshot_connectionScopeId_status_iterationStart_idx" ON "EvidenceSnapshot"("connectionScopeId", "status", "iterationStart");

-- CreateIndex
CREATE INDEX IF NOT EXISTS "EvidenceSnapshot_publishedAt_idx" ON "EvidenceSnapshot"("publishedAt");

-- CreateIndex
CREATE UNIQUE INDEX IF NOT EXISTS "EvidenceSnapshot_idempotencyHash_revision_key" ON "EvidenceSnapshot"("idempotencyHash", "revision");

-- CreateIndex
CREATE INDEX IF NOT EXISTS "SnapshotWorkItem_tenantKey_idx" ON "SnapshotWorkItem"("tenantKey");

-- CreateIndex
CREATE UNIQUE INDEX IF NOT EXISTS "SnapshotWorkItem_snapshotId_sourceId_key" ON "SnapshotWorkItem"("snapshotId", "sourceId");

-- CreateIndex
CREATE INDEX IF NOT EXISTS "SnapshotFlowEvent_snapshotId_workItemSourceId_seq_idx" ON "SnapshotFlowEvent"("snapshotId", "workItemSourceId", "seq");

-- CreateIndex
CREATE INDEX IF NOT EXISTS "SnapshotFlowEvent_tenantKey_idx" ON "SnapshotFlowEvent"("tenantKey");

-- CreateIndex
CREATE UNIQUE INDEX IF NOT EXISTS "SnapshotFlowEvent_snapshotId_eventId_key" ON "SnapshotFlowEvent"("snapshotId", "eventId");

-- CreateIndex
CREATE INDEX IF NOT EXISTS "SnapshotMeasure_tenantKey_idx" ON "SnapshotMeasure"("tenantKey");

-- CreateIndex
CREATE UNIQUE INDEX IF NOT EXISTS "SnapshotMeasure_snapshotId_measureKey_key" ON "SnapshotMeasure"("snapshotId", "measureKey");

-- CreateIndex
CREATE INDEX IF NOT EXISTS "SnapshotObservation_tenantKey_idx" ON "SnapshotObservation"("tenantKey");

-- CreateIndex
CREATE UNIQUE INDEX IF NOT EXISTS "SnapshotObservation_snapshotId_ordinal_key" ON "SnapshotObservation"("snapshotId", "ordinal");

-- CreateIndex
CREATE INDEX IF NOT EXISTS "SnapshotQualityIssue_snapshotId_idx" ON "SnapshotQualityIssue"("snapshotId");

-- CreateIndex
CREATE INDEX IF NOT EXISTS "SnapshotQualityIssue_tenantKey_idx" ON "SnapshotQualityIssue"("tenantKey");

-- CreateIndex
CREATE UNIQUE INDEX IF NOT EXISTS "ConfigurationSnapshot_snapshotId_key" ON "ConfigurationSnapshot"("snapshotId");

-- CreateIndex
CREATE INDEX IF NOT EXISTS "ConfigurationSnapshot_tenantKey_idx" ON "ConfigurationSnapshot"("tenantKey");

-- CreateIndex
CREATE INDEX IF NOT EXISTS "SnapshotAnnotation_snapshotId_idx" ON "SnapshotAnnotation"("snapshotId");

-- CreateIndex
CREATE INDEX IF NOT EXISTS "SnapshotAnnotation_tenantKey_idx" ON "SnapshotAnnotation"("tenantKey");

-- CreateIndex
CREATE INDEX IF NOT EXISTS "RateBudget_tenantKey_idx" ON "RateBudget"("tenantKey");

-- CreateIndex
CREATE INDEX IF NOT EXISTS "RateGate_tenantKey_idx" ON "RateGate"("tenantKey");

-- CreateIndex
CREATE UNIQUE INDEX IF NOT EXISTS "RateGate_tenantKey_siteId_key" ON "RateGate"("tenantKey", "siteId");

-- CreateIndex
CREATE INDEX IF NOT EXISTS "AppQuota_tenantKey_idx" ON "AppQuota"("tenantKey");

-- CreateIndex
CREATE UNIQUE INDEX IF NOT EXISTS "OAuthState_stateHash_key" ON "OAuthState"("stateHash");

-- CreateIndex
CREATE INDEX IF NOT EXISTS "OAuthState_tenantKey_idx" ON "OAuthState"("tenantKey");

-- CreateIndex
CREATE INDEX IF NOT EXISTS "OAuthState_expiresAt_idx" ON "OAuthState"("expiresAt");

-- CreateIndex
CREATE INDEX IF NOT EXISTS "DiagnosticsOpLog_createdAt_idx" ON "DiagnosticsOpLog"("createdAt");

-- CreateIndex
CREATE INDEX IF NOT EXISTS "DiagnosticsOpLog_tenantKey_idx" ON "DiagnosticsOpLog"("tenantKey");

-- AddForeignKey
ALTER TABLE "ConnectionScope" ADD CONSTRAINT "ConnectionScope_connectionId_fkey" FOREIGN KEY ("connectionId") REFERENCES "DiagnosticsConnection"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ConnectionScope" ADD CONSTRAINT "ConnectionScope_teamId_fkey" FOREIGN KEY ("teamId") REFERENCES "Team"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "TeamConfigurationVersion" ADD CONSTRAINT "TeamConfigurationVersion_connectionScopeId_fkey" FOREIGN KEY ("connectionScopeId") REFERENCES "ConnectionScope"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ExtractionJob" ADD CONSTRAINT "ExtractionJob_connectionId_fkey" FOREIGN KEY ("connectionId") REFERENCES "DiagnosticsConnection"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ExtractionJobRequestCount" ADD CONSTRAINT "ExtractionJobRequestCount_jobId_fkey" FOREIGN KEY ("jobId") REFERENCES "ExtractionJob"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "PageLedgerEntry" ADD CONSTRAINT "PageLedgerEntry_jobId_fkey" FOREIGN KEY ("jobId") REFERENCES "ExtractionJob"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "RawPayload" ADD CONSTRAINT "RawPayload_ledgerId_fkey" FOREIGN KEY ("ledgerId") REFERENCES "PageLedgerEntry"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "EvidenceSnapshot" ADD CONSTRAINT "EvidenceSnapshot_connectionScopeId_fkey" FOREIGN KEY ("connectionScopeId") REFERENCES "ConnectionScope"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "SnapshotWorkItem" ADD CONSTRAINT "SnapshotWorkItem_snapshotId_fkey" FOREIGN KEY ("snapshotId") REFERENCES "EvidenceSnapshot"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "SnapshotFlowEvent" ADD CONSTRAINT "SnapshotFlowEvent_snapshotId_fkey" FOREIGN KEY ("snapshotId") REFERENCES "EvidenceSnapshot"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "SnapshotMeasure" ADD CONSTRAINT "SnapshotMeasure_snapshotId_fkey" FOREIGN KEY ("snapshotId") REFERENCES "EvidenceSnapshot"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "SnapshotObservation" ADD CONSTRAINT "SnapshotObservation_snapshotId_fkey" FOREIGN KEY ("snapshotId") REFERENCES "EvidenceSnapshot"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "SnapshotQualityIssue" ADD CONSTRAINT "SnapshotQualityIssue_snapshotId_fkey" FOREIGN KEY ("snapshotId") REFERENCES "EvidenceSnapshot"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ConfigurationSnapshot" ADD CONSTRAINT "ConfigurationSnapshot_snapshotId_fkey" FOREIGN KEY ("snapshotId") REFERENCES "EvidenceSnapshot"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "SnapshotAnnotation" ADD CONSTRAINT "SnapshotAnnotation_snapshotId_fkey" FOREIGN KEY ("snapshotId") REFERENCES "EvidenceSnapshot"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

COMMIT;
