# Implementation Plan: Flow Experiment Support

## Overview

Build order follows the design. Milestone A lays the foundations (flag, configuration, neutral model, adapter fields, additive schema). Milestone B delivers the baseline-critical Measures and the honest-unknown behaviour, so a baseline can be captured with final definitions before the first experiment Sprint. Milestone C adds the instrumentation Measures. Milestone D adds experiments, backfill and restage. Milestone E adds the Comparison_View, Coverage_Panel and export. Milestone F hardens and documents. Code is TypeScript (strict) on Next.js 15, Prisma 5, Zod v4, Vitest and fast-check, following the base engine's conventions.

This plan builds on `jira-evidence-engine` (Milestones 1 and 2 implemented). Where a task says "base task N", it refers to that spec's `tasks.md`.

## Safety rules (apply to every task)

- Dev database only. Local runs read `.env.local`, which overrides `.env` (production). Schema changes are additive and are applied only through the reviewed hand-written file `prisma/flow_experiment_support.sql` with `node scripts/prisma-dev.js db execute --file ... --schema prisma/schema.prisma`. Never run `npm run db:migrate` (it fails on this schema and offers a destructive reset). Never run a raw `npx prisma ...` command: it reads `.env` and changes production. See `docs/ENVIRONMENTS.md`.
- No push to GitHub, no deploy, no Vercel CLI, no `deploy-to-vercel` skill unless the owner explicitly commands it. Work on the local `phase-2-retro` branch.
- Secrets by environment variable name only. The agent never reads, prints, logs or commits secret values and never echoes `.env` or `.env.local`.
- The repo is public. Fixtures, seeds, tests and docs use synthetic data only (`example.atlassian.net`, keys such as `TST-1`, `Person A`, `synthetic-account-1`). No real board ID, project key, team name, vendor name, Sprint name, ticket key, title, account ID or payload is ever committed, including content from the owner's experiment proposal document.
- The feature ships dark: with `NEXT_PUBLIC_DIAGNOSTICS_ENABLED` or `DIAGNOSTICS_EXPERIMENTS_ENABLED` not exactly `"true"`, the existing suite must pass unchanged and no experiment route, screen or database access is reachable.
- Language guardrail: no code, fixture, label or fixed phrase may use the words improved, worsened, better, worse, significant, success, failure, winner or loser in user-facing text.
- No assignee, reporter, creator or account-derived value may feed any new Measure, breakdown, series, comparison column or export field.

## Tasks

### Milestone A: Foundations

- [x] 1. Flag, configuration and neutral model
  - [x] 1.1 Add the experiments flag and route guard
    - Add `DIAGNOSTICS_EXPERIMENTS_ENABLED` (exact `"true"`) to `lib/diagnostics/flag.ts` and `withExperimentsFlag(handler)` to `lib/api/diagnosticsGuard.ts`, composed as `withDiagnosticsFlag(withExperimentsFlag(withAuth(...)))`; not-found before auth, Zod or database access
    - Gate the experiments navigation entry on both flags; add the variable name (no value) to the env documentation
    - _Requirements: 1.1, 21.5_
  - [x]* 1.2 Write property test for flag predicates
    - **Property FX-F1: both flags must be exactly "true"**
    - **Validates: Requirements 1.1**
  - [x] 1.3 Extend the Team_Configuration schema
    - Reject a `backlogStatusIds` entry that is also in the terminal or cancelled sets, naming the ID and the set
    - Add every optional field from the design (`deliveryItemTypes`, `excludedItemTypes`, `excludeClonedItems`, `cloneWarning`, `backlogStatusIds`, `blockingRecordedSince`, `blockerCategory`, `demandClassification`, `readiness`, `qaRunway`, `coverageTargets`) to `lib/validators/diagnostics.ts` with limits, defaults in `withDefaults`, and super-refines (status ID in both readiness lists, repeated category code, ISO date format)
    - Confirm existing saved versions still parse unchanged
    - _Requirements: 2.1, 6.1, 7.1, 8.1, 9.1, 10.1, 11.2, 12.3, 18.2_
  - [x]* 1.4 Write unit tests for the schema
    - Limits, defaults, conflicts, back-compatibility with a Version 1 configuration
    - _Requirements: 2.1, 8.1, 9.1, 10.1_
  - [x] 1.5 Extend the neutral types
    - In `lib/diagnostics/core/types.ts` add `WorkItem.isClone`, transient `classificationInputs`, `Measure.breakdown`, `Measure.series`, `Measure.percentiles`, the `series` Measure type, the four new UnknownReasons and `BlockingSignal`; keep every field optional
    - Add a closed union for breakdown keys (type names, Demand_Class, Blocker_Category, Stage names); no person-derived key type exists
    - _Requirements: 13.1, 20.1_
  - [x] 1.6 Add the audit actions
    - Add the seven new `DIAG_EXPERIMENT_*` and `DIAG_BACKFILL_*` actions to `AuditAction` and the metadata keys `experimentId`, `backfillRunId`, `iterationCount` to the allow-list in `buildAuditMetadata`
    - _Requirements: 15.5, 16.6, 19.4_

- [x] 2. Additive schema
  - [x] 2.1 Add the Prisma models and columns
    - Add `FlowExperiment`, `FlowExperimentIteration`, `BackfillRun` and the additive columns on `EvidenceSnapshot` and `ExtractionJob` listed in the design, with `tenantKey` and indexes
    - _Requirements: 21.1, 13.2, 13.4_
  - [x] 2.2 Write and review the SQL file
    - Create `prisma/flow_experiment_support.sql` (idempotent `CREATE TABLE IF NOT EXISTS`, `ALTER TABLE ... ADD COLUMN IF NOT EXISTS`, partial unique index for one active Backfill_Run per Connection_Scope). Generate the base statements with `prisma migrate diff --from-schema-datamodel ... --to-schema-datamodel ... --script` (no database), then hand-review. Owner reviews before it is applied
    - Apply to dev with `node scripts/prisma-dev.js db execute --file prisma/flow_experiment_support.sql --schema prisma/schema.prisma`, run it twice to confirm idempotency, then `npm run check:schema`
    - _Requirements: 21.1, 1.5, 16.3_
  - [x]* 2.3 Write the SQL safety scan test
    - Fail on `DROP`, `RENAME` or `ALTER COLUMN ... TYPE` in the file
    - _Requirements: 1.5_

- [x] 3. Adapter and extraction fields
  - [x] 3.1 Extend field requests in the Jira_Adapter
    - Request `labels`, `components`, `priority` only when classification or a label-prefix blocker source is configured; request `issuelinks` when clone detection applies; add the resolved category field ID to the changelog field list; record the requested field set on the Extraction_Job
    - Derive these from the frozen Team_Configuration version of the job (extractionPhases reads it by `job.configVersion`)
    - _Requirements: 9.2, 12.1, 8.2, 13.4_
  - [x] 3.2 Map the new payload fields
    - In `mapJiraPayload.ts` map labels, components and priority to `classificationInputs`, the clone link type to `cloned_from` (kind and direction only, never the linked key), and category-field changelog items to `field_update` events with the neutral key `blocker_category`
    - _Requirements: 9.2, 12.1, 8.3_
  - [x] 3.3 Add capabilities `BLOCKER_CATEGORY`, `ITEM_CLASSIFICATION`, `ITEM_LINKS`
    - Extend `capabilities.ts` and `deriveCapabilitiesFromScopes`; resolve the category field by exact name requiring exactly one match
    - _Requirements: 8.2_
  - [x]* 3.4 Write adapter contract tests
    - Fake `fetch` with synthetic payloads: field list contents by configuration, link mapping drops linked keys, category field in the changelog list, unresolved name gives `partial`
    - _Requirements: 8.2, 9.2, 12.1_

### Milestone B: Baseline-critical Measures

- [x] 4. Population and outcomes
  - [x] 4.1 Implement `core/population.ts`
    - Item_Population selection with type rules and clone exclusion, counts of exclusions, `ITEM_TYPE_MISSING` handling
    - _Requirements: 2.1, 2.2, 2.3, 2.4_
  - [x]* 4.2 Write property test for population partition
    - **Property FX-P1: population partition**
    - **Validates: Requirements 2.6**
  - [x] 4.3 Implement `core/calculator/outcomes.ts`
    - Committed_Items, Done_Item, Cancelled_Item, `committed_count`, `done_count`, `cancelled_count`, `commitment_completion_rate`, type breakdown on `done_count`
    - _Requirements: 3.1, 3.2, 3.3, 3.5_
  - [x]* 4.4 Write property tests for outcomes
    - **Property FX-P2: outcome partition and proportion bounds**; **Property FX-P3: breakdown sums**
    - **Validates: Requirements 3.5, 3.6**
  - [x] 4.5 Implement `core/calculator/churn.ts`
    - `scope_added_count`, `scope_removed_count`, `scope_added_share`, `scope_removed_share`; store per-item flags and instants in the item results
    - _Requirements: 4.1, 4.2, 4.3, 4.4_
  - [x]* 4.6 Write property test for churn
    - **Property FX-P4: churn bounds and removed items never Done**
    - **Validates: Requirements 4.2, 4.4**

- [x] 5. Flow Measures
  - [x] 5.1 Implement `core/calculator/wip.ts`
    - `wip_count` (started and not terminal, with a breakdown by Stage) and `wip_series` (Working_Day boundaries, at most 62 points, `SERIES_TRUNCATED`); `unknown('BACKLOG_NOT_CONFIGURED')` when `backlogStatusIds` is empty, with no Stage-based fallback
    - _Requirements: 5.1, 5.2, 5.3, 5.5_
  - [x]* 5.2 Write property test for WIP
    - **Property FX-P5: series consistency**
    - **Validates: Requirements 5.4**
  - [x] 5.3 Implement `core/calculator/flowTimes.ts`
    - Started_Instant (first instant outside the Backlog_Status_Set; created-outside-backlog starts at creation), `item_age`, `cycle_time`, `lead_time` with quartiles and p85; the clock includes blocked and waiting time; returned-to-backlog rule; `unknown('BACKLOG_NOT_CONFIGURED')` for age and cycle time when the set is empty
    - _Requirements: 6.1, 6.2, 6.3, 6.4, 6.5_
  - [x]* 5.4 Write property test for time ordering
    - **Property FX-P6: cycle time ≤ lead time; quartiles ≤ p85**
    - **Validates: Requirements 6.6**
  - [x] 5.5 Extend `measures.ts` for Measure_Set_Version 2
    - `breakdown`, `series` and `percentiles` support, the Version 2 set (Version 1 minus `completion_count`), invariants of Base Requirement 22 applied to every new Measure
    - _Requirements: 13.1, 13.6, 3.4_

- [x] 6. Honest unknowns and warnings
  - [x] 6.1 Implement `core/calculator/blockingSignal.ts`
    - Blocking_Signal rule, `blockingRecordedSince` override, `unknown('BLOCKING_SIGNAL_ABSENT')` for blocking Measures and rule results, the `BLOCKING_SIGNAL_ABSENT` Quality_Issue
    - _Requirements: 7.1, 7.2, 7.3, 7.6_
  - [x]* 6.2 Write property test for blocking honesty
    - **Property FX-P7: absent signal gives no numeric blocking value**
    - **Validates: Requirements 7.7**
  - [x] 6.3 Implement `core/cloneDetection.ts`
    - `isClone`, the `BULK_CLONED_ITEMS` and `CLONE_DETECTION_NOT_RUN` Quality_Issues, no Measure change unless `excludeClonedItems`
    - _Requirements: 12.2, 12.3, 12.4, 12.5_

- [x] 7. Wiring, versioning and comparability
  - [x] 7.1 Wire Measure_Set_Version 2 into `evaluateEvidence`
    - Population, outcomes, churn, WIP, flow times, blocking signal and clone detection; `classificationInputs` and `assignee` stripped before results; people-independence preserved
    - _Requirements: 13.2, 20.1, 20.2_
  - [x] 7.2 Implement `core/definitionHash.ts`
    - Canonical JSON and SHA-256 per the design
    - _Requirements: 14.1_
  - [x]* 7.3 Write property test for the hash
    - **Property FX-P10: definition hash stability**
    - **Validates: Requirements 14.5**
  - [x] 7.4 Store the new Snapshot fields
    - In `snapshotService.buildAndStage` write `measureSetVersion`, `definitionHash`, `blockingSignal`, `closeLagHours`, `populationInfo`; include both versions in the idempotency hash
    - _Requirements: 13.2, 13.3, 11.4_
  - [x] 7.5 Implement restage
    - `snapshotService.restage`, `kind = 'restage'` jobs reading Raw_Payloads by `sourceJobId`, `FIELD_NOT_RETRIEVED` when a required field was not requested, re-pull message
    - _Requirements: 13.4, 13.5, 14.4_
  - [x]* 7.6 Write smoke test for restage
    - Dev DB: a restage creates a new revision, never alters the published row, and makes no source request
    - _Requirements: 13.5_
  - [x] 7.7 Extend the Evidence_View for the new Measures
    - Show Item_Population counts, done and cancelled, churn, WIP series chart with table, age and time distributions, "Blocking not recorded for this Sprint", clone warning, and the "includes cancelled items" label on Version 1 `completion_count`
    - _Requirements: 2.5, 3.4, 7.4_

- [x] 8. Golden fixtures for Milestone B (required)
  - [x] 8.1 Add fixtures
    - Done versus Cancelled with items done at start, commitment completion with a removed and an added item, WIP series across a DST change, cycle and lead time with a reopened item, absent versus recorded Blocking_Signal, a bulk-clone Sprint, started-clock cases (created outside Backlog, returned to Backlog and restarted, waiting in a dependency status counted as started, `backlogStatusIds` not configured)
    - Pin Rule_Versions and Measure_Set_Version; re-record only with `RECORD_GOLDEN=1`
    - _Requirements: 21.3, 21.4_

- [x] 9. Checkpoint: baseline-critical Measures
  - Run `npx tsc --noEmit`, `npm test` and `npm run build`; confirm the suite passes with both flags unset. Ensure all tests pass, ask the user if questions arise.
  - Owner-assisted: on a real board, request a refresh of one closed Iteration, compare `done_count`, `cancelled_count`, `commitment_completion_rate` and scope added/removed by hand against Jira for ten items. Findings stay local.

### Milestone C: Instrumentation Measures

- [x] 10. Classification, blocker category, readiness and testing runway
  - [x] 10.1 Implement `core/classification.ts`
    - Ordered first-match Demand_Class; `demand_mix_items`, `demand_mix_done`, `classification_coverage`; `FIELD_NOT_RETRIEVED` handling
    - _Requirements: 9.1, 9.3, 9.4, 9.5_
  - [x]* 10.2 Write property test for classification
    - **Property FX-P9: determinism and first-match precedence**
    - **Validates: Requirements 9.6**
  - [x] 10.3 Implement `core/calculator/blockerCategory.ts`
    - Category at incident start replayed from `field_update` events, `blocked_time_by_category`, `blocker_category_coverage`
    - _Requirements: 8.3, 8.4, 8.5, 8.6_
  - [x]* 10.4 Write property test for category replay
    - **Property FX-P8: category equals the last value at or before the incident start**
    - **Validates: Requirements 8.3**
  - [x] 10.5 Implement `core/readiness.ts`
    - `ready_at_commitment_rate`, `READINESS_NOT_CONFIGURED`
    - _Requirements: 10.1, 10.2, 10.3_
  - [x] 10.6 Implement `core/calculator/testingRunway.ts`
    - `qa_runway`, `late_to_testing_share`, `TESTING_STAGE_NOT_MAPPED`, `closeLagHours`
    - _Requirements: 11.1, 11.2, 11.3, 11.4_
  - [x] 10.7 Wire the new modules into `evaluateEvidence` and the Evidence_View
    - Include Rule_Version bumps where Observation output changes
    - _Requirements: 13.2, 10.4_

- [x] 11. Definitions screen
  - [x] 11.1 Add the definitions route and screen
    - `GET/PUT /api/diagnostics/connection-scopes/[id]/definitions` using the versioned save with `baseVersion`; screen at `/admin/diagnostics/scopes/[scopeId]/definitions` with field-level errors, conflict display and plain-language help for every field, including a Backlog_Status_Set checklist of the board's statuses (name, ID, status category as a hint, nothing ticked by default)
    - _Requirements: 2.1, 8.1, 9.1, 10.1, 11.2, 14.4_
  - [x]* 11.2 Write route and component tests
    - Flag-off 404, validation errors naming fields, conflict handling, keyboard operation
    - _Requirements: 1.1, 2.1_

- [x] 12. Golden fixtures for Milestone C (required)
  - [x] 12.1 Add fixtures
    - Blocker categories with an unmatched value, demand classification precedence, readiness not configured, testing runway with a late entry
    - _Requirements: 21.3_

- [x] 13. Checkpoint: instrumentation Measures
  - Run `npx tsc --noEmit`, `npm test` and `npm run build`. Ensure all tests pass, ask the user if questions arise.

### Milestone D: Experiments, backfill and restage

- [x] 14. Experiment record
  - [x] 14.1 Implement `experimentService`
    - CRUD, period assignment with the closed-baseline and ordering rules, status changes, soft delete, audit in the same transaction, tenant isolation
    - _Requirements: 15.1, 15.2, 15.3, 15.5, 15.6, 1.4_
  - [x]* 14.2 Write property test for assignment
    - **Property FX-P15: baseline starts before experiment; each Iteration once**
    - **Validates: Requirements 15.2, 15.3**
  - [x] 14.3 Add experiment routes
    - `GET/POST /experiments`, `GET/PATCH/DELETE /experiments/[id]`, `PUT /experiments/[id]/iterations`; `withDiagnosticsFlag(withExperimentsFlag(withAuth(...)))`, Zod before service, generic not-found for foreign IDs
    - _Requirements: 1.1, 1.4, 15.1_
  - [x]* 14.4 Write route tests
    - Flag-off 404 with no DB call, 401, Zod errors, tenant mismatch, audit rollback
    - _Requirements: 1.1, 1.4, 15.5_
  - [x] 14.5 Build the experiment list, create and setup screens
    - Create step lists every owned Connection_Scope with a link to the board-linking flow; period assignment from the Iteration list; status controls
    - _Requirements: 1.3, 15.1, 15.2_
  - [x] 14.6 Offer `blockingRecordedSince` when an experiment moves to Running
    - Confirmation dialog on the status change to `running`: default date is the first experiment Iteration's start date in the business timezone (editable), plain-language explanation from the approved fixed phrase, Accept saves a new Team_Configuration version through the existing versioned save and audits it, Decline changes nothing; skipped when the date is already set on or before the default; never applied automatically
    - _Requirements: 15.7_
  - [x]* 14.7 Write component and route tests for the offer
    - Accept saves exactly one new version with the chosen date; Decline writes nothing; no offer when already set; stale `baseVersion` shows the conflict
    - _Requirements: 15.7_

- [x] 15. Backfill
  - [x] 15.1 Implement `backfillService`
    - Estimate from recorded request counts, start with validation (closed Iterations, healthy Connection, at most 12, one active run), `step` driving `requestRefresh` and the job runner sequentially, continue on failure, cancel
    - _Requirements: 16.1, 16.2, 16.3, 16.4, 16.5, 16.6_
  - [x]* 15.2 Write property test for resumability
    - **Property FX-P16: no second job for the same Iteration after interruption** (in-memory model)
    - **Validates: Requirements 16.3**
  - [x] 15.3 Add backfill routes and the progress screen
    - `POST /backfills/estimate`, `POST /backfills`, `GET /backfills/[id]`, `POST /backfills/[id]/step` (`maxDuration = 60`), `POST /backfills/[id]/cancel`; screen with per-Iteration state, wait countdown, request counts and a polite live region
    - _Requirements: 16.2, 16.4, 16.5_
  - [x]* 15.4 Write smoke test for the single-active-run index
    - Dev DB: a second active run for the same Connection_Scope is rejected
    - _Requirements: 16.3_

- [x] 16. Rebuild action
  - [x] 16.1 Add `POST /snapshots/[snapshotId]/restage` and the "Rebuild with current definitions" action
    - Uses restage when possible, a re-pull otherwise, with a clear message
    - _Requirements: 14.4, 13.5_

- [x] 17. Checkpoint: experiments and backfill
  - Run `npx tsc --noEmit`, `npm test` and `npm run build`. Ensure all tests pass, ask the user if questions arise.
  - Owner-assisted: run a Backfill_Run for several closed Iterations of a real board, confirm Snapshots publish with the current definitions, then confirm a restage reproduces the values with no source requests.

### Milestone E: Comparison, coverage and export

- [x] 18. Pure comparison
  - [x] 18.1 Implement `core/comparison.ts`
    - Comparability per Measure (hash and thresholds), period summaries (median, min, max, n), signed differences with the words higher, lower, same, the few-Sprints note, in-progress handling
    - _Requirements: 14.2, 14.3, 17.3, 17.4, 17.5_
  - [x]* 18.2 Write property test for comparability
    - **Property FX-P11: different-hash Snapshots never enter a summary**
    - **Validates: Requirements 14.2, 14.3**
  - [x]* 18.3 Write property test for person independence
    - **Property FX-P12: person data changes leave Measures and comparison unchanged**
    - **Validates: Requirements 20.1, 20.2**

- [x] 19. Comparison service and view
  - [x] 19.1 Implement `comparisonService` and `GET /experiments/[id]/comparison`
    - Latest published default-As_Of revision per Iteration, "No snapshot yet", in-progress toggle, no Work_Item rows read
    - _Requirements: 17.1, 17.5, 17.8_
  - [x] 19.2 Build the Comparison_View
    - Grouped rows, period columns, unknown rendering, Confidence and Quality_State text, "Not comparable" cells with the differing configuration groups, series charts with tables and text alternatives, rebuild actions, fixed statements
    - _Requirements: 17.1, 17.2, 17.6, 17.7, 20.4_
  - [x] 19.3 Extend the prohibited-term list
    - Put every approved fixed phrase (design appendix "Fixed phrases") in `components/diagnostics/experiments/phrases.ts` and import it everywhere; add the new terms, increment the list version, and add a test scanning every string in that module and every other literal in the experiment components
    - _Requirements: 20.3, 17.4_
  - [x]* 19.4 Write property test for language
    - **Property FX-P13: no Comparison_View string contains a prohibited term**
    - **Validates: Requirements 17.4, 20.3**
  - [x]* 19.5 Write component tests
    - Group order, unknown and not-comparable cells, keyboard expand, live region, no colour-only signals
    - _Requirements: 17.2, 17.7_

- [x] 20. Coverage panel
  - [x] 20.1 Implement `GET /experiments/[id]/coverage` and the panel
    - Coverage values with counts, informational targets with "at or above target" / "below target", unknown Measure groups, baseline availability
    - _Requirements: 18.1, 18.2, 18.3_

- [x] 21. Export
  - [x] 21.1 Implement `exportService` and the export route
    - CSV and JSON, empty value plus a reason column for unknown, injection-safe writer, owner only, `DIAG_EXPERIMENT_EXPORTED` audit
    - _Requirements: 19.1, 19.2, 19.3, 19.4, 20.4_
  - [x]* 21.2 Write property test for CSV safety
    - **Property FX-P14: no unquoted formula-leading cell**
    - **Validates: Requirements 19.3**

- [x] 22. Golden comparison fixture (required)
  - [x] 22.1 Add `baseline-vs-experiment` fixture
    - Three baseline and three experiment Iterations, one definition change, one absent Blocking_Signal, one in-progress Iteration; expected comparison JSON recorded from the pipeline
    - _Requirements: 21.3, 21.4_

- [x] 23. Checkpoint: comparison
  - Run `npx tsc --noEmit`, `npm test`, `npm run build` and `npm run test:smoke`. Ensure all tests pass, ask the user if questions arise.
  - Owner-assisted: run the comparison on a retro day with every Sprint measured at its retro point, review the Comparison_View with the team and management, export CSV, and open it in a spreadsheet to confirm no formula executes.
  - Done: gate passed; owner reviewed the Comparison_View after re-measuring S1 to S4, and the CSV spreadsheet check passed (no formula executed).

### Milestone F: Hardening and documentation

- [ ] 24. Hardening
  - [x] 24.1 Accessibility pass across the experiment screens
    - Keyboard, focus, live regions, text labels, contrast
    - _Requirements: 17.7_
  - [x] 24.2 Complete error and empty states
    - No snapshot, restage unavailable, rate wait during backfill, unhealthy connection, flag off
    - _Requirements: 16.4, 13.5_
  - [x] 24.3 Verify audit coverage and retention
    - Every mutation audited; experiments, assignments and backfill rows covered by retention and removed with their Connection_Scope
    - _Requirements: 21.2, 15.5_
    - Done: every mutation audits in-transaction (tests added for backfill start and cancel). Assignment replacement hard-deletes join rows inside the audited transaction; R21.1 asks for soft deletion only where mutable, so no schema change was needed.
    - Retention done in jira-evidence-engine task 25 (`lib/services/evidenceRetentionService.ts`, class FLOW_EXPERIMENTS, run while the experiments flag is on): deletes `FlowExperimentIteration`, `FlowExperiment` and `BackfillRun` rows past the Snapshot window (13 months) and for a permanently removed Connection_Scope (children first: iterations, then experiments).
  - [x] 24.4 Documentation
    - Facilitator guide section for running an experiment (flag-gated, written when the feature is released), plus a short operator note on the SQL file and flags
    - _Requirements: 1.1_
    - Done: operator note on the SQL file and the flags in `docs/ENVIRONMENTS.md`.
    - Done: "Running a Flow Experiment" section in `docs/User-Guide-Facilitator.md`, shown on `/help/facilitator` only when both diagnostics flags are on (R1.3). `docs/User-Guide-Facilitator.pdf` is not regenerated.

- [x] 25. Final checkpoint
  - Run the full verification gate: `npx tsc --noEmit`, `npm test`, `npm run build`, `npm test` with both flags unset, `npm run test:smoke`. Ask the user if questions arise.
  - Done: gate passed on the code now live (tsc, npm test with flags on and off, build, smoke); owner signed off.

### Milestone G: Discussion signals (browser-only)
- [ ] 26. Discussion signals
  - [x] 26.1 Spec: Requirement 22, the design section, FX-P17 and FX-P18, and this task group
    - _Requirements: 22.1 to 22.24_
  - [x] 26.2 Pure modules: `lib/diagnostics/signals/categories.ts`, `parseSignalsCsv.ts`, `rovoPrompt.ts`
    - RFC 4180 reader and writer, limits (2 MB, 2,000 rows, 4,000 characters), column check, category matching, category→measure map, prompt template with `{sprintName}` and `{teamName}` only
    - _Requirements: 22.7, 22.8, 22.9, 22.10, 22.11, 22.12, 22.22_
  - [x]* 26.3 Write parser unit and property tests
    - **Property FX-P17: CSV round-trip**
    - **Property FX-P18: ignored columns never reach the rows**
    - **Validates: Requirements 22.6, 22.10**
  - [x] 26.4 Build the Discussion_Signals_Page and route
    - `DiscussionSignals.tsx`, `signals/page.tsx` gated like the other experiment pages; Sprint picker, Snapshot summary, file input, Copy prompt, grouped tables, filter, search, Clear, drill-down links; no network request or storage write carries file data
    - _Requirements: 22.1 to 22.6, 22.13, 22.15 to 22.20, 22.22 to 22.24_
  - [x] 26.5 Add Snapshot detail anchors
    - `id="measure-<measureId>"` on Measure rows; "Work item timelines" section with `id="item-<sourceId>"`; scroll and open on a matching hash
    - _Requirements: 22.21_
  - [x] 26.6 Make Discussion signals the primary experiment page
    - Experiments list and breadcrumbs link to `/signals`; shared `ExperimentNav` on Discussion signals, Setup, Comparison and Coverage
    - _Requirements: 22.14_
  - [x]* 26.7 Write component and navigation tests
    - Groups and counts, missing column, ignored "Assignee" column absent from the DOM, limits, unknown key, drill-down hrefs, prompt filling, no network and no Storage write with a sentinel string; updated navigation and list tests
    - _Requirements: 22.2, 22.3, 22.6, 22.9, 22.11, 22.20, 22.22_
  - [x] 26.9 Spec: Requirement 22 criteria 25 to 33, the design section "Start retro from these signals"
    - _Requirements: 22.5, 22.25 to 22.33_
  - [x] 26.10 Retro creation path: optional `tx`, `starterCards`, `maxLanes` and audit counts on `retroService.createBoard`; optional `tx` on `pollService.createPoll`; starter cards visible to participants in gather
    - _Requirements: 22.30, 22.31_
  - [x] 26.11 Strict validator, `discussionRetroService` and the `discussion-retro` route
    - Strict allow-list (keys, fixed categories, Iteration id, Sprint name), limits, flag order, ownership including the team, one transaction with audit
    - _Requirements: 22.26 to 22.31_
  - [x] 26.12 `buildRetroPayload` and `StartRetroFromSignals` on the Discussion_Signals_Page
    - Button visibility, explanation text, request, new-tab open, link, share link and QR code
    - _Requirements: 22.25, 22.26, 22.32_
  - [x]* 26.13 Write tests for the retro feature
    - Validator (extra text fields rejected, limits, de-duplication), route (flag-off 404, 400 without echo, 401, 403, 404), service (lanes and cards as specified, audit in the transaction, ownership), payload builder, component (visibility with flag and file, body holds none of the sentinel text, new-tab navigation)
    - **Property FX-P19: the retro request carries no signal text**
    - _Requirements: 22.25 to 22.33_
  - [x] 26.14 Spec: Requirement 22 criteria 34 to 41 and the design subsection "Mid-Sprint prompt and Copy as email"
    - _Requirements: 22.34 to 22.41_
  - [x] 26.15 Mid-Sprint prompt variant and the prompt choice on the page
    - `ROVO_MID_SPRINT_PROMPT_TEMPLATE`, `buildRovoPrompt(values, variant)`; radio group defaulting from the Iteration state
    - _Requirements: 22.34, 22.35_
  - [x] 26.16 `emailBody.ts` and Copy as email, Copy subject and Preview email on the page
    - Pure builder with inline-style HTML and plain text, `ClipboardItem` write with plain-text and textarea fallbacks, polite announcements
    - _Requirements: 22.36 to 22.41_
  - [x]* 26.17 Write tests for the prompt variants and the email
    - Builder unit tests, property test (escaped in HTML, unchanged in text), component tests for defaults, Copy prompt, clipboard formats and fallbacks, extended no-network and no-storage sentinel test
    - _Requirements: 22.34 to 22.41_
  - [ ] 26.8 Checkpoint: Discussion signals
    - `npx tsc --noEmit` and `npx vitest run tests/unit tests/components tests/integration tests/properties` pass. Owner-assisted: open the real CSV from Rovo on a real Sprint and check the drill-down links.
### Milestone H: Retro-point measurement
- [x] 27. Retro-point measurement
  - [x] 27.1 Spec: Requirement 23, the design section and fixed phrases, and this task group
    - _Requirements: 23.1 to 23.19_
  - [x] 27.2 Pure rule: `core/retroPoint.ts`, working-day helpers in `workingDays.ts`, `retroPoint` in the configuration type, validator and `withDefaults` (absent stays absent)
    - _Requirements: 23.1 to 23.6_
  - [x]* 27.3 Unit and property tests for the rule
    - Three example rules, weekend and holiday planned end, daylight-saving change in Europe/London, Africa/Johannesburg, instant before Iteration start; properties: working day in the business timezone, strict ordering by working day for each anchor, configured time of day, determinism
    - _Requirements: 23.2 to 23.6_
  - [x] 27.4 Definition_Hash, Definitions group helpers, group label "Retro point"
    - Included only when present; existing hashes pinned unchanged
    - _Requirements: 23.1, 23.11_
  - [x] 27.5 `requestRefresh` As_Of mode `retro_point` with fallback reason; refresh route accepts the mode
    - _Requirements: 23.7 to 23.10_
  - [x] 27.6 Backfill in `retro_point` mode with a per-Iteration record; sentence on the setup page and backfill progress
    - _Requirements: 23.12_
  - [x] 27.7 Comparison preference, not-in-progress handling, "Not measured at the retro point", "Measured" line per column
    - _Requirements: 23.13 to 23.15_
  - [x] 27.8 Discussion signals: prefer the retro-point Snapshot, "Measured" line, as-of line in both prompt variants
    - _Requirements: 23.16_
  - [x] 27.9 Definitions screen group and preview; Snapshot detail label
    - _Requirements: 23.17 to 23.19_
  - [x]* 27.10 Service, route and component tests
    - `requestRefresh` modes with mocks, backfill, comparison service and core, Definitions route round trip, Definitions form, Discussion signals, comparison view
    - _Requirements: 23.7 to 23.19_
  - [ ] 27.11 Checkpoint: retro-point measurement
    - Owner-assisted: set the rule for a board, run a backfill, and check each Sprint is measured at the expected local time.
### Milestone I: Ticket titles and retrospective summary
- [x] 28. Ticket titles and the retrospective summary file
  - [x] 28.1 Spec: Requirements 24 and 25, the design subsection "Ticket titles and the retrospective summary file", fixed phrases and this task group
    - _Requirements: 24.1 to 24.10, 25.1 to 25.11_
  - [x] 28.2 Parser: optional "Ticket title" column, file-kind detection (`tickets` or `summary`), summary rows, limits (200 summary rows), error naming both formats
    - _Requirements: 24.2, 25.4, 25.5_
  - [x] 28.3 Prompts: Mid-Sprint header with "Ticket title" and its instruction; new retrospective summary template; `RovoPromptVariant` = `mid_sprint` | `retrospective_summary`; as-of line placement
    - _Requirements: 24.1, 25.1, 25.2_
  - [x] 28.4 Page: title as the link text with key tooltip and sr-only text, key fallback, wrapping CSS, title in search
    - _Requirements: 24.3 to 24.7_
  - [x] 28.5 Page: summary file view (status, live region, focus, table, search, Clear), linked keys in Evidence, no Start retro, prompt choice default rule
    - _Requirements: 25.3, 25.6 to 25.8_
  - [x] 28.6 Email: title link text and plain text; `buildSummaryEmail`, summary subject and Copy as email, subject and preview
    - _Requirements: 24.8, 25.9_
  - [x]* 28.7 Write tests
    - Parser unit and property tests (both kinds, kind detection, optional title, blank-header column, limits, quotes and newlines, owner-style three columns plus an empty fourth); email unit and property tests (escaping, key fallback, linked keys only with a link base); component tests (title link, tooltip, sr-only, fallback, summary view, live region, linked keys, no Start retro, prompt defaults, Copy prompt for both variants); sentinel no-network, no-storage and no-log tests for the new paths; a title sentinel absent from the Start retro request
    - **Property FX-P21: both file kinds round-trip. Property FX-P22: titles and summary fields are escaped in the email HTML and unchanged in the text**
    - _Requirements: 24.1 to 24.10, 25.1 to 25.10_
  - [x] 28.9 Copy discussion points for the retrospective summary file
    - `buildDiscussionPointsText` (one "Signal: Question" line per point, 480-character card limit), the "Copy discussion points" button, clipboard-only with the read-only fallback box, tests including the no-network and no-storage checks
    - _Requirements: 25.12_
  - [ ] 28.8 Checkpoint: titles and retrospective summary
    - `npx tsc --noEmit` and `npx vitest run tests/unit tests/components tests/integration tests/properties` pass. Owner-assisted: run both prompts in Rovo with the real board, load both files, and send one email.
