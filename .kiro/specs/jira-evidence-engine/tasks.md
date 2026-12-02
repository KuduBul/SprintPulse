# Implementation Plan: Jira Evidence Engine

## Overview

Build order follows the design's "Phased build order". Milestone 1 is the API-token prototype against board 919, run locally only. Later milestones add OAuth, the remaining screens, the non-fixed threshold sources and continuity, retention and cron steps, the remaining golden fixtures, and hardening. Code is TypeScript (strict) on Next.js 15, Prisma 5, Zod v4, Vitest and fast-check, following the existing service-factory, `withAuth`, audit-in-transaction and soft-delete conventions.

## Safety rules (apply to every task)

- Dev database only. Local runs read `.env.local`, which overrides `.env` (production). Schema changes go only through `npm run db:migrate` (or `npm run db:push` / `npm run db:studio`). Never run a raw `npx prisma ...` command: it reads `.env` and changes production. See `docs/ENVIRONMENTS.md`.
- No push to GitHub, no deploy, no Vercel CLI, no `deploy-to-vercel` skill. A push to `main` auto-deploys the live site; any other branch creates a preview. Work on the local `phase-2-retro` branch.
- Secrets by environment variable name only (`DIAGNOSTICS_JIRA_API_TOKEN`, `DIAGNOSTICS_VAULT_KEYS`, `DIAGNOSTICS_PSEUDONYM_KEY`, `JIRA_OAUTH_CLIENT_SECRET`, `CRON_SECRET`, ...). The owner puts values in `.env.local`. The agent never reads, prints, logs or commits secret values, and never echoes `.env` or `.env.local` contents.
- The repo is public. Fixtures, seeds and tests use synthetic data only (`example.atlassian.net`, keys like `TST-1`, `Person A`, `synthetic-account-1`). No real board 919 data (keys, titles, names, account IDs, payloads, request logs) is ever committed.
- The feature ships dark: with `NEXT_PUBLIC_DIAGNOSTICS_ENABLED` unset or not exactly `"true"`, the existing suite must pass unchanged and no diagnostics UI, route, DB access or source request is reachable.

## Tasks

### Milestone 1: API-token prototype against board 919, local only

- [x] 1. Foundations: flag, env, dependencies, audit actions and validators
  - [x] 1.1 Add the Diagnostics_Flag and route guard
    - Create `lib/diagnostics/flag.ts` with `isDiagnosticsEnabled()` (exact `"true"` match) and `DIAGNOSTICS_ENABLED`
    - Create `lib/api/diagnosticsGuard.ts` with `withDiagnosticsFlag(handler)` returning `notFoundError('Resource not found')` before auth, Zod or DB access, composed as `withDiagnosticsFlag(withAuth(...))`, plus the tenant 404 helper
    - _Requirements: 1.1, 1.2, 1.5, 1.7, 1.8_
  - [ ]* 1.2 Write property test for flag predicates
    - **Property 1: Exact-"true" flag predicates**
    - **Validates: Requirements 1.1, 1.5, 1.8, 4.2**
  - [x] 1.3 Add the typed server env module and pin the timezone dependency
    - Add `@date-fns/tz` at exact version `1.5.0` with `npm install --save-exact @date-fns/tz@1.5.0`
    - Create `lib/diagnostics/env.ts` (imports `server-only`, lazily read, validated on first use): API-token mode vars (`DIAGNOSTICS_API_TOKEN_MODE`, `DIAGNOSTICS_JIRA_SITE_URL`, `DIAGNOSTICS_JIRA_EMAIL`, `DIAGNOSTICS_JIRA_API_TOKEN`), vault and pseudonym keys, rate and backoff settings, step budget / lease / function max (`stepBudget <= functionMax - 10`, `lease > stepBudget`), job limits, supplementary cap; errors name the variable only, never its value
    - Add the variable names (no values) to the existing env documentation template used by the repo
    - _Requirements: 4.2, 4.5, 4.6, 11.2, 11.11, 12.4, 8.10_
  - [ ]* 1.4 Write unit tests for env validation
    - Missing, empty and malformed variables produce errors naming only the variable; API-token mode is off for `"TRUE"`, `"1"`, `""` and unset; invalid step/lease combinations throw
    - _Requirements: 4.2, 4.6, 11.2_
  - [x] 1.5 Add audit actions, restricted audit metadata builder and op log helper
    - Extend `AuditAction` in `lib/services/auditLogger.ts` additively with distinct `DIAG_*` actions for every mutation in R32.1 plus `DIAG_OAUTH_CALLBACK_REJECTED`, `DIAG_OAUTH_CALLBACK_FAILED`, `DIAG_CONNECTION_CREDENTIALS_UNREADABLE`, `EVIDENCE_SNAPSHOT_PUBLISHED`, `DIAG_RETENTION_RUN`
    - Create a typed audit metadata builder that accepts only IDs, enums, versions, counts and timestamps, and an `opLog(event, data)` helper with an allow-listed field set writing `DiagnosticsOpLog`
    - _Requirements: 32.1, 32.8, 30.6, 3.7_
  - [ ]* 1.6 Write property test for audit metadata restriction
    - **Property 92: Audit metadata is restricted**
    - **Validates: Requirements 32.8**
  - [x] 1.7 Create Zod v4 schemas in `lib/validators/diagnostics.ts`
    - `teamConfigurationSchema` with `noStatusInTwoSets` super-refine naming each conflicting ID and its sets, IANA timezone refine, ranged threshold and sample-size fields, `withDefaults`
    - Route schemas: connection create, connection-scope link, configuration save (`baseVersion`), refresh (`iterationId`, `asOf?`, `repull?`), annotation text, OAuth callback query (strings ≤ 2,048), uuid params
    - _Requirements: 6.1, 6.3, 6.5, 6.6, 6.8, 23.8, 29.10_
  - [ ]* 1.8 Write property test for conflicting status sets
    - **Property 10: Conflicting status sets are rejected precisely**
    - **Validates: Requirements 6.5**

- [x] 2. Prisma models and dev migration
  - [x] 2.1 Add the additive Prisma models
    - Add every model from the design's Data Models section to `prisma/schema.prisma` (`DiagnosticsConnection`, `ConnectionScope`, `TeamConfigurationVersion`, `ExtractionJob`, `ExtractionJobRequestCount`, `PageLedgerEntry`, `RawPayload`, `EvidenceSnapshot` and its child models, `ConfigurationSnapshot`, `SnapshotAnnotation`, `RateBudget`, `RateGate`, `AppQuota`, `OAuthState`, `DiagnosticsOpLog`) with non-empty `tenantKey` plus index, `isDeleted` on soft-deletable models, `@db.Timestamptz(3)` times; no change to existing models
    - Generate the migration with `npm run db:migrate` against the dev database only (`.env.local`); never raw `npx prisma`
    - _Requirements: 32.2, 32.3, 32.5_
  - [x] 2.2 Append raw SQL to the migration
    - In `prisma/migrations/<ts>_diagnostics_evidence_engine/migration.sql`: partial unique index on `ExtractionJob(idempotencyHash)` for open states, unique (`idempotencyHash`, `revision`), immutability triggers on `EvidenceSnapshot` and every child table rejecting UPDATE/DELETE when frozen (`P0001 SNAPSHOT_FROZEN`) unless `sprintpulse.diag_purge` is `on` for the transaction
    - Apply with `npm run db:migrate` (dev DB only)
    - _Requirements: 27.5, 27.7, 27.9, 11.1_
  - [ ]* 2.3 Write the migration safety scan test
    - Fail on `DROP`, `RENAME` or `ALTER COLUMN … TYPE` in diagnostics migration SQL
    - _Requirements: 32.5_
  - [ ]* 2.4 Write smoke tests for triggers and indexes
    - `tests/smoke/diagnostics/schema.smoke.test.ts` (dev DB via `.env.local`): triggers reject UPDATE/DELETE on published snapshots and children, allow it under the bypass flag; partial unique index allows one open job per hash
    - _Requirements: 27.5, 27.7_

- [x] 3. Pure core: types, working days and interval merge
  - [x] 3.1 Create `lib/diagnostics/core/types.ts`
    - `Stage`, `Tri<T>`, `UnknownReason`, `FlowEventType`, `Instant`, `WorkItem`, `FlowEvent`, `PersonContext`, `EvidenceInput`, `EvidenceOutput`, `TeamConfiguration`, `HistoryState`, `ReasonCode`, `RuleSet`, `ResolvedThreshold` (connector-neutral, no Jira terms)
    - _Requirements: 13.10_
  - [x]* 3.2 Write the core purity static scan test
    - Scan `lib/diagnostics/core` for `jira`, `sprint`, `issue`, `customfield`, `/rest/`, `Date.now`, `new Date()`, `Math.random`, `fetch` and `prisma` imports
    - _Requirements: 13.10_
  - [x] 3.3 Implement `core/workingDays.ts`
    - Calendar-day and Working_Day fractions between instants in the business timezone using `@date-fns/tz`, DST-correct local midnights, configured weekdays and holidays; invalid timezone yields `unknown`
    - Create shared arbitraries in `tests/properties/diagnostics/arbitraries.ts` (timezones including DST zones from the design)
    - _Requirements: 16.2, 16.3, 16.6, 16.7, 16.8, 16.9, 16.10, 16.11, 16.12_
  - [x]* 3.4 Write property test for working-day bounds
    - **Property 46: Working-day bounds**
    - **Validates: Requirements 16.3, 16.7, 16.8, 16.10**
  - [x]* 3.5 Write property test for day-count additivity
    - **Property 47: Day-count additivity** (numRuns 200)
    - **Validates: Requirements 16.2, 16.9**
  - [x]* 3.6 Write property test for full local days
    - **Property 48: Full local days count as one** (numRuns 200)
    - **Validates: Requirements 16.11, 16.12**
  - [x] 3.7 Implement `core/intervalMerge.ts`
    - Merge with tolerance, clip to the evidence window, deterministic output order
    - _Requirements: 18.1, 18.2, 18.4, 18.5, 18.6, 18.7, 18.9, 18.10_
  - [x]* 3.8 Write property test for disjoint merged incidents
    - **Property 50: Merged incidents are disjoint**
    - **Validates: Requirements 18.2, 18.4**
  - [x]* 3.9 Write property test for tight coverage
    - **Property 51: Merged incidents cover inputs tightly**
    - **Validates: Requirements 18.1, 18.5, 18.10**
  - [x]* 3.10 Write property test for merge idempotence
    - **Property 52: Merge is idempotent**
    - **Validates: Requirements 18.6**
  - [x]* 3.11 Write property test for merge order independence
    - **Property 53: Merge is order-independent**
    - **Validates: Requirements 18.7**
  - [x]* 3.12 Write property test for clipping
    - **Property 54: Clipping to the evidence window**
    - **Validates: Requirements 18.9**

- [x] 4. Pseudonyms, Jira payload mapping and normalizer
  - [x] 4.1 Implement `lib/services/pseudonymService.ts`
    - Two-level HMAC-SHA256 with `DIAGNOSTICS_PSEUDONYM_KEY`, `p_` prefix, stable per tenant; factory + singleton, exported from `lib/services/index.ts`
    - _Requirements: 26.1, 26.2, 32.4_
  - [x]* 4.2 Write property test for pseudonymous references
    - **Property 82: Pseudonymous references**
    - **Validates: Requirements 26.1, 26.2**
  - [x] 4.3 Implement `lib/diagnostics/connectors/jira/mapJiraPayload.ts`
    - Raw Jira issue/changelog JSON → neutral `SourceItem` / `SourceHistory`; relevant changelog items only (status, sprint field, flagged field, assignee); computes pseudonym refs and drops `accountId`, `emailAddress`, `avatarUrls`; missing user context → no person
    - _Requirements: 13.1, 13.2, 13.5, 26.2, 26.3_
  - [x] 4.4 Implement `lib/diagnostics/core/normalizer.ts`
    - Work_Items and Flow_Events from `SourceRecord`s: dedupe by source ID, hashed Flow_Event IDs, UTC + source offset timestamps, iteration list deltas (sorted added/removed), blocking changes, Stage mapping by status ID with `unmapped` findings, malformed-record isolation, stable ordering
    - _Requirements: 13.1, 13.2, 13.3, 13.4, 13.5, 13.6, 13.7, 13.8, 13.9, 13.11, 13.12, 13.13, 8.9_
  - [x]* 4.5 Write property test for deduplication
    - **Property 19: Deduplication by source ID**
    - **Validates: Requirements 8.9, 13.1**
  - [x]* 4.6 Write property test for relevant changelog items
    - **Property 31: Relevant changelog items only**
    - **Validates: Requirements 13.2, 13.5**
  - [x]* 4.7 Write property test for timestamp round trip
    - **Property 32: Timestamp round trip**
    - **Validates: Requirements 13.6**
  - [x]* 4.8 Write property test for unmapped status findings
    - **Property 33: Unmapped statuses produce one finding each**
    - **Validates: Requirements 13.8**
  - [x]* 4.9 Write property test for malformed record isolation
    - **Property 34: Malformed source records are isolated**
    - **Validates: Requirements 13.9**
  - [x]* 4.10 Write property test for normalization determinism
    - **Property 35: Normalization determinism**
    - **Validates: Requirements 13.3, 13.7, 13.11**
  - [x]* 4.11 Write property test for Flow_Event ordering
    - **Property 36: Flow_Event order is non-decreasing**
    - **Validates: Requirements 13.12**
  - [x]* 4.12 Write property test for iteration list deltas
    - **Property 37: Iteration list delta round trip**
    - **Validates: Requirements 13.4, 13.13**

- [x] 5. Membership and as-of reconstruction
  - [x] 5.1 Implement `core/membership.ts`
    - Membership intervals from `iteration_change` events, Iteration_Member classification, added/removed mid-iteration, `unknown` on insufficient history
    - _Requirements: 8.2, 8.3, 8.4, 8.5, 8.6, 8.7, 8.11, 8.12_
  - [x]* 5.2 Write model-based property test for membership
    - **Property 17: Model-based Iteration membership** (numRuns 200)
    - **Validates: Requirements 8.2, 8.3, 8.4, 8.5, 8.6, 8.11, 8.12**
  - [x]* 5.3 Write property test for unknown membership
    - **Property 18: Insufficient history yields unknown membership**
    - **Validates: Requirements 8.7**
  - [x] 5.4 Implement `core/asOfReconstructor.ts`
    - As_Of_Time selection (closed, fixed offset, active, missing completion time, out-of-range errors) and replay of status, Stage, membership and blocking as of that time; ignore later events; `unknown` propagation for partial history
    - _Requirements: 9.1, 9.2, 9.3, 9.4, 9.5, 9.6, 9.7, 9.8, 9.9, 9.11_
  - [x]* 5.5 Write property test for As_Of_Time selection
    - **Property 20: As_Of_Time selection**
    - **Validates: Requirements 9.1, 9.2, 9.3, 9.9, 9.11**
  - [x]* 5.6 Write property test for future events
    - **Property 21: Future events do not change evidence**
    - **Validates: Requirements 9.4, 9.5, 9.6, 20.8**
  - [x]* 5.7 Write property test for replay to latest event
    - **Property 22: Replay to the latest event reproduces current values**
    - **Validates: Requirements 9.7**
  - [x]* 5.8 Write property test for unknown propagation
    - **Property 23: Unknown propagation for partial history**
    - **Validates: Requirements 9.8, 16.4, 18.11, 19.4, 20.9, 21.2**

- [x] 6. Calculators and Measures
  - [x] 6.1 Implement carry-over in `core/calculator/carryOver.ts`
    - Earlier Iterations of the same Scope only, tri-state result, earlier-membership count
    - _Requirements: 17.1, 17.2, 17.3, 17.4, 17.5, 17.6, 17.7, 17.8_
  - [x]* 6.2 Write property test for carry-over
    - **Property 49: Carry-over tri-state and monotonicity**
    - **Validates: Requirements 17.1, 17.2, 17.3, 17.4, 17.5, 17.6, 17.7, 17.8**
  - [x] 6.3 Implement blocking incidents in `core/calculator/blocking.ts`
    - Blocked-status and Flagged intervals merged via `intervalMerge`, partial BLOCKING_HISTORY handling, clipping, `unknown` when history is not full
    - _Requirements: 18.1, 18.3, 18.8, 18.9, 18.11_
  - [x] 6.4 Implement status age and stale flow in `core/calculator/staleFlow.ts`
    - Status age from last `status_change` or creation, `updated`-only days since last update (unknown after As_Of_Time), days since last flow event, active-Stage gating
    - _Requirements: 16.1, 16.4, 16.5, 19.1, 19.2, 19.3, 19.4, 19.5, 19.6, 19.7_
  - [x]* 6.5 Write property test for stale update unknown
    - **Property 55: Stale update unknown after As_Of_Time**
    - **Validates: Requirements 19.3, 19.6**
  - [x]* 6.6 Write property test for stale ordering
    - **Property 56: Stale ordering invariant**
    - **Validates: Requirements 19.7**
  - [x] 6.7 Implement rework in `core/calculator/rework.ts`
    - Rework window, Stage ranks, blocked-detour collapse, backward overrides, cancelled-set handling, `unknown` for `unmapped` endpoints; per-item backward transition counts
    - _Requirements: 20.1, 20.2, 20.3, 20.4, 20.5, 20.6, 20.7, 20.8, 20.9, 20.10_
  - [x]* 6.8 Write property test for rework reference model
    - **Property 57: Rework classification matches the reference** (numRuns 200)
    - **Validates: Requirements 20.1, 20.3, 20.4, 20.5, 20.6, 20.10**
  - [x]* 6.9 Write property test for rework metamorphic invariance
    - **Property 58: Rework metamorphic invariance**
    - **Validates: Requirements 20.2, 20.3, 20.7**
  - [x] 6.10 Implement never started in `core/calculator/neverStarted.ts`
    - _Requirements: 21.1, 21.2, 21.3, 21.4, 21.5, 21.6_
  - [x]* 6.11 Write property test for never started
    - **Property 59: Never-started reference model**
    - **Validates: Requirements 21.1, 21.3, 21.4, 21.5**
  - [x] 6.12 Implement `core/measures.ts`
    - Measure type, numerator, denominator, sample size, excluded-unknown count, Confidence; all proportion, incidence, count and distribution Measures from R22 including rework incidence and Backward transitions count (D10)
    - _Requirements: 22.1, 22.2, 22.3, 22.4, 22.5, 22.6, 22.7, 22.8, 22.9_
  - [x]* 6.13 Write property test for Measure invariants
    - **Property 60: Measure invariants**
    - **Validates: Requirements 22.1, 22.2, 22.6, 22.9**
  - [x]* 6.14 Write property test for Measure Confidence
    - **Property 61: Measure Confidence function**
    - **Validates: Requirements 22.3, 22.4**
  - [x]* 6.15 Write property test for rework Measure agreement
    - **Property 93: Rework Measures agree with per-item results**
    - **Validates: Requirements 22.7, 22.8**

- [x] 7. Fixed thresholds, completeness and quality state
  - [x] 7.1 Implement `core/thresholdResolver.ts` for the `fixed` source
    - Resolved Threshold records stored with value, unit and source; `team_percentile` and `iteration_relative` return a typed "not yet supported" fallback to `fixed` until Milestone 4
    - _Requirements: 23.1, 23.9, 23.10_
  - [x] 7.2 Implement `core/completeness.ts` and `core/qualityState.ts`
    - Reason-code classification (404, moved, 403, retrieval failure), referenced-item rule, Completeness_Record reconciliation and ratio, Snapshot Quality_State precedence (`invalid` > `partial` > `degraded` > `complete`), Quality_Issues with code, severity, affected count, remediation; item and Measure Quality_State; `SUPPLEMENTARY_CAP_REACHED`, `BOARD_CONFIG_UNAVAILABLE`
    - _Requirements: 14.1, 14.2, 14.3, 14.4, 14.5, 14.6, 15.1, 15.2, 15.3, 15.4, 15.5, 15.6, 15.7, 15.8, 15.9, 15.10, 15.11, 15.12, 15.13, 8.10, 2.15_
  - [x]* 7.3 Write property test for reason codes
    - **Property 38: Reason-code classification**
    - **Validates: Requirements 14.1, 14.2, 14.3, 14.4**
  - [x]* 7.4 Write property test for referenced items
    - **Property 39: Only referenced items are counted**
    - **Validates: Requirements 14.6**
  - [x]* 7.5 Write property test for completeness reconciliation
    - **Property 40: Completeness reconciles**
    - **Validates: Requirements 14.5, 15.1, 15.3**
  - [x]* 7.6 Write property test for ratio bounds
    - **Property 41: Completeness ratio is bounded**
    - **Validates: Requirements 15.4**
  - [x]* 7.7 Write property test for ratio monotonicity
    - **Property 42: Completeness ratio is monotone**
    - **Validates: Requirements 15.5**
  - [x]* 7.8 Write property test for Quality_State precedence
    - **Property 43: Snapshot Quality_State is a total precedence function**
    - **Validates: Requirements 15.6, 15.7, 15.8, 15.9, 15.12**
  - [x]* 7.9 Write property test for Quality_Issue completeness
    - **Property 44: Quality_Issue completeness**
    - **Validates: Requirements 15.10**
  - [x]* 7.10 Write property test for item and Measure Quality_State
    - **Property 45: Item and Measure Quality_State**
    - **Validates: Requirements 15.11**

- [x] 8. Templates, prohibited terms, Observation engine and `evaluateEvidence`
  - [x] 8.1 Implement `core/prohibitedTerms.ts`, `core/templates.ts` and `core/ruleSet.ts`
    - Versioned prohibited-term list with case-insensitive whole-word matching; typed-value-only template rendering with fixed numeric formatting; rule set loader rejecting templates or labels with prohibited terms (`RULESET_REJECTED` naming rule and term); Rule_Version per rule
    - _Requirements: 25.1, 25.2, 25.3, 25.6, 25.7, 25.8, 25.9, 25.10_
  - [x]* 8.2 Write property test for template rendering
    - **Property 78: Template rendering uses only typed values**
    - **Validates: Requirements 25.1, 25.2, 25.3**
  - [x]* 8.3 Write property test for prohibited-term matching
    - **Property 79: Prohibited-term matching**
    - **Validates: Requirements 25.7**
  - [x]* 8.4 Write property test for rule set rejection
    - **Property 80: Rule sets with prohibited terms are rejected**
    - **Validates: Requirements 25.8**
  - [x]* 8.5 Write property test for clean Observation text
    - **Property 81: Rendered Observation text is clean**
    - **Validates: Requirements 25.9, 25.10**
  - [x] 8.6 Implement `core/observationEngine.ts` and `core/ordering.ts`
    - Every R24.1 rule (SCOPE_OVERLOAD only when enabled), applicability, one Observation per match merged by item and interval, never-started Observation, DATA_QUALITY from Quality_Issues, capability gating, unknown-input suppression, low-completeness suppression of pattern rules, attributes and Confidence, ordering with normalized excess, primary category
    - _Requirements: 24.1, 24.2, 24.3, 24.4, 24.5, 24.6, 24.7, 24.8, 24.9, 24.10, 24.11, 24.12, 24.13, 24.14, 24.15_
  - [x]* 8.7 Write property test for rule applicability
    - **Property 68: Rule applicability**
    - **Validates: Requirements 24.3**
  - [x]* 8.8 Write property test for one Observation per match
    - **Property 69: One Observation per match, merged by item and interval**
    - **Validates: Requirements 24.4, 24.5**
  - [x]* 8.9 Write property test for DATA_QUALITY mirroring
    - **Property 70: DATA_QUALITY mirrors Quality_Issues**
    - **Validates: Requirements 24.7**
  - [x]* 8.10 Write property test for capability gating
    - **Property 71: Capability gating**
    - **Validates: Requirements 24.8, 24.9**
  - [x]* 8.11 Write property test for unknown inputs
    - **Property 72: Unknown inputs produce no Observation**
    - **Validates: Requirements 24.10**
  - [x]* 8.12 Write property test for low completeness suppression
    - **Property 73: Low completeness suppresses pattern rules**
    - **Validates: Requirements 24.11**
  - [x]* 8.13 Write property test for Observation attributes
    - **Property 74: Observation attributes and Confidence**
    - **Validates: Requirements 24.12, 24.13**
  - [x]* 8.14 Write property test for Observation ordering
    - **Property 75: Observation ordering**
    - **Validates: Requirements 24.14, 24.15**
  - [x] 8.15 Implement `evaluateEvidence` in `core/index.ts`
    - Single pure entry point: strip `PersonContext`, reconstruct, calculate, resolve thresholds, evaluate rules, assess quality; returns Measures, Observations, per-item results, Completeness_Record and Quality_State
    - _Requirements: 24.16, 24.17, 26.6, 26.8, 27.10_
  - [x]* 8.16 Write property test for reproducibility
    - **Property 76: Evaluation is reproducible from frozen inputs**
    - **Validates: Requirements 23.10, 24.16, 27.10**
  - [x]* 8.17 Write property test for permutation invariance
    - **Property 77: Evaluation is permutation-invariant**
    - **Validates: Requirements 24.17**
  - [x]* 8.18 Write property test for people independence
    - **Property 83: People do not affect evidence**
    - **Validates: Requirements 26.6, 26.8**

- [x] 9. Pure extraction helpers
  - [x] 9.1 Implement `core/backoff.ts` and Retry-After parsing
    - Full-jitter `backoffDelay(attempt, baseMs, maxMs, rand)`; `parseRetryAfter` for seconds and HTTP dates relative to a received-at instant
    - _Requirements: 12.1, 12.2, 12.3_
  - [ ]* 9.2 Write property test for Retry-After parsing
    - **Property 28: Retry-After parsing**
    - **Validates: Requirements 12.1, 12.2**
  - [ ]* 9.3 Write property test for backoff bounds
    - **Property 29: Backoff bounds**
    - **Validates: Requirements 12.3**
  - [x] 9.4 Implement `core/pagination.ts`, changelog batching and history classification
    - Cursor/offset page union with cursor-loop detection; deterministic batches of 250–500 sorted IDs; Full_History / partial classification from ledger states including the "failed pages after complete pages" rule
    - _Requirements: 7.1, 7.3, 10.1, 10.2, 10.3, 10.7, 10.8, 10.9, 10.11_
  - [ ]* 9.5 Write property test for pagination union
    - **Property 15: Pagination returns the union exactly once**
    - **Validates: Requirements 7.1, 7.3, 10.1, 10.3, 10.8**
  - [ ]* 9.6 Write property test for cursor loops
    - **Property 16: Cursor loops terminate as failures**
    - **Validates: Requirements 10.9**
  - [ ]* 9.7 Write property test for bulk changelog batching
    - **Property 24: Bulk changelog batching**
    - **Validates: Requirements 10.2**
  - [ ]* 9.8 Write property test for history classification
    - **Property 25: History classification from the ledger**
    - **Validates: Requirements 10.7, 10.11**

- [x] 10. Golden fixture harness and core-calculation fixtures (required)
  - [x] 10.1 Build the golden fixture harness
    - `tests/unit/diagnostics/golden.test.ts` iterating `tests/fixtures/diagnostics/<scenario>/` (`source/*.json`, `config.json`, `input.json`, `expected.json`) through `mapJiraPayload` → normalizer → asOfReconstructor → calculator → thresholdResolver → observationEngine → qualityState with field-by-field readable diffs
    - Rule_Version pin check failing with `Fixture <name>: rule <ruleId> changed (<old> → <new>); re-record expected outputs`
    - `tests/fixtures/diagnostics/record.ts` re-records `expected.json` only when run with `RECORD_GOLDEN=1`
    - Fixture hygiene test failing on any `atlassian.net` host other than `example.atlassian.net` or any email-shaped value
    - _Requirements: 31.2, 31.5, 31.6_
  - [x] 10.2 Add the core-calculation golden fixtures (synthetic data only)
    - `blocked-detour` (rework count 0), `unmapped-status` (Stage `unmapped`, Quality_Issue naming the status, rework `unknown`), `created-in-active` (never started `false`, status age from creation), `working-days-dst-holiday` (business timezone, holiday excluded), `empty-iteration` (`items_total` 0, `degraded`, only DATA_QUALITY), `partial-history` (status age, never started and carry-over `unknown`)
    - _Requirements: 31.1, 31.2, 31.3, 31.5_

- [x] 11. Checkpoint: pure core
  - Run `npx tsc --noEmit` and `npm test`; ensure all tests pass, ask the user if questions arise.

- [x] 12. Connector port and Jira adapter (API-token mode)
  - [x] 12.1 Create `lib/diagnostics/connectors/port.ts` and `capabilities.ts`
    - `ConnectorPort`, `Capability`, `CapabilityReport` (one entry per capability, fixed order, request-cost note), `HealthResult`, `Page<T>`, `SourceBoardConfig`, `WorkItemQuery`, `HistoryRequest`, `ConnectorContext`
    - _Requirements: 5.3, 5.4_
  - [x] 12.2 Implement `jira/endpoints.ts` and `jira/httpClient.ts`
    - Allow-list of HTTP method + path patterns with logical endpoint names; throws before sending anything else; rejects any URL or body containing `expand` with `changelog`; Basic auth for API-token mode; allow-listed rate header capture (never auth headers); 10 s timeout for `myself`; per-request hook for the limiter and request counter
    - _Requirements: 4.8, 10.5, 12.9, 12.13_
  - [ ]* 12.3 Write property test for the read-only allow-list
    - **Property 7: Read-only HTTP allow-list**
    - **Validates: Requirements 4.8, 10.5**
  - [x] 12.4 Implement `jira/jiraAdapter.ts` discovery operations
    - `health_check` (`/rest/api/3/myself`) with status derivation, `list_scopes`, `list_iterations` (`startAt`/`isLast`, `completeDate` → `completionTime`), `get_iteration`, `resolve_fields` (Sprint and Flagged by schema discriminators, exactly one match or unresolved), `get_scope_config` with the board-config 401/403 fallback, capability derivation table, `get_source_link`
    - _Requirements: 5.1, 5.2, 5.3, 7.1, 7.3, 7.4, 7.5, 7.6, 7.7, 2.15, 28.1, 29.13_
  - [ ]* 12.5 Write property test for health status derivation
    - **Property 8: Health status derivation**
    - **Validates: Requirements 5.1, 5.2**
  - [ ]* 12.6 Write property test for iteration listing
    - **Property 13: Iteration listing shape and order**
    - **Validates: Requirements 7.4**
  - [ ]* 12.7 Write property test for field resolution
    - **Property 14: Field resolution requires a unique match**
    - **Validates: Requirements 7.5**
  - [x] 12.8 Implement `jiraAdapter` extraction operations
    - `fetch_work_items` via `POST /rest/api/3/search/jql` with `nextPageToken` for members (`"<sprintField>" = <id>`, limited `fields`), supplementary (`filter = <boardFilterId> AND updated >= "<start − 1 day>"` with `project in (...)` fallback) and by-IDs recheck with single-issue 404/403 probe; `fetch_flow_events` via `POST /rest/api/3/changelog/bulkfetch` (`fieldIds` status, sprint, flagged, assignee) with per-issue `GET /rest/api/3/issue/{key}/changelog` fallback on 404/403 or failed batch; never `expand=changelog`
    - _Requirements: 8.1, 8.8, 10.1, 10.2, 10.3, 10.4, 10.5, 14.7_
  - [ ]* 12.9 Write Jira adapter contract tests
    - `tests/integration/diagnostics/jiraAdapter.contract.test.ts` with a fake `fetch` serving synthetic payloads: JQL clauses, `fields`, bulk body, `nextPageToken`, no `expand=changelog`, fallback on 404/403, board-config fallback, header capture without auth headers
    - _Requirements: 8.1, 8.8, 10.1, 10.3, 10.4, 10.5, 12.9, 2.15_

- [x] 13. Token vault, API-token connections, discovery and configuration
  - [x] 13.1 Implement `lib/services/tokenVault.ts`
    - AES-256-GCM, 96-bit random IV, `kid` as AAD, envelope `{ v, kid, iv, ct, tag }`; keyring from `DIAGNOSTICS_VAULT_KEYS` / `DIAGNOSTICS_VAULT_ACTIVE_KID`; `VaultConfigError` and `VaultDecryptError` with no key material or plaintext in messages; factory + singleton
    - _Requirements: 3.1, 3.2, 3.3, 3.4, 3.5, 3.7, 3.8, 3.9, 32.4_
  - [ ]* 13.2 Write property test for vault round trip
    - **Property 4: Vault round trip across keyrings**
    - **Validates: Requirements 3.3, 3.8**
  - [ ]* 13.3 Write property test for non-deterministic encryption
    - **Property 5: Vault encryption is non-deterministic**
    - **Validates: Requirements 3.4**
  - [ ]* 13.4 Write property test for tamper detection
    - **Property 6: Vault tamper detection**
    - **Validates: Requirements 3.5, 3.9**
  - [x] 13.5 Implement `lib/services/connectionService.ts` (API-token subset)
    - `createApiTokenConnection` (env read at request time, mode check, malformed-env errors naming the variable, source rejection → no Connection), `list`, `get`, `healthCheck` (stores capability report, `reauthorization_required` on rejection, no further requests), `revoke` (delete credentials, cancel non-terminal jobs, keep snapshots), `getContext` (decrypt failure → `reauthorization_required` + `DIAG_CONNECTION_CREDENTIALS_UNREADABLE`); tenant-filtered queries; audit in the same transaction with rollback on audit failure; DTOs never include credentials
    - _Requirements: 4.1, 4.4, 4.5, 4.6, 4.7, 5.1, 5.3, 5.5, 5.6, 5.7, 2.9, 3.6, 27.6, 32.1, 32.2, 32.3, 32.6, 32.7_
  - [x] 13.6 Implement `configurationService` and `discoveryService`
    - Versioned Team_Configuration save with `baseVersion` conflict (409 `CONFIG_CONFLICT`), defaults on create, link/unlink scope with team ownership checks, soft delete; scopes sorted by name, iterations (no partial list on page failure), default mapping proposal from status categories (not persisted), `CONNECTION_NOT_READY` and source-unreachable errors
    - _Requirements: 6.1, 6.2, 6.3, 6.4, 6.7, 6.9, 6.10, 6.11, 6.12, 6.13, 7.1, 7.2, 7.3, 7.8, 7.9, 7.10, 7.11, 32.1, 32.3, 32.6_
  - [ ]* 13.7 Write property test for status mapping keyed by ID
    - **Property 9: Status mapping is keyed by ID**
    - **Validates: Requirements 6.2**
  - [ ]* 13.8 Write property test for default mapping proposal
    - **Property 11: Default mapping proposal follows categories**
    - **Validates: Requirements 6.7**
  - [ ]* 13.9 Write property test for configuration round trip
    - **Property 12: Team_Configuration serialization round trip**
    - **Validates: Requirements 6.9**
  - [x] 13.10 Add connection, scope, discovery and configuration API routes
    - Routes under `app/api/diagnostics/` from the design's API Routes table (connections, connection health, scopes, connection-scopes, iterations, mapping-proposal, configuration), each `withDiagnosticsFlag(withAuth(...))`, Zod before service call, `NotFoundError` → `notFoundError()`, JSON-only content type on mutations
    - _Requirements: 1.2, 29.2, 29.10, 32.6_
  - [ ]* 13.11 Write route tests for connections, discovery and configuration
    - `tests/unit/api/diagnostics/`: flag-off 404 with no DB call, 401 without session, Zod errors naming fields with no service call, tenant mismatch 404 identical to missing with no writes, audit failure rolls back
    - _Requirements: 1.2, 29.2, 29.10, 32.6, 32.7_

- [x] 14. Rate limiter and request counters
  - [x] 14.1 Implement `lib/services/rateLimiter.ts`
    - `acquire` with atomic hourly and per-second `RateBudget` upserts in one transaction, `RateGate` resume check, `AppQuota` reserve check; `recordResponse` handling 429/503/5xx/401/403 per the design table, `GREATEST` gate updates, allow-listed header persistence; raw SQL via `$queryRaw` tagged templates only
    - _Requirements: 12.1, 12.2, 12.4, 12.5, 12.7, 12.8, 12.9, 12.10, 12.11, 12.12_
  - [ ]* 14.2 Write property test for budgets
    - **Property 30: Budget model never exceeded** (in-memory model of the upsert semantics)
    - **Validates: Requirements 12.4, 12.5**
  - [x] 14.3 Implement per-job request counters
    - `ExtractionJobRequestCount` increment per request actually sent (retries included, refusals excluded), logical endpoint names only; copy `{ total, byEndpoint }` into `ExtractionJob.requestCounts` in the terminal-state transaction; live counts in `JobProgressDTO`
    - _Requirements: 12.13_
  - [ ]* 14.4 Write property test for request counters
    - **Property 94: Per-job request counters**
    - **Validates: Requirements 12.13**
  - [ ]* 14.5 Write smoke test for concurrent budget acquisition
    - Concurrent `acquire` calls against the dev DB never exceed the limit
    - _Requirements: 12.11_

- [x] 15. Extraction job runner, staging and atomic publish
  - [x] 15.1 Implement `snapshotService.requestRefresh`
    - Single-Iteration validation, As_Of_Time resolution (`AS_OF_OUT_OF_RANGE`, `ITERATION_REQUIRED`), idempotency hash, `INSERT … ON CONFLICT DO NOTHING` then `SELECT`, return existing published snapshot unless `repull`; audit refresh / re-pull; no source request
    - _Requirements: 11.1, 9.1, 9.2, 9.3, 9.11, 27.7, 27.8, 27.9, 32.1_
  - [x] 15.2 Implement `extractionJobRunner` lease and step control
    - Conditional lease claim SQL with tenant filter, step budget loop, `stepAttempts` / `JOB_ATTEMPTS_EXHAUSTED`, `JOB_TIMEOUT` excluding rate waits, cancellation, terminal-state claim refusal, API-token jobs excluded while mode is off, `get` and `cancel`
    - _Requirements: 11.2, 11.4, 11.5, 11.7, 11.11, 11.12, 4.4, 32.1_
  - [x] 15.3 Implement extraction phases with the Page_Ledger
    - DISCOVER (iteration, earlier iterations, Configuration_Snapshot, fields, capabilities), SEARCH, SUPPLEMENTARY (board-filter pass, Sprint changelog filter, cap → `SUPPLEMENTARY_CAP_REACHED`, R14.7 recheck), HISTORY (bulk batches + per-item fallback); deterministic `sequenceKey`/`pageIndex`; ledger row `pending` before request, payload and status in the same transaction; resume at first non-completed entry; cursor loop → `CURSOR_LOOP`; rate waits set `waiting_rate_limit` with `resumeAt`
    - _Requirements: 8.1, 8.8, 8.9, 8.10, 10.1, 10.2, 10.3, 10.4, 10.6, 10.9, 10.10, 10.12, 11.3, 11.5, 12.6, 14.7, 28.1_
  - [ ]* 15.4 Write property test for idempotent resumable replay
    - **Property 26: Idempotent resumable replay** (in-memory simulation, numRuns 200)
    - **Validates: Requirements 11.5, 11.10**
  - [x] 15.5 Implement NORMALIZE and CALCULATE staging (`snapshotService.buildAndStage`) and `qualityAssessor`
    - Read only stored payloads; call `evaluateEvidence`; write `EvidenceSnapshot` (`status='staged'`) and child rows with `createMany`; record As_Of_Time, config version, rule versions, connector version, thresholds; every read filters `status='published'`
    - _Requirements: 27.3, 27.4, 15.1, 23.9, 26.6, 32.4_
  - [x] 15.6 Implement atomic publish (`snapshotService.publish`)
    - Preconditions (no pending ledger, completeness reconciles with staged count, references resolve) → `PUBLISH_PRECONDITION_*`; publish transaction flips status/frozen/revision, audit `EVIDENCE_SNAPSHOT_PUBLISHED`, job `completed` with request counts; zero-row update returns existing id; app-level `SNAPSHOT_FROZEN` guard on writes
    - _Requirements: 27.1, 27.2, 27.5, 27.9, 27.11, 27.12, 12.13_
  - [ ]* 15.7 Write property test for publication preconditions
    - **Property 84: Publication preconditions**
    - **Validates: Requirements 27.1, 27.11**
  - [ ]* 15.8 Write property test for revision numbering
    - **Property 85: Revision numbering**
    - **Validates: Requirements 27.9**
  - [x] 15.9 Add refresh, job and snapshot read API routes
    - `POST /connection-scopes/[id]/refresh`, `GET /jobs/[jobId]`, `POST /jobs/[jobId]/step` (`maxDuration = 60`), `POST /jobs/[jobId]/cancel`, `GET /snapshots/[snapshotId]` (no people); `withDiagnosticsFlag(withAuth(...))` + Zod
    - _Requirements: 11.6, 11.7, 29.2, 29.10, 26.7_
  - [ ]* 15.10 Write smoke tests for leases, refresh concurrency and publish
    - Dev DB: concurrent lease claims yield one winner; concurrent refresh requests create one job; publish is atomic and staged rows stay invisible; published rows reject writes
    - _Requirements: 11.1, 11.4, 27.2, 27.5, 27.7_

- [x] 16. Minimal Evidence_View
  - [x] 16.1 Add the diagnostics admin shell
    - `app/admin/diagnostics/layout.tsx` (`notFound()` when flag off, `dynamic = 'force-dynamic'`), nav entry in the admin dashboard and help only when `DIAGNOSTICS_ENABLED`, `components/diagnostics/diagnostics.css` with existing tokens, shared `UnknownValue` rendering ("Unknown — reason") and text labels for Confidence and Quality_State
    - _Requirements: 1.3, 1.6, 29.1, 29.6, 29.8, 29.9_
  - [ ]* 16.2 Write property test for unknown rendering
    - **Property 90: Unknown values render as text**
    - **Validates: Requirements 29.8**
  - [x] 16.3 Build connections and connection detail pages
    - List with status text and accessible `prototype` label, create API-token connection, revoke, health check with remediation, capability table with text support levels, scope picker linking to a Team (reuse `TeamSelector`)
    - _Requirements: 4.3, 5.7, 5.8, 7.2, 29.1_
  - [x] 16.4 Build a minimal mapping step and the scope page
    - Mapping page that shows the default proposal and saves it as version 1 (full editor in Milestone 3); scope page with Iteration list (multiple active shown separately), optional As_Of override, refresh and re-pull
    - _Requirements: 6.3, 6.7, 7.8, 9.11, 27.9, 29.1_
  - [x] 16.5 Build the job progress page
    - Step loop (next call after 250 ms or at `resumeAt`, stop on terminal), `GET` poll every 3 s, wait countdown, phase / pages / items, request counts table with total, failure state with last phase, pages and reason, polite live region for phase changes and final state, note on closed-tab behaviour
    - _Requirements: 11.6, 12.6, 12.13, 29.3, 29.9, 29.12_
  - [x] 16.6 Build the snapshot detail page
    - Order: Quality_State → Completeness_Record (reason-code counts, DELETED_OR_MOVED note) → Quality_Issues → Continuity_Flags → quality banner → "Patterns that met a configured threshold" → Observations; summary lines with Threshold value, unit, source, Confidence, Quality_State; `<button aria-expanded>` rows with ascending timeline, source links or "no source link available", Rule_Version, As_Of_Time in UTC and business timezone, planned end / completion / closed early or late
    - _Requirements: 9.10, 14.8, 25.4, 25.5, 29.4, 29.5, 29.6, 29.7, 29.11, 29.13_
  - [ ]* 16.7 Write component tests for the minimal Evidence_View
    - `tests/components/diagnostics/`: nav hidden with flag off, `prototype` label in accessible name, section order, banner content, Unknown rendering, keyboard expand/collapse, live region announcements, request count table
    - _Requirements: 1.3, 4.3, 29.3, 29.4, 29.5, 29.8, 29.9_

- [x] 17. Prototype validation tooling
  - [x] 17.1 Add a local-only probe script `scripts/diagnostics-probe.ts`
    - Reads only the env variable names from `.env.local`, runs field resolution (reports how many fields match the Flagged and Sprint discriminators) and the supplementary JQL plus `project in (...)` fallback for a board ID argument, and prints counts and logical endpoint request totals only; prints no credentials, titles, names or account IDs; refuses to write any output file inside the repo
    - _Requirements: 7.5, 8.8, 12.13, 4.5_

- [x] 18. Checkpoint: Milestone 1 complete
  - Run `npx tsc --noEmit`, `npm test` and `npm run build`; run `npm test` with `NEXT_PUBLIC_DIAGNOSTICS_ENABLED` unset to confirm the existing suite passes with the flag off; run `npm run test:smoke` against the dev DB via `.env.local`. Ensure all tests pass, ask the user if questions arise.
  - Owner-assisted local test checklist (board 919, `npm run dev`, dev DB via `.env.local`). The owner supplies the API token and site/email values in `.env.local`; the agent never handles or prints them:
    - Run the supplementary removed-items JQL (`filter = <boardFilterId> AND updated >= …` and the `project in (…)` fallback) against board 919 and confirm it returns at least one item known to have been removed from a past sprint
    - Record per-endpoint request counts and the total from the job progress screen for at least two refreshes, against the 2,000/hour and 5/second defaults
    - Confirm a refresh of a 50–100 item sprint goes from `queued` to `completed` within 2 minutes, excluding rate-limit waits (R11.13)
    - Compare ten items from the snapshot by hand against their Jira history (status, Stage, membership, blocking incidents, carry-over, rework); reproduce any mismatch as a synthetic golden fixture before fixing it
    - Confirm the Flagged field discriminator resolves exactly one field on the site
  - Findings stay local (no board 919 data committed); the owner updates the design with them before Milestone 2.

### Milestone 2: OAuth 2.0 (3LO), scope guard and vault rotation

- [ ] 19. OAuth connection flow
  - [x] 19.1 Add `jira/scopes.ts` with `JIRA_OAUTH_SCOPES` and the scope guard
    - `isAllowedScope` (allow-list, no `write:`/`delete:`/`manage:`, no `admin` except `read:board-scope.admin:jira-software`), `assertReadOnlyScopes` at module load and before every authorization URL
    - _Requirements: 2.1, 2.2, 2.14_
  - [x]* 19.2 Write property test for the scope guard
    - **Property 2: Read-only scope guard**
    - **Validates: Requirements 2.1, 2.2, 2.14**
  - [x] 19.3 Derive capabilities from granted scopes
    - Missing scopes → `unsupported` with the scope name; Connect-app style credential report with request-cost note
    - _Requirements: 2.6, 5.3, 5.4_
  - [x]* 19.4 Write property test for capability reports
    - **Property 3: Capability report from granted scopes**
    - **Validates: Requirements 2.6, 5.3**
  - [x] 19.5 Implement `connectionService.startOAuth`, `handleCallback` and `selectSite`
    - 256-bit state hashed at rest, 10-minute expiry, `HttpOnly; Secure; SameSite=Lax` nonce cookie, single-use conditional update, rejection and failure audits without state values, single-site upsert, multi-site pending credential and site picker, encrypted tokens via the vault; env `JIRA_OAUTH_CLIENT_ID`, `JIRA_OAUTH_CLIENT_SECRET`, `JIRA_OAUTH_REDIRECT_URI` by name only
    - _Requirements: 2.1, 2.3, 2.4, 2.5, 2.10, 2.11, 2.12, 2.13, 3.1, 32.1_
  - [x] 19.6 Implement token refresh, re-encryption and OAuth revocation
    - Refresh at or within 60 s of expiry, re-encrypt with the active `kid`, `invalid_grant` → `reauthorization_required` and paused jobs; revocation deletes credentials and cancels jobs, snapshots stay readable
    - _Requirements: 2.7, 2.8, 2.9, 3.6, 27.6_
  - [x] 19.7 Add OAuth routes and UI
    - `GET /api/diagnostics/oauth/start`, `GET /api/diagnostics/oauth/callback`, `POST /api/diagnostics/oauth/select-site`; connect button, `?result=` messages with retry action, site picker page
    - _Requirements: 2.4, 2.11, 2.12, 2.13, 29.2_
  - [ ]* 19.8 Write unit tests for the OAuth flow
    - Token refresh boundaries (59/60/61 s), expired/reused/foreign/missing-nonce state rejection, denied and no-sites callbacks, unauthenticated start/callback, audit rollback, no token values in responses or logs
    - _Requirements: 2.3, 2.4, 2.7, 2.8, 2.11, 2.13, 3.7_

- [ ] 20. Checkpoint: Milestone 2 complete
  - Run `npx tsc --noEmit`, `npm test` and `npm run build`; confirm the existing suite passes with the flag off. Ensure all tests pass, ask the user if questions arise.
  - Owner-assisted OAuth test (local only, credentials in `.env.local`): call every adapter endpoint with an allow-list token to check classic + granular scope mixing on agile endpoints and the board-config fallback (R2.15).

### Milestone 3: Remaining Evidence_View screens

- [ ] 21. Mapping editor, capabilities, snapshot list, annotations and Preparation_View
  - [ ] 21.1 Build the full mapping editor
    - Status table keyed by ID with names as context, set selectors, Stage ranks, backward overrides, timezone, holidays, working weekdays, thresholds with sources and ranges, field-level errors, conflict error showing current version, source-unreachable banner with retry
    - _Requirements: 6.1, 6.2, 6.4, 6.5, 6.6, 6.8, 6.11, 6.13, 23.8_
    - Set selectors done (status-to-set editor); Stage ranks, backward overrides, timezone, holidays, weekdays and thresholds still open.
  - [ ] 21.2 Extend the capabilities view
    - Per-capability text support levels with reasons and the request-cost note on the connection detail page
    - _Requirements: 5.4, 5.8_
  - [ ] 21.3 Add the snapshot list with derived iteration gaps
    - `GET /connection-scopes/[id]/snapshots` and list UI with gap markers; failed jobs leave earlier snapshots listed
    - _Requirements: 28.7, 29.12_
  - [ ]* 21.4 Write property test for iteration gaps
    - **Property 87: Iteration gaps**
    - **Validates: Requirements 28.7**
  - [ ] 21.5 Implement annotations
    - `snapshotService.annotate` (append-only, audit without text), `POST /snapshots/[snapshotId]/annotations`, annotation list and form on snapshot detail
    - _Requirements: 28.8, 32.1, 32.8_
  - [ ] 21.6 Build the Preparation_View with assignee reveal
    - `snapshotService.itemDetail` and `GET /snapshots/[snapshotId]/items/[sourceId]?prepare=true` returning people only to the owner; `prepare/page.tsx` with a per-item "Show assignee" button whose revealed state is component state only
    - _Requirements: 26.4, 26.5, 26.7, 29.7_
  - [ ]* 21.7 Write component and route tests for Milestone 3 screens
    - Mapping errors and conflict, people absent from non-prepare DTOs, reveal lost on remount, annotation text absent from audit metadata
    - _Requirements: 6.5, 6.11, 26.5, 26.7, 32.8_

- [ ] 22. Checkpoint: Milestone 3 complete
  - Run `npx tsc --noEmit`, `npm test` and `npm run build`; confirm the existing suite passes with the flag off. Ensure all tests pass, ask the user if questions arise.

### Milestone 4: Threshold sources, continuity and drift

- [ ] 23. `team_percentile`, `iteration_relative` and continuity flags
  - [ ] 23.1 Implement nearest-rank percentile and sample selection
    - Samples are completed Stage visits from existing published snapshots only
    - _Requirements: 23.3, 23.4, 23.11, 23.12, 23.13, 30.10_
  - [ ]* 23.2 Write property test for percentile samples
    - **Property 62: Percentile samples are completed visits**
    - **Validates: Requirements 23.3**
  - [ ]* 23.3 Write property test for percentile range
    - **Property 65: Percentile lies within the sample range**
    - **Validates: Requirements 23.4, 23.11**
  - [ ]* 23.4 Write property test for percentile order independence
    - **Property 66: Percentile is order-independent**
    - **Validates: Requirements 23.12**
  - [ ]* 23.5 Write property test for percentile monotonicity
    - **Property 67: Percentile is monotone**
    - **Validates: Requirements 23.13**
  - [ ] 23.6 Implement `team_percentile` baseline selection and fallback, and `iteration_relative`
    - Baseline Iterations of the same Scope, fallback to `fixed` with reason below the minimum sample size, `iteration_relative` per R23.6; wire sample loading into CALCULATE
    - _Requirements: 23.2, 23.5, 23.6, 23.7, 30.10_
  - [ ]* 23.7 Write property test for baseline selection
    - **Property 63: Baseline Iteration selection**
    - **Validates: Requirements 23.2, 23.5**
  - [ ]* 23.8 Write property test for percentile fallback
    - **Property 64: Percentile fallback**
    - **Validates: Requirements 23.7, 30.10**
  - [ ] 23.9 Implement Previous_Published_Snapshot selection
    - Same Connection_Scope, latest strictly earlier Iteration start, highest published revision
    - _Requirements: 27.13, 28.10, 28.11_
  - [ ]* 23.10 Write property test for previous snapshot selection
    - **Property 89: Previous_Published_Snapshot selection**
    - **Validates: Requirements 27.13, 28.10, 28.11**
  - [ ] 23.11 Implement `core/continuity.ts` and MANUAL flag derivation
    - Configuration, column (null → not compared), status category, Scope/filter, quality and threshold drift flags with `continuityDetail`; MANUAL derived from annotations; computed in CALCULATE and shown on snapshot detail
    - _Requirements: 28.2, 28.3, 28.4, 28.5, 28.6, 28.8, 28.9, 28.12_
  - [ ]* 23.12 Write property test for continuity flags
    - **Property 86: Continuity flags**
    - **Validates: Requirements 28.2, 28.3, 28.4, 28.5, 28.6, 28.9, 28.12**
  - [ ]* 23.13 Write property test for MANUAL flag derivation
    - **Property 88: MANUAL flag derivation**
    - **Validates: Requirements 28.8**

- [ ] 24. Checkpoint: Milestone 4 complete
  - Run `npx tsc --noEmit`, `npm test` and `npm run build`; confirm the existing suite passes with the flag off and existing golden fixtures still pass. Ensure all tests pass, ask the user if questions arise.

### Milestone 5: Retention and cron steps

Dependency: the separate `daily-purge-cron-fix` spec (the `CRON_SECRET`-authorised `GET` handler on `/api/system/purge`) must be merged into `phase-2-retro` before task 25 starts. Until then jobs are driven from the browser only.

- [ ] 25. Evidence retention and job sweep
  - [ ] 25.1 Implement `lib/services/evidenceRetentionService.ts`
    - Four classes (raw payloads for terminal jobs only, snapshots older than 13 calendar months with children, child counts, op logs older than 30 days plus expired `OAuthState`), each in its own transaction with `set_config('sprintpulse.diag_purge','on',true)`, chunked deletes, per-class rollback and `failedClasses`, raw window 30–90 default 60 with `defaultApplied`, one `DIAG_RETENTION_RUN` audit with counts
    - _Requirements: 30.1, 30.2, 30.3, 30.4, 30.7, 30.8, 30.9, 11.10_
  - [ ]* 25.2 Write property test for retention cutoffs
    - **Property 91: Retention cutoffs**
    - **Validates: Requirements 30.1, 30.2, 30.8**
  - [ ] 25.3 Implement `extractionJobRunner.sweep(now)`
    - Eligibility predicate, up to `DIAGNOSTICS_SWEEP_MAX_JOBS`, one step each within the function limit, `JOB_TIMEOUT` for abandoned jobs
    - _Requirements: 11.8, 11.11_
  - [ ]* 25.4 Write property test for sweep eligibility
    - **Property 27: Sweep eligibility**
    - **Validates: Requirements 11.8**
  - [ ] 25.5 Add `lib/diagnostics/cron.ts` and hook it into the purge `GET` handler
    - `runDiagnosticsCronSteps(now)` returns `{ skipped: true }` with no DB access when the flag is off; otherwise `settle()`-wrapped retention then sweep; call it after the existing purge in the handler from `daily-purge-cron-fix`, adding a `diagnostics` field without changing authorisation, the existing purge, its result or the `POST` handler
    - _Requirements: 1.4, 11.9, 30.5_
  - [ ]* 25.6 Write unit tests for cron steps
    - Flag off → skipped with no DB calls; flag on → both steps run; a throw in one step leaves the other and the existing purge result unchanged; an unauthorised call never reaches `runDiagnosticsCronSteps`
    - _Requirements: 1.4, 11.9, 30.5_
  - [ ]* 25.7 Write smoke tests for retention
    - Dev DB: class isolation on injected failure, trigger bypass only inside the retention transaction, snapshots unchanged after raw payload purge
    - _Requirements: 30.7, 30.9, 27.5_

- [ ] 26. Checkpoint: Milestone 5 complete
  - Run `npx tsc --noEmit`, `npm test` and `npm run build`; confirm the existing suite (including the `daily-purge-cron-fix` purge route tests) passes with the flag off. Ensure all tests pass, ask the user if questions arise.

### Milestone 6: Remaining golden fixtures (required)

- [ ] 27. Complete the 20 golden scenarios (synthetic data only)
  - [ ] 27.1 Add flow-pattern fixtures
    - `never-moved`, `repeatedly-blocked`, `flagged-only`, `carry-over`, `returned-from-testing`, `reopened`
    - _Requirements: 31.1, 31.2, 31.5, 31.6_
  - [ ] 27.2 Add scope and access fixtures
    - `multiple-active-sprints`, `completed-during-sprint`, `removed-mid-sprint`, `deleted-or-moved`, `permission-restricted`
    - _Requirements: 31.1, 31.2, 31.5, 31.6, 8.5, 14.1, 14.3_
  - [ ] 27.3 Add the `pulled-after-sprint-end` fixture with two payload sets
    - Captured at completion and later; both must produce equal outputs at As_Of_Time = completion time
    - _Requirements: 31.1, 31.4, 9.4, 9.5_
  - [ ] 27.4 Add `rate-limited-replay` and `paginated-changelog` fixtures with the contract harness
    - Fake transport serving recorded pages and 429 responses on a fake clock; assert every changelog entry exactly once, Full_History, the `Retry-After` wait, and outputs identical to the unthrottled replay
    - _Requirements: 31.1, 31.7, 10.3, 12.1_

- [ ] 28. Checkpoint: Milestone 6 complete
  - Run `npx tsc --noEmit`, `npm test` and `npm run build`; confirm all 20 fixtures pass and the fixture hygiene scan passes. Ensure all tests pass, ask the user if questions arise.

### Milestone 7: Hardening

- [ ] 29. Accessibility, error states and audit coverage
  - [ ] 29.1 Accessibility pass across all diagnostics screens
    - Tab reachability, Enter/Space operation, visible focus, polite live regions, text labels (never colour alone), token-based colours meeting AA contrast, accessible `prototype` label
    - _Requirements: 29.9, 29.6, 4.3_
  - [ ] 29.2 Complete error states in routes and UI
    - Map every row of the design's Error Handling table to its status, code and UI message (`CONNECTION_NOT_READY`, `DISCOVERY_FAILED`, `REAUTHORIZATION_REQUIRED`, `SNAPSHOT_FROZEN`, `RULESET_REJECTED`, job failure reasons); unexpected errors → generic `internalError()` with class name and IDs only in the op log
    - _Requirements: 5.7, 6.13, 7.9, 7.11, 29.12, 30.6_
  - [ ] 29.3 Verify audit action coverage
    - Every R32.1 mutation writes exactly one distinct action in its transaction; audit failure rolls the mutation back with "The operation was not saved"
    - _Requirements: 32.1, 32.7_
  - [ ]* 29.4 Write the secret sentinel test
    - Inject known sentinel values through env and routes; scan responses, audit rows, op log rows and captured `console` output for them
    - _Requirements: 3.7, 4.5, 30.6_
  - [ ]* 29.5 Write the tenant isolation sweep test
    - Every diagnostics route with a foreign tenant's resource returns the same 404 as a missing one, with no writes and no audit entry
    - _Requirements: 29.2, 32.6_
  - [ ]* 29.6 Write accessibility component tests
    - Keyboard expand/collapse, focus visibility class, live region announcements, labels present as text
    - _Requirements: 29.9_

- [ ] 30. Final checkpoint
  - Run `npx tsc --noEmit`, `npm test`, `npm run build` and `npm run test:smoke` (dev DB via `.env.local`); confirm the existing suite passes with the flag off. Ensure all tests pass, ask the user if questions arise. Manual WCAG review with assistive technologies is still needed; automated tests cannot fully validate it.

## Notes

- Tasks marked with `*` are optional (property, unit, route, component, contract and smoke tests) and can be skipped for a faster MVP. Golden fixture tasks (10.1, 10.2, 27.1–27.4) are required because they gate correctness of the core calculations.
- Golden fixtures are split: the harness and the six core-calculation fixtures pinned by R31.2/R31.3 land in Milestone 1 so the core is gated before the prototype run; the remaining 14 scenarios land in Milestone 6.
- Milestone 1 uses `fixed` thresholds only; `team_percentile`, `iteration_relative` and continuity arrive in Milestone 4. Milestone 1 has no cron sweep.
- Every property test uses `numRuns: 100` minimum (200 where noted) and carries `// Feature: jira-evidence-engine, Property <n>: <title>`.
- Milestone 5 is blocked until `daily-purge-cron-fix` is merged.
- Live-Jira steps in checkpoints 18 and 20 are owner-assisted. The agent never handles, reads or prints credential values and never commits board 919 data.

## Task Dependency Graph

```json
{
  "waves": [
    {"id": 0, "tasks": ["1.1", "1.3", "1.5", "2.1", "3.1"]},
    {"id": 1, "tasks": ["1.2", "1.4", "1.6", "1.7", "2.2", "3.2", "3.3", "3.7", "4.1", "12.1"]},
    {"id": 2, "tasks": ["1.8", "2.3", "2.4", "3.4", "3.8", "4.2", "4.3", "9.1", "12.2"]},
    {"id": 3, "tasks": ["3.5", "3.9", "4.4", "9.2", "9.4", "12.3", "13.1"]},
    {"id": 4, "tasks": ["3.6", "3.10", "4.5", "5.1", "9.3", "9.5", "12.4", "13.2"]},
    {"id": 5, "tasks": ["3.11", "4.6", "5.2", "5.4", "9.6", "12.5", "13.3"]},
    {"id": 6, "tasks": ["3.12", "4.7", "5.3", "5.5", "6.1", "9.7", "12.6", "13.4"]},
    {"id": 7, "tasks": ["4.8", "5.6", "6.2", "6.3", "9.8", "12.7", "12.8"]},
    {"id": 8, "tasks": ["4.9", "5.7", "6.4", "12.9", "13.5"]},
    {"id": 9, "tasks": ["4.10", "5.8", "6.5", "6.7", "13.6"]},
    {"id": 10, "tasks": ["4.11", "6.6", "6.8", "6.10", "13.7"]},
    {"id": 11, "tasks": ["4.12", "6.9", "6.11", "6.12", "13.8"]},
    {"id": 12, "tasks": ["6.13", "7.1", "7.2", "13.9", "13.10"]},
    {"id": 13, "tasks": ["6.14", "7.3", "8.1", "13.11", "14.1"]},
    {"id": 14, "tasks": ["6.15", "7.4", "8.2", "8.6", "14.2", "14.3"]},
    {"id": 15, "tasks": ["7.5", "8.3", "8.7", "8.15", "14.4", "14.5"]},
    {"id": 16, "tasks": ["7.6", "8.4", "8.8", "8.16", "10.1", "15.1"]},
    {"id": 17, "tasks": ["7.7", "8.5", "8.9", "8.17", "10.2", "15.2"]},
    {"id": 18, "tasks": ["7.8", "8.10", "8.18", "15.3"]},
    {"id": 19, "tasks": ["7.9", "8.11", "15.4", "15.5"]},
    {"id": 20, "tasks": ["7.10", "8.12", "15.6"]},
    {"id": 21, "tasks": ["8.13", "15.7", "15.9"]},
    {"id": 22, "tasks": ["8.14", "15.8", "15.10", "16.1"]},
    {"id": 23, "tasks": ["16.2", "16.3", "17.1"]},
    {"id": 24, "tasks": ["16.4"]},
    {"id": 25, "tasks": ["16.5"]},
    {"id": 26, "tasks": ["16.6"]},
    {"id": 27, "tasks": ["16.7"]},
    {"id": 28, "tasks": ["19.1"]},
    {"id": 29, "tasks": ["19.2", "19.3"]},
    {"id": 30, "tasks": ["19.4", "19.5"]},
    {"id": 31, "tasks": ["19.6"]},
    {"id": 32, "tasks": ["19.7"]},
    {"id": 33, "tasks": ["19.8"]},
    {"id": 34, "tasks": ["21.1", "21.2", "21.3"]},
    {"id": 35, "tasks": ["21.4", "21.5"]},
    {"id": 36, "tasks": ["21.6"]},
    {"id": 37, "tasks": ["21.7"]},
    {"id": 38, "tasks": ["23.1", "23.9"]},
    {"id": 39, "tasks": ["23.2", "23.3", "23.6", "23.10"]},
    {"id": 40, "tasks": ["23.4", "23.7", "23.11"]},
    {"id": 41, "tasks": ["23.5", "23.8", "23.12"]},
    {"id": 42, "tasks": ["23.13"]},
    {"id": 43, "tasks": ["25.1", "25.3"]},
    {"id": 44, "tasks": ["25.2", "25.4", "25.5"]},
    {"id": 45, "tasks": ["25.6", "25.7"]},
    {"id": 46, "tasks": ["27.1", "27.2", "27.3", "27.4"]},
    {"id": 47, "tasks": ["29.1", "29.3"]},
    {"id": 48, "tasks": ["29.2"]},
    {"id": 49, "tasks": ["29.4", "29.5", "29.6"]}
  ]
}
```
