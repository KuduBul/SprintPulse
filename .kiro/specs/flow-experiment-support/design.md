# Design Document: Flow Experiment Support

## Overview

This design extends the Jira Evidence Engine (`.kiro/specs/jira-evidence-engine`) so a Facilitator can run a time-boxed process experiment on any connected board and compare baseline Iterations with experiment Iterations. It adds new pure-core Measures, three honest-unknown mechanisms, a Flow_Experiment record, a sequential Backfill_Run, a restage operation, a Comparison_View, a Coverage_Panel and an export. It reuses the base engine's Team_Configuration versioning, Extraction_Job_Runner, Rate_Limiter, immutable Evidence_Snapshots, Quality_Assessor and Evidence_View.

The design keeps the base engine's rules: the core stays pure and connector-neutral, the Jira_Adapter is the only place with Jira terms, snapshots are immutable and every new Measure is versioned. Nothing in a published Milestone 1 Snapshot changes.

### Key design decisions

| ID | Decision | Rationale |
|----|----------|-----------|
| FX1 | A separate spec and a separate flag (`DIAGNOSTICS_EXPERIMENTS_ENABLED`) | The base spec lists experiments and trends as out of scope. The experiment's success criteria stay traceable. |
| FX2 | New Measures live in Measure_Set_Version 2. Version 1 Measures (including `completion_count`) are not changed or recomputed | Old Snapshots stay valid and nothing is silently reinterpreted. |
| FX3 | Percentiles use linear interpolation, the same method as the existing quartiles | One method per Measure avoids a median and a percentile computed two ways. |
| FX4 | An absent Blocking_Signal makes blocking Measures `unknown`, with a `blockingRecordedSince` override | A baseline with no blocker data must not read as zero blockers. The override lets a team that has started recording confirm that zero is real. |
| FX5 | Raw labels, components and priority are used transiently and never persisted in Snapshot rows. Only derived classes are stored | Minimises stored source free text. The original payloads stay in the existing Raw_Payload store under the base retention rules. |
| FX6 | Blocker category is replayed from the field's changelog so the category is the one in effect at the incident start | Keeps as-of reconstruction correct. Using the current value would break R9. |
| FX7 | Comparison uses the median of per-Iteration values, not pooled totals, and states differences in words only | Sprints are the unit of comparison. Pooling would weight larger Sprints more and hide variation. No verdict language. |
| FX8 | A Backfill_Run drives the existing refresh and job runner sequentially. It adds no new extraction path | Reuses the rate limiter, leases and publication. One active run per Connection_Scope. |
| FX9 | A restage re-evaluates stored Raw_Payloads without source requests | Lets the baseline be rebuilt under changed definitions at no request cost, within retention. |
| FX10 | Definition_Hash separates comparable from non-comparable Snapshots | A changed definition must never look like a changed result. |
| FX11 | No board, project or team value appears in code, defaults or fixtures | Any board can be analysed, and the repo is public. |
| FX12 | "Started" means outside the configured Backlog_Status_Set; the clock runs to Done and includes blocked and waiting time. No fallback when the set is empty: the affected Measures are `unknown` with `BACKLOG_NOT_CONFIGURED` | Owner decision. Matches how the team reasons about flow, and avoids a silent Stage-based definition that would differ from it. |
| FX13 | `blockingRecordedSince` is offered, never applied automatically, when an experiment moves to `running` | Owner decision. A visible, reversible choice that keeps a genuine zero distinguishable from an unrecorded one. |

## Architecture

### Directory layout (additions)

```
lib/diagnostics/
  core/
    population.ts            Item_Population, Committed_Items, clone/type exclusions
    calculator/
      outcomes.ts            Done_Item, Cancelled_Item, commitment completion
      churn.ts               scope added / removed
      wip.ts                 wip_count and wip_series
      flowTimes.ts           Started_Instant, item_age, cycle_time, lead_time
      blockingSignal.ts      Blocking_Signal and its effect on blocking Measures
      blockerCategory.ts     category at incident start, time by category
      testingRunway.ts       qa_runway and late_to_testing_share
    classification.ts        Demand_Class (first match)
    readiness.ts             ready_at_commitment_rate
    cloneDetection.ts        BULK_CLONED_ITEMS decision
    definitionHash.ts        canonical JSON and SHA-256
    comparison.ts            period summaries, differences, comparability (pure)
  connectors/jira/           field list, links and category field additions (adapter only)
lib/services/
  experimentService.ts       Flow_Experiment CRUD and period assignment
  backfillService.ts         Backfill_Run create, step, cancel
  comparisonService.ts       builds Comparison_View data from published Snapshots
  exportService.ts           CSV and JSON export with injection-safe writer
lib/validators/experiments.ts
app/api/diagnostics/experiments/...        routes (Section "API Routes")
app/admin/diagnostics/experiments/...      screens
components/diagnostics/experiments/...     components
prisma/flow_experiment_support.sql         additive, hand-written, dev-only
```

### Request flow for a comparison

1. The Facilitator opens an experiment. `comparisonService` loads the assigned Iteration IDs and, for each, the latest published revision with the default As_Of mode.
2. For each Snapshot it reads `measures`, `blockingSignal`, `closeLagHours`, `definitionHash`, `measureSetVersion` and the resolved thresholds.
3. The pure `comparison.ts` groups Snapshots by period, checks comparability per Measure, computes period summaries and signed differences, and returns plain data.
4. The page renders the data. Nothing in the render path reads Work_Item rows, so no person or item data can reach the Comparison_View.

## Components and Interfaces

### Connector-neutral model changes (`core/types.ts`)

All additions are optional so Version 1 data stays valid.

```ts
interface WorkItem {
  // existing fields unchanged
  type?: string;                       // already present
  isClone?: boolean;                   // derived by the normalizer
  classificationInputs?: {             // transient; stripped before persistence
    labels: string[]; components: string[]; priority: string | null;
  };
}
interface Measure {
  // existing fields unchanged
  type: 'proportion' | 'incidence' | 'count' | 'distribution' | 'series';
  breakdown?: { key: string; value: number }[];          // max 30 keys
  series?: { at: Instant; value: number }[];              // max 62 points
  percentiles?: { p85: number | null };
}
type UnknownReason = /* existing */ |
  'BLOCKING_SIGNAL_ABSENT' | 'READINESS_NOT_CONFIGURED' |
  'TESTING_STAGE_NOT_MAPPED' | 'FIELD_NOT_RETRIEVED' | 'BACKLOG_NOT_CONFIGURED';
type BlockingSignal = 'recorded' | 'absent';
```

`classificationInputs` is handled like `assignee`: `evaluateEvidence` consumes it, and the staging step omits it from `SnapshotWorkItem.data` (FX5). The breakdown key type is a closed union of type names, Demand_Class codes, Blocker_Category codes and Stage names, enforced by the Zod schema and a unit test; there is no code path that accepts a person-derived key.

### Team_Configuration additions

Added to the versioned JSON in `lib/validators/diagnostics.ts`. All fields are optional with defaults, so existing versions remain valid.

```ts
{
  deliveryItemTypes?: string[];          // ≤ 20 entries, ≤ 100 chars
  excludedItemTypes?: string[];
  excludeClonedItems?: boolean;          // default false
  cloneWarning?: { minItems?: number; minShare?: number };   // defaults 10, 0.2
  backlogStatusIds?: string[];           // ≤ 30; statuses meaning "not started"; none may be terminal/cancelled
  blockingRecordedSince?: string;        // ISO date in the business timezone
  blockerCategory?: {
    source: { kind: 'field'; fieldName: string } | { kind: 'label_prefix'; prefix: string };
    categories: { code: string; label: string; match: string[] }[];   // ≤ 12
  };
  demandClassification?: { demandClass: 'PLANNED'|'BAU'|'INCIDENT'|'EXPEDITE';
    match: { types?: string[]; labels?: string[]; components?: string[]; priorities?: string[] } }[]; // ≤ 30, ordered
  readiness?: { readyStatusIds: string[]; notReadyStatusIds: string[] };
  qaRunway?: { lateWindowHours?: number };      // 1..336, default 72
  coverageTargets?: { blockerCategory?: number; classification?: number };  // default 0.95
}
```

`withDefaults` supplies the defaults. The Zod super-refine rejects a status ID that appears in both readiness lists, a `backlogStatusIds` entry that also appears in the terminal or cancelled sets (naming the ID and the set), a category code that repeats, and a `label_prefix` source combined with a `field` category match.

### Jira_Adapter changes (the only Jira-aware code)

- `itemFieldList` adds `labels`, `components` and `priority` only when `demandClassification` is non-empty or the blocker source is `label_prefix`, and adds `issuelinks` when clone detection or `excludeClonedItems` applies. The field list is derived from the frozen Team_Configuration version of the job and is recorded as `ExtractionJob.requestedFields`.
- `changelogFieldIds` adds the resolved blocker category field ID.
- `resolve_fields` gains an optional exact-name resolution for the category field with the same "exactly one match" rule (Base Requirement 7.5). The capability `BLOCKER_CATEGORY` is added: `unsupported` when no field is configured, `partial` with a reason when the name does not resolve to one field.
- Capabilities `ITEM_CLASSIFICATION` and `ITEM_LINKS` are reported `supported` when `read:jira-work` is granted (OAuth) or in API-token mode, and `unsupported` with a scope reason otherwise. The scope-to-capability table in `capabilities.ts` gains these two rows.
- `mapJiraPayload` maps the source clone link type to the neutral link kind `cloned_from`, passing only the kind and direction. It maps changelog items for the category field to `field_update` Flow_Events with a neutral field key `blocker_category`.

### Pure core

`evaluateEvidence` gains, after the existing steps, a measure-set 2 stage controlled by `config.measureSetVersion >= 2` (default 2 for new refreshes, 1 for restage of an old Snapshot on request). Each module is a pure function of the reconstructed per-item state:

- `population.ts`: `selectPopulation(items, config) → { population, excludedByType, excludedAsClone }`.
- `outcomes.ts`: `computeOutcomes(item, events, config, window) → { committed, done, cancelled, doneAt }`.
- `churn.ts`: reads `membership.addedAfterStart` and `removedBeforeAsOf` and returns per-item flags.
- `wip.ts`: `wipAt(items, instant)` and `wipSeries(items, window, calendar)` using `reconstructAsOf` per day boundary.
- `flowTimes.ts`: `startedInstant(item, events, config)`, `itemAge`, `cycleTime`, `leadTime`.
- `blockingSignal.ts`: `blockingSignal(items, events, config, window)` and the rule that blocking Measures are `unknown` when `absent`.
- `blockerCategory.ts`: `categoryAt(events, incidentStart, config)` and `blockedTimeByCategory`.
- `classification.ts`, `readiness.ts`, `testingRunway.ts`, `cloneDetection.ts`.
- `definitionHash.ts`: `definitionHash(config, measureSetVersion)`.
- `comparison.ts`: `buildComparison(snapshotSummaries, options)`.

`measures.ts` is extended: `computeMeasures` returns the Version 1 set when `measureSetVersion = 1` and the Version 2 set (the Version 1 Measures except `completion_count`, plus the new ones) otherwise. Version 2 therefore remains a superset in the comparison, with `completion_count` dropped on purpose (Requirement 3.4).

### Services

```ts
interface ExperimentService {
  create(userId, input): Promise<ExperimentDTO>;
  list(userId): Promise<ExperimentDTO[]>;
  get(userId, id): Promise<ExperimentDetailDTO>;
  update(userId, id, input): Promise<ExperimentDTO>;
  assignIterations(userId, id, assignments: { iterationId: string; period: 'baseline'|'experiment' }[]): Promise<ExperimentDetailDTO>;
  setStatus(userId, id, status): Promise<ExperimentDTO>;
  remove(userId, id): Promise<void>;   // soft delete
}
interface BackfillService {
  estimate(userId, connectionScopeId, iterationIds): Promise<{ requests: number | 'unknown' }>;
  start(userId, connectionScopeId, iterationIds): Promise<BackfillDTO>;
  step(userId, id): Promise<BackfillDTO>;     // advances at most one job step
  get(userId, id): Promise<BackfillDTO>;
  cancel(userId, id): Promise<BackfillDTO>;
}
interface ComparisonService { get(userId, experimentId, options): Promise<ComparisonDTO>; }
interface ExportService { toCsv(userId, experimentId): Promise<string>; toJson(userId, experimentId): Promise<object>; }
```

All follow the factory and singleton convention, filter by `tenantKey`, return the generic not-found for a foreign ID, and write their audit entry in the same transaction.

`snapshotService.restage(userId, snapshotId)` creates an `ExtractionJob` with `kind = 'restage'`, `sourceJobId` set to the original job, and `phase = 'NORMALIZE'`. The existing `buildAndStage` reads Raw_Payloads by `sourceJobId` when set. The idempotency hash includes `measureSetVersion` and `definitionHash`, so a restage is a new revision and never alters the published row.

### Backfill_Run mechanics

`backfillService.step` loads the run, finds the first Iteration with no terminal job, and either calls `snapshotService.requestRefresh` (once) or drives `extractionJobRunner.step` for the open job. When a job is terminal it records the outcome and advances `currentIndex`. A failure is recorded and the run continues. The browser drives `step` the same way the job progress page does (250 ms between steps, waiting until `resumeAt` during a rate wait). A partial unique index permits one active run per Connection_Scope.

## Data Models (additive)

Applied to the dev database with a reviewed hand-written file, `prisma/flow_experiment_support.sql`, using `node scripts/prisma-dev.js db execute`. No `db:migrate`, no raw `npx prisma`, nothing against another database.

```prisma
model FlowExperiment {
  id                    String   @id @default(uuid())
  tenantKey             String
  connectionScopeId     String
  name                  String
  description           String?
  status                String   @default("draft")   // draft | running | completed | abandoned
  plannedIterationCount Int      @default(3)
  startedAt             DateTime? @db.Timestamptz(3)
  isDeleted             Boolean  @default(false)
  createdAt             DateTime @default(now()) @db.Timestamptz(3)
  updatedAt             DateTime @updatedAt @db.Timestamptz(3)
  iterations            FlowExperimentIteration[]
  @@index([tenantKey])
  @@index([connectionScopeId])
}
model FlowExperimentIteration {
  id           String @id @default(uuid())
  tenantKey    String
  experimentId String
  iterationId  String            // source ID
  period       String            // baseline | experiment
  ordinal      Int
  experiment   FlowExperiment @relation(fields: [experimentId], references: [id])
  @@unique([experimentId, iterationId])
  @@index([tenantKey])
}
model BackfillRun {
  id                String   @id @default(uuid())
  tenantKey         String
  connectionScopeId String
  status            String   @default("queued")   // queued | running | completed | cancelled | failed
  iterationIds      Json
  currentIndex      Int      @default(0)
  results           Json     @default("[]")       // [{iterationId, jobId?, state, reasonCode?}]
  isDeleted         Boolean  @default(false)
  createdAt         DateTime @default(now()) @db.Timestamptz(3)
  updatedAt         DateTime @updatedAt @db.Timestamptz(3)
  finishedAt        DateTime? @db.Timestamptz(3)
  @@index([tenantKey])
}
```

Additive columns on existing tables (nullable or defaulted, no change to existing columns):

- `EvidenceSnapshot`: `measureSetVersion Int @default(1)`, `definitionHash String?`, `blockingSignal String?`, `closeLagHours Float?`, `populationInfo Json?`.
- `ExtractionJob`: `kind String @default('refresh')`, `sourceJobId String?`, `requestedFields Json?`, `backfillRunId String?`.

Raw SQL appended to the same reviewed file: a partial unique index allowing one active Backfill_Run per `connectionScopeId` where `status IN ('queued','running')`, and the base immutability triggers continue to protect published Snapshot rows, so the new Snapshot columns are written in the staging transaction only.

New audit actions: `DIAG_EXPERIMENT_CREATED`, `DIAG_EXPERIMENT_UPDATED`, `DIAG_EXPERIMENT_ITERATIONS_ASSIGNED`, `DIAG_EXPERIMENT_DELETED`, `DIAG_EXPERIMENT_EXPORTED`, `DIAG_BACKFILL_REQUESTED`, `DIAG_BACKFILL_CANCELLED`. Audit metadata uses only the base allow-listed keys plus `experimentId`, `backfillRunId` and `iterationCount`.

## Algorithms

### Population and commitment (R2, R3)

`population = members where typeAllowed(type) and not (excludeClonedItems and isClone)`, where `typeAllowed` is: not in `excludedItemTypes`, and, when `deliveryItemTypes` is non-empty, in it. `Committed_Items = population members with isMember at the iteration start instant` using the existing half-open membership rules (start inclusive, Base Requirement 8.12). `Done_Item` requires: stage at as-of is terminal, the status is not in `sets.cancelled`, the item is still a member at as-of, and its last entry into that terminal status is after the iteration start. An item already terminal at the start with no later entry is neither Done nor Cancelled.

### Churn and WIP (R4, R5)

`scope_added = population members with addedAfterStart in (start, asOf]`; `scope_removed = members with removedBeforeAsOf`. The shares divide by the number of population members that were members at any instant up to as-of, so both lie in [0, 1]. A member is in WIP at an instant when it is still a member, its reconstructed status is not in `backlogStatusIds` and its reconstructed Stage is not terminal; the count carries a breakdown by Stage name. `wipSeries` evaluates this at each Working_Day boundary (local end of day in the business timezone). With `backlogStatusIds` empty both Measures are `unknown('BACKLOG_NOT_CONFIGURED')`. The last point uses the as-of instant. More than 62 boundaries are truncated and flagged.

### Started instant, age, cycle and lead time (R6)

`startedInstant`: scan the item's status history in time order, beginning with its initial status at creation, and return the first instant at which the status is not in `backlogStatusIds`. An item created directly outside the Backlog_Status_Set starts at its creation instant. The clock then runs to Done and includes any blocked or waiting time (FX12). An item that returns to a Backlog status and is there at as-of is "not started at as-of" (no age, not in WIP) but keeps its first start for a later `cycle_time`. With `backlogStatusIds` empty, `item_age` and `cycle_time` are `unknown('BACKLOG_NOT_CONFIGURED')`; `lead_time` is unaffected. `cycle_time = workingDays(started, lastTerminalEntry)`, `lead_time = workingDays(created, lastTerminalEntry)`, `item_age = workingDays(started, asOf)` for started, non-terminal items. A reopened item is non-terminal at as-of and so contributes to `item_age`, not `cycle_time`. Distributions report quartiles and `p85` by linear interpolation between closest ranks (`position = (n - 1) * p`).

### Blocking signal (R7)

```
recorded =
  asOf-window has any blocking_change event on any member
  OR any member entered a status in sets.blocked in the window
  OR (blockingRecordedSince set AND iterationStart >= blockingRecordedSince)
```

When `absent`, the pipeline returns `unknown('BLOCKING_SIGNAL_ABSENT')` for every blocking-derived Measure and rule result before the incident calculation is consulted. When `recorded`, results are the Version 1 results, including a real zero.

### Blocker category and time by category (R8)

For each merged blocking incident, find the latest `field_update` event for `blocker_category` at or before the incident start and map its value through the configured `match` lists. No event or no match yields `UNCATEGORISED`. `blocked_time_by_category` is the sum of each incident's Working_Days (clipped to the window as in Base Requirement 18.9) with a breakdown by code. `blocker_category_coverage` is categorised incidents divided by incidents.

### Demand classification, readiness, testing runway (R9 to R11)

Classification iterates rules in order and returns the first whose non-empty match lists each contain a matching value. Readiness uses the status ID at the iteration start instant from the as-of reconstruction. Testing runway uses the first entry into a Stage in `sets.testing` after the iteration start; `qa_runway = max(0, workingDays(firstTestingEntry, plannedEnd))` and `late_to_testing_share` counts entries within `lateWindowHours` calendar hours before `plannedEnd` or after it.

### Clone detection (R12)

`isClone` comes from the neutral `cloned_from` link in the cloned direction. The Quality_Issue fires when `count >= minItems` and `count / members >= minShare`.

### Definition hash (R14)

Canonical JSON with sorted object keys, sorted status ID arrays (including `backlogStatusIds`) and sorted `deliveryItemTypes`, `excludedItemTypes` and category match arrays. The ordered `demandClassification` list keeps its order because order is meaningful. The hash is `sha256(canonicalJson)` in hex.

### Comparison (R17)

For each Measure and period, take the known values from comparable Snapshots only. The period summary is `{ median, min, max, n }` using the same linear interpolation as the Measures. The difference is `experimentMedian - baselineMedian` and the word is `higher` when positive, `lower` when negative and `same` when equal at the displayed precision. Fewer than 3 known values in a period attaches the fixed note. Snapshots with a different `definitionHash`, or different resolved thresholds for threshold-dependent Measures, are excluded from the summary and shown as "Not comparable".

### Export (R19)

The CSV writer escapes by: prefix `'` when the first character is one of `= + - @ \t \r`, then wrap in double quotes when the cell contains `,`, `"`, `\n` or `\r`, doubling embedded quotes.

## API Routes

All routes are `withDiagnosticsFlag(withExperimentsFlag(withAuth(...)))` with Zod validation before the service call, a JSON-only content type on mutations and the generic not-found for a foreign ID. `withExperimentsFlag` returns not-found when `DIAGNOSTICS_EXPERIMENTS_ENABLED` is not exactly `"true"`.

| Method and path | Purpose |
|-----------------|---------|
| `GET /api/diagnostics/experiments` | List the caller's experiments |
| `POST /api/diagnostics/experiments` | Create an experiment (Connection_Scope ID, name, description, planned count) |
| `GET /api/diagnostics/experiments/[id]` | Detail with period assignments |
| `PATCH /api/diagnostics/experiments/[id]` | Update name, description, status |
| `DELETE /api/diagnostics/experiments/[id]` | Soft delete |
| `PUT /api/diagnostics/experiments/[id]/iterations` | Replace period assignments |
| `GET /api/diagnostics/experiments/[id]/comparison` | Comparison data (`?includeInProgress=true`) |
| `GET /api/diagnostics/experiments/[id]/export?format=csv\|json` | Export |
| `GET /api/diagnostics/experiments/[id]/coverage` | Coverage panel data |
| `POST /api/diagnostics/backfills/estimate` | Request-cost estimate |
| `POST /api/diagnostics/backfills` | Start a Backfill_Run |
| `GET /api/diagnostics/backfills/[id]` | Progress |
| `POST /api/diagnostics/backfills/[id]/step` | Advance (`maxDuration = 60`) |
| `POST /api/diagnostics/backfills/[id]/cancel` | Cancel |
| `POST /api/diagnostics/snapshots/[snapshotId]/restage` | Rebuild under current definitions |
| `GET/PUT /api/diagnostics/connection-scopes/[id]/definitions` | Read and save the new Team_Configuration fields (versioned save with `baseVersion`) |

## Screens

- `/admin/diagnostics/experiments`: list and "New experiment". The create step lists every owned Connection_Scope, with a link to the existing board-linking flow, so any board can be chosen (Requirement 1.3).
- `/admin/diagnostics/experiments/[id]`: setup with period assignment (closed Iterations for baseline), status controls, and the Backfill action with its estimate. Changing the status to Running opens a confirmation dialog offering to set `blockingRecordedSince` (default: the first experiment Iteration's start date in the business timezone, editable) with a plain explanation; Accept saves a new Team_Configuration version through the existing versioned configuration route, Decline changes nothing. No new route is needed.
- `/admin/diagnostics/experiments/[id]/comparison`: the Comparison_View with grouped Measure rows, a series chart with a table equivalent, "Not comparable" and "Rebuild with current definitions" actions, an include-in-progress toggle and export buttons.
- `/admin/diagnostics/experiments/[id]/coverage`: the Coverage_Panel.
- `/admin/diagnostics/scopes/[scopeId]/definitions`: a form for the new configuration fields with field-level errors and the `baseVersion` conflict display, reusing the existing configuration route and `UnknownValue` components. The Backlog_Status_Set is a checklist of the board's statuses (name, ID and status category as a hint, every box unticked by default), with help text: "Tick every status that means work has not started. The clock for age and cycle time starts when an item leaves these statuses."

- `/admin/diagnostics/experiments/[id]/signals`: the Discussion_Signals_Page, the primary page of an experiment (Requirement 22). The experiments list and the experiment breadcrumb link here; Setup, Comparison and Coverage stay one click away through the shared `ExperimentNav`.

The language rules (Requirement 17.4, 20) are enforced by extending `PROHIBITED_TERMS` and by a test that scans the new components' fixed strings.

## Discussion signals (browser-only) (R22)

The owner prepares a "Discussion signals" CSV outside SprintPulse (Atlassian Rovo, from Jira data including comments). SprintPulse reads it in the browser and shows it beside the Sprint's evidence. Comment-derived text must never reach Vercel or Supabase, so there is no endpoint, table, audit record or log for it.

### Components and modules

| Path | Role |
|------|------|
| `lib/diagnostics/signals/categories.ts` | Fixed category list, display order, `canonicalCategory`, and the category→measure map. |
| `lib/diagnostics/signals/parseSignalsCsv.ts` | Pure RFC 4180 reader (`parseCsvRecords`), writer (`writeCsvRecords`, used by tests) and `parseSignalsCsv`. No dependency, no I/O. |
| `lib/diagnostics/signals/rovoPrompt.ts` | Generic prompt template with `{sprintName}` and `{teamName}`; `buildRovoPrompt`. |
| `components/diagnostics/experiments/DiscussionSignals.tsx` | Client component: Sprint picker, Snapshot summary, file input, filters, grouped tables, drill-down links. |
| `components/diagnostics/experiments/ExperimentNav.tsx` | Shared in-page nav: Discussion signals, Setup, Comparison, Coverage. |
| `app/admin/diagnostics/experiments/[experimentId]/signals/page.tsx` | Flag-gated route (not-found unless both flags are `"true"`). |
| `SnapshotDetail.tsx` | Gains `id="measure-<measureId>"` on each Measure row and a "Work item timelines" section with `id="item-<sourceId>"` per Work_Item. |

### Data flow

```mermaid
flowchart LR
  F[CSV file chosen by owner] -->|File API: file.text()| P[parseSignalsCsv in the browser]
  P -->|rows only, no file text| S[React state in DiscussionSignals]
  S --> R[Plain-text render: tables, filters, links]
  A[(Existing APIs: experiment, iterations, snapshots list, snapshot detail)] -->|GET only| S
  S -. never .-> N[Network, Storage, cookies, logs, audit]
```

Apart from the owner-initiated retro request below, the only requests the page makes are the existing GETs for the experiment, its board's Iterations, the board's Snapshot list, one Snapshot detail and the board context. None carries file data: their URLs hold only identifiers from the route and the Snapshot. The file's text is a local variable inside the change handler; state holds the parsed rows, the file name, the ignored column names and the counts. Reload, navigation or the Clear button drops them.

### Start retro from these signals (R22 criteria 25 to 33)
Only ticket keys and fixed category names leave the browser. The file text never reaches the service.

```mermaid
flowchart LR
  R[Parsed rows in React state] -->|buildRetroPayload: valid keys + fixed category only| B[StartRetroFromSignals]
  B -->|POST body: iterationId, sprintName, categories with ticketKeys| RT[discussion-retro route]
  RT -->|flags, auth, strict Zod| SV[discussionRetroService]
  SV -->|one transaction| PS[pollService.createPoll: retro shell]
  SV --> RS[retroService.createBoard: custom lanes + facilitator starter cards]
  PS --> AU[(AuditLog: POLL_CREATED, RETRO_BOARD_CREATED counts)]
  RS --> AU
  RS --> DB[(RetroBoard, RetroLane, RetroCard)]
  B -->|window.open, new tab| FP[/admin/polls/id/facilitate: share link + QR/]
  R -. observation, question, evidence, gap, raw category, file name never .-> RT
```

| Path | Role |
|------|------|
| `lib/diagnostics/signals/retroPayload.ts` | `buildRetroPayload`: reads only `ticketKey` and `category` from each row, drops invalid keys, maps non-matching categories to "Other", de-duplicates, flags more than 500 keys. |
| `lib/validators/discussionRetro.ts` | Strict Zod allow-list (`z.strictObject` at every level): limits of R22.27, fixed category enum, keys by `TICKET_KEY_PATTERN`. |
| `app/api/diagnostics/experiments/[id]/discussion-retro/route.ts` | `withDiagnosticsFlag(withExperimentsFlag(withRetroFlag(withAuth(...))))`; 201, 400, 401, 403, 404. |
| `lib/services/discussionRetroService.ts` | Ownership (experiment, Iteration, scope, team), then one `prisma.$transaction` that calls the two existing services with the shared `tx`. |
| `components/diagnostics/experiments/StartRetroFromSignals.tsx` | Button, explanation, request, new-tab open, link, `PollUrlDisplay` and `QRCodeDisplay`. |

Changes to existing services are additive: `pollService.createPoll` and `retroService.createBoard` take an optional `tx` (default behaviour unchanged); `createBoard` accepts optional `starterCards`, `maxLanes` (default 8, ceiling 15) and audit counts. Starter cards use the reserved author token `facilitator-starter`; `getBoard` shows them to participants during gather (other participants' cards stay hidden), with author identity still hidden. No schema change.

### Parser

`parseSignalsCsv(text, { byteLength? })` returns `{ ok: true, rows, ignoredColumns }` or `{ ok: false, error }`.

1. Strip one leading BOM. Reject when the size is above 2 MB.
2. `parseCsvRecords`: a small state machine over characters. Quoted fields allow `""`, commas, CR and LF. Records end at CRLF, LF or a lone CR outside quotes. Fully empty unquoted lines are skipped. A field above 4,000 characters, or more than 2,000 data records, stops the read at once. An unterminated quote is an error.
3. The first record is the header. Each header cell is trimmed and lower-cased. The six required columns are found by name; extra columns are listed in `ignoredColumns` (names only) and their values are dropped as each row is built.
4. Each data row becomes `{ rowNumber, ticketKey, categoryRaw, category, isKnownCategory, observation, question, evidence, gap }`. Rows with every required field empty are skipped.

Error codes: `EMPTY_FILE`, `FILE_TOO_LARGE`, `TOO_MANY_ROWS`, `FIELD_TOO_LONG`, `UNTERMINATED_QUOTE`, `MISSING_COLUMN`. Messages name limits, columns and row numbers, never file content.

### Category→measure map

| Category | Measure id |
|----------|-----------|
| Carryover | `carry_over_rate` |
| Recorded blocker or dependency | `blocking_incidence_per_10` |
| Impediment flagging | `blocking_incidence_per_10` |
| Scope added mid-sprint | `scope_added_count` |
| Scope removed mid-sprint | `scope_removed_count` |
| Stalled in status | `status_age` |
| Late start | `item_age` |
| Unstarted work | `never_started_share` |
| Status reset or rapid transitions | `backward_transitions` |
| Cancellation | `cancelled_count` |
| Testing deferred or queued | `time_in_testing` |
| Work split or cloning, Estimate change or missing estimate, Done definition or board mapping, Other | none |

The Measure link is offered only when the Snapshot contains that Measure.

### Drill-down links

- Jira: the Work_Item's `sourceLink` from the Snapshot detail response. For a valid key that is not in the Snapshot, the https origin of any `sourceLink` in the response is reused to build `<origin>/browse/<KEY>`; with no known origin, no Jira link is shown.
- Timeline: `/admin/diagnostics/snapshots/<id>#item-<sourceId>`. The Snapshot page opens the matching timeline and scrolls to it after load.
- Measure: `/admin/diagnostics/snapshots/<id>#measure-<measureId>`.
- Prepare: `/admin/diagnostics/snapshots/<id>/prepare` (facilitator-only already).

### Error and empty states

| State | Behaviour |
|-------|-----------|
| Experiment or Iterations fail to load | Alert with Retry; nothing else renders. |
| No assigned Iterations | Explanation and a link to Setup. |
| No published Snapshot for the Sprint | Text saying so, link to the board page to refresh; the file can still be opened, rows show "Not in this Sprint's data" without links. |
| Snapshot fails to load | Alert; file still usable without drill-down. |
| Missing column, over a limit, unterminated quote | Alert naming the problem; no rows rendered; any earlier rows are cleared. |
| Header only | Status says 0 signals across 0 tickets. |
| Unknown category | Grouped under "Other"; the original value is shown on the row. |
| Invalid ticket key | Plain text with a note; no links. |
| Clipboard unavailable | Message to select the prompt text in the panel instead. |

### Testing

Parser unit and property tests (round-trip against the writer, arbitrary Unicode, embedded quotes and newlines, limits). Component tests with synthetic data only: groups and counts, missing column, ignored column absent from the DOM, limits, unknown key, drill-down hrefs, prompt filling, and a no-network, no-Storage test with a sentinel string. Navigation tests updated for the new primary page.

### Mid-Sprint prompt and Copy as email (R22 criteria 34 to 41)

`rovoPrompt.ts` exports `ROVO_PROMPT_TEMPLATE` (retrospective) and `ROVO_MID_SPRINT_PROMPT_TEMPLATE`; `buildRovoPrompt(values, variant)` fills both placeholders in one pass. The page defaults the variant from the selected Iteration's `state` (`active` → mid-Sprint; `closed`, `future` or unknown → retrospective); a manual choice lasts until the Sprint changes.

**Email builder.** `lib/diagnostics/signals/emailBody.ts` exports `buildEmail({ rows, sprintName, date, resolveHref })` returning `{ subject, html, text }`, plus `escapeHtml`, `safeHttpsHref` and `buildEmailSubject`. It is pure: no I/O, no state. The page passes the rows after the category filter and search, and a `resolveHref` that applies the same rule as the table (valid key → the Work_Item `sourceLink`, else `<origin>/browse/<KEY>`); the builder additionally accepts only parseable `https:` URLs and ignores the rest. Rows are grouped in the fixed category order; empty categories are omitted. Only the five displayed fields of a row are read, so an ignored column cannot reach the output.

**Outlook and inline styles.** Outlook (Word rendering engine) ignores `<style>` blocks and classes on pasted HTML, so every element carries inline `style`: a `border-collapse` table with 1px borders and 6px padding, `'Segoe UI', Arial` text, no images, no scripts, no external CSS. Values are escaped (`& < > " '`) before they are placed in the markup; newlines in values are kept by `white-space: pre-wrap` instead of `<br>`.

**Clipboard formats.**

| Condition | Action | Announcement |
|-----------|--------|--------------|
| `ClipboardItem` and `clipboard.write` available | `write([ClipboardItem({ 'text/html', 'text/plain' })])` | "Email copied with formatting…" |
| `ClipboardItem` unavailable | `writeText(text)` | "Email copied as plain text…" |
| Rich write rejects | `writeText(text)` | "…Formatting could not be copied." |
| No clipboard, or `writeText` rejects | Plain text in a read-only `<textarea>` with select-and-copy instructions | "Copying failed…" |

The announcement uses the existing polite live region. The HTML is never rendered; "Preview email" shows the plain-text version in a read-only textarea.

**Data flow:** file → parsed rows in React state → `buildEmail` (browser) → `navigator.clipboard` → the user's mail client. No request, storage or log is involved; the sentinel tests cover the new actions.

### Ticket titles and the retrospective summary file (R24, R25)

**File-kind detection.** `parseSignalsCsv` reads the header once and decides the kind. Every ticket column present (the six required ones; "Ticket title" is optional) means `kind: 'tickets'`, even when summary-named columns also exist. Otherwise, every summary column present ("Signal", "Evidence", "Question for the team") means `kind: 'summary'`. Otherwise the error is `MISSING_COLUMN`, and it names the missing columns of both formats (`missingColumns` for the ticket format, `missingSummaryColumns` for the summary format). Both kinds share the RFC 4180 reader, the 2 MB limit and the 4,000-character field limit. The row limit is 2,000 for tickets and 200 for a summary, checked after the kind is known. A blank-header column is ignored silently; other extra columns are reported by name only.

The result is a discriminated union: `{ kind: 'tickets', rows: SignalRow[] }` (`SignalRow` gains `ticketTitle?: string`, left out when blank) or `{ kind: 'summary', rows: SummaryRow[] }` (`{ rowNumber, signal, evidence, question }`).

**Data flow (browser only).**

```mermaid
flowchart LR
  F[CSV file] -->|File API| P[parseSignalsCsv: kind from header]
  P -->|tickets| T[SignalRow list in React state: title, key, category, text]
  P -->|summary| M[SummaryRow list in React state]
  T --> TV[Grouped tables: title link, key as tooltip]
  M --> MV[Discussion points table: keys in Evidence split into React links]
  T -->|keys + fixed categories only| RT[Start retro request]
  T --> E1[buildEmail] --> C[(Clipboard)]
  M --> E2[buildSummaryEmail] --> C
  M -. never .-> N[Network, Storage, cookies, logs, audit]
```

Titles never reach `buildRetroPayload` (it reads only `ticketKey` and `category`), and summary files render no Start retro control.

**Ticket cell.** With a title, the visible text is the title. A valid key with a known https Jira link makes the title the link text; the link has `title="<KEY>"` and sr-only text " (<KEY>), opens Jira in a new tab". Without a link the title is plain text with the key in the tooltip and sr-only text. Without a title the cell is unchanged. Timeline, Measure and Prepare stay keyed by the key and name the title in their sr-only text. CSS: the title link has `white-space: normal`, while key links keep `nowrap`.

**Key linkification.** `splitByTicketKeys` (in `categories.ts`) splits text with `/(\b[A-Z][A-Z0-9_]*-\d+\b)/` and returns plain and key parts. The page maps parts to React nodes; `buildSummaryEmail` maps them to escaped HTML. A key becomes a link only when `resolveHref` returns an https URL, the same rule as the ticket table.

**Summary email.** `buildSummaryEmail({ rows, sprintName, date, resolveHref })` returns `{ subject, html, text }`. Subject "Retrospective discussion points — <Sprint> — <date>". It is pure and uses inline styles only, like `buildEmail`. The plain text lists each point as `Signal:`, `Evidence:` and `Question for the team:` lines, and leaves keys unlinked.

**Prompt choice.** `RovoPromptVariant = 'mid_sprint' | 'retrospective_summary'`. Default: `mid_sprint` when the Iteration is active and the Snapshot used was not measured at the retro point; otherwise `retrospective_summary`. In the summary prompt the as-of line follows the opening sentence; in the Mid-Sprint prompt it closes the scope list.

## Retro-point measurement (R23)

Teams hold the retro before the Sprint is closed in the source system, so a retrospective always runs on an open Sprint. Measuring closed Sprints at completion and the open one now mixes moments. Each board therefore states a retro point, and every Sprint, closed or active, is measured at its own.

**Rule:** `retroPoint?: { anchor: 'before_sprint_end' | 'after_sprint_end'; workingDay: 0..9; time: 'HH:MM' }` in the Team_Configuration, in the business timezone, with the configuration's working weekdays and holidays.
- `before_sprint_end`: day 0 is the last working day on or before the planned end day; day n is n working days earlier.
- `after_sprint_end`: day 0 is the first working day strictly after the planned end day; day n is n working days later.

**Examples (synthetic Sprint ending Friday 18 January 2030, Africa/Johannesburg):**

| Team moment | Rule | Result |
|-------------|------|--------|
| 11:00 on the second-last working day | `{ before_sprint_end, 1, '11:00' }` | Thu 17 Jan 2030 11:00 |
| 11:30 on the last working day | `{ before_sprint_end, 0, '11:30' }` | Fri 18 Jan 2030 11:30 |
| 09:15 on the first working day of the next Sprint | `{ after_sprint_end, 0, '09:15' }` | Mon 21 Jan 2030 09:15 |

**Pure function:** `core/retroPoint.ts` `computeRetroPoint({ rule, plannedEndMs, sprintStartMs, calendar })` returns `{ ok: true, asOfMs }` or `{ ok: false, reason }`. It reuses `workingCalendarFrom` and the date-key helpers of `workingDays.ts` (`workingDayOnOrBefore`, `workingDayAfter`, `localTimeOnDate`). Display formatting (`formatInstantInZone`) lives outside `core/`.

**Data flow:**
1. A refresh or backfill step passes `asOfMode: 'retro_point'` to `snapshotService.requestRefresh`. `asOfMode` is a plain text column, so no schema change is needed.
2. The service reads the current configuration. With a rule it computes the instant. When the instant is at or before the receipt time and not before the Iteration start it becomes the explicit As_Of and the stored mode is `retro_point`. Otherwise the existing default applies and `retroPointFallback { code, message }` is returned (`RETRO_POINT_NOT_REACHED`, `RETRO_POINT_BEFORE_ITERATION_START`, `RETRO_POINT_NOT_COMPUTABLE`).
3. The idempotency hash already holds the As_Of and the Definition_Hash, so a Retro_Point request has its own identity: a new revision, never an edit of a published Snapshot.
4. The Backfill_Service asks for `retro_point` for every Iteration when the rule exists and stores `retroPoint: { used, fallbackReason? }` on each entry.
5. The Comparison_Service adds `retro_point` to the default modes, prefers the latest such Snapshot per Iteration, treats it as not in progress, and flags other modes as `notAtRetroPoint` (shown, excluded from summaries, phrase "Not measured at the retro point"). Each column shows "Measured <date time> (<timezone>)".
6. The Discussion signals page prefers the `retro_point` Snapshot and passes the measured time to the prompt builders.
7. The Definitions screen previews the Retro_Point for recent Sprints from stored Snapshot data, in the browser.

The Definition_Hash includes `retroPoint` only when present, so existing hashes and golden fixtures do not change. The comparison names "Retro point" as a differing group.

**Owner decision:** baseline figures measured at the retro point are lower than close-of-Sprint figures. That is intended: every Sprint is measured at the same relative moment as the experiment Sprint.

## Correctness Properties

- **FX-P1 Population partition**: size plus excluded-by-type plus excluded-as-clones equals the member count.
- **FX-P2 Outcome partition**: Done, Cancelled and neither partition the relevant members; `commitment_completion_rate` is a valid proportion.
- **FX-P3 Breakdown sums**: every breakdown sums to its Measure value.
- **FX-P4 Churn bounds**: `scope_added_share` and `scope_removed_share` lie in [0, 1]; removed items are never Done.
- **FX-P5 WIP series consistency**: the last point equals `wip_count`; a point never exceeds the population size.
- **FX-P6 Time ordering**: for each Done_Item, 0 ≤ cycle time ≤ lead time; quartiles ≤ p85.
- **FX-P7 Blocking honesty**: an absent Blocking_Signal gives no numeric blocking value; a recorded one gives the Version 1 values.
- **FX-P8 Category replay**: category equals the last value at or before the incident start; later changes do not affect it.
- **FX-P9 Classification determinism**: first-match, order of Work_Items irrelevant.
- **FX-P10 Definition hash stability**: equal for any reordering of unordered lists; different for any change to a definition-sensitive field.
- **FX-P11 Comparability**: Snapshots with different hashes never enter a period summary.
- **FX-P12 No person dimension**: changing or removing assignee data leaves every new Measure and the comparison unchanged.
- **FX-P13 Language**: no Comparison_View string contains a prohibited term.
- **FX-P14 CSV safety**: no exported cell begins with a formula character unquoted by a single quote.
- **FX-P15 Period assignment**: baseline starts before experiment; each Iteration appears once.
- **FX-P16 Backfill resumability**: re-running `step` after any interruption never starts a second job for the same Iteration.
- **FX-P17 CSV round-trip**: writing any list of records and parsing the result returns the same records, including quotes, commas and CR or LF inside fields.
- **FX-P18 Ignored columns**: no value from a column outside the six required ones appears in the parsed rows.
- **FX-P19 Retro request carries no signal text**: for any rows, the retro request built from them holds only valid ticket keys and fixed category names, never a text column, and always passes the strict server schema.

## Testing Strategy

- Property tests (fast-check) for FX-P1 to FX-P16, each using an independent reference model, following the base spec's pattern. The pure modules are fully testable without a database.
- Golden fixtures for every scenario in Requirement 21.3 under `tests/fixtures/diagnostics/`, using only synthetic data, with Rule_Version and Measure_Set_Version pinning.
- Route tests for flag-off, unauthenticated, validation, tenant mismatch and audit rollback behaviour.
- Component tests for the Comparison_View: group order, unknown rendering, not-comparable cells, no prohibited words and keyboard operation.
- Dev-database smoke tests for the partial unique index, the restage path and the backfill's single-active-run rule.
- Owner-assisted checkpoint on a real board: capture a baseline of several closed Iterations through a Backfill_Run, change nothing, confirm a restage reproduces the same values, then inspect the Comparison_View by hand against Jira for ten items.

## Risks and Mitigations

| Risk | Mitigation |
|------|-----------|
| Old Snapshots lack labels, links and category history | `FIELD_NOT_RETRIEVED` with a re-pull message; baseline Iterations are re-pulled once under the new field list. |
| Definitions edited mid-experiment make the comparison non-comparable | Definition_Hash check, visible "Not comparable" cells and a rebuild action. |
| The Comparison_View is read as a verdict | Words-only differences, a fixed caution under 3 Sprints, prohibited-term extension and a test over every fixed string. |
| Backfill consumes the hourly request budget | Estimate before start, shared Rate_Limiter, one active run per Connection_Scope, cancellation. |
| Treating "unknown" blocking as zero in a spreadsheet export | The export writes an empty value and a reason column for unknown values, never 0. |

## Appendix: Fixed phrases (owner-approved wording)

Every user-facing fixed string in the experiment screens comes from one constants module (`components/diagnostics/experiments/phrases.ts`) so the prohibited-term test scans a single list. Changing a phrase is a design change and increments the prohibited-term list version.

| Where | Phrase |
|-------|--------|
| Comparison and export footer | "This comparison describes team flow, not individual performance" |
| Period summary with fewer than 3 known Sprints | "Few Sprints: differences may reflect normal variation" |
| Absent Blocking_Signal | "Blocking not recorded for this Sprint" |
| Definition changed between Snapshots | "Not comparable: definitions changed" |
| Iteration without a Snapshot | "No snapshot yet" |
| Active Iteration | "In progress" |
| Version 1 `completion_count` | "includes cancelled items" |
| Rebuild action | "Rebuild with current definitions" |
| Coverage against an informational target | "at or above target", "below target" |
| Difference direction | "higher", "lower", "same" |
| Readiness description | "Share of committed items that were ready at Sprint start by the configured statuses" |
| Backlog set help | "Tick every status that means work has not started. The clock for age and cycle time starts when an item leaves these statuses." |
| `blockingRecordedSince` offer | "Iterations starting on or after this date will show blocking as recorded, including real zeros. Earlier Iterations keep showing 'Blocking not recorded'. You can change this date later in Definitions." |
| Unknown values | "Unknown — <reason>" (existing component) |
| Snapshot not measured at the retro point (board has a retro rule) | "Not measured at the retro point" |
| Retro point still in the future when a Snapshot is requested | "Retro point not reached yet; measured now" |
| Summary file loaded (Discussion signals) | "Loaded <file name>: N discussion points. Not saved. Reloading clears it." |
| Summary email intro | "These are factual prompts for discussion, not conclusions; generated from Jira data." |
| Summary email subject | "Retrospective discussion points — <Sprint name> — <YYYY-MM-DD>" |
| Prompt choice labels | "Mid-Sprint check", "Retrospective summary" |

Prohibited-term additions (case-insensitive whole words, appended to the base list): improved, worsened, better, worse, significant, success, failure, winner, loser. The base list already prohibits words such as problem, issue, bad, poor, blame and fault.
