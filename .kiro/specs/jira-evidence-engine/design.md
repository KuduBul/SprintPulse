# Design Document: Jira Evidence Engine

## Overview

The Jira Evidence Engine adds the first slice of Delivery Diagnostics to SprintPulse. A Facilitator connects a Jira Cloud site, links a board (Scope) to a SprintPulse Team, maps statuses to Stages, picks a sprint (Iteration) and requests a refresh. A resumable Extraction_Job pulls every page of source data into a Page_Ledger with stored raw payloads. A pure evidence core then normalizes, reconstructs state as of the As_Of_Time, calculates Measures, resolves Thresholds, evaluates Observation rules and assesses quality. The Snapshot_Service publishes the result as an immutable Evidence_Snapshot in one atomic step.

The design is split into two layers on purpose:

- **I/O shell**: API routes, services, the Jira_Adapter, Prisma persistence, rate limiting, leases. This is where Jira terms, network calls, the clock and the database live.
- **Pure evidence core** (`lib/diagnostics/core`): deterministic functions of their inputs, with no I/O, no `Date.now()`, no randomness and no Jira terms. Everything that decides a number, a tri-state value or an Observation lives here. This is what makes the property-based acceptance criteria (R3, R8–R28) testable with fast-check, and it makes Snapshot reproducibility (R27.10) a matter of calling the same pure function with the frozen inputs.

### Key design decisions

| # | Decision | Reason |
|---|----------|--------|
| D1 | Pure core under `lib/diagnostics/core`, consuming only connector-neutral types | R13.10, R24.16–17, R27.10 need determinism and replay from stored data |
| D2 | Jobs are driven by the open browser (step loop) with a daily cron sweep as a safety net | Vercel serverless has no queue; only one daily cron exists and R30.5 forbids a new schedule |
| D3 | Every page payload is stored before the next request; NORMALIZE onwards reads only stored payloads | R10.6, R11.3, R11.10 idempotent replay even if Jira changes mid-job |
| D4 | Rate budgets in Postgres with single-statement conditional upserts (`INSERT … ON CONFLICT … DO UPDATE … WHERE … RETURNING`) | Atomic across concurrent invocations and safe behind Supabase's transaction-mode pooler, where session advisory locks are unreliable |
| D5 | Immutability enforced twice: application guard in the service layer plus Postgres triggers, with a transaction-local bypass flag used only by the Retention_Service | R27.5 "whether or not the write goes through the Snapshot_Service" |
| D6 | AES-256-GCM token vault with key IDs from env, keyring rotation | R3 |
| D7 | Removed-member discovery by a bounded "board filter + updated since start" pass filtered by Sprint changelog; no `sprint WAS` | Open Question 1; `WAS` is documented only for a few fields |
| D8 | Add `@date-fns/tz@1.5.0` (exact pin) for business-timezone day boundaries | No date library exists in `package.json`; DST-correct local midnights are needed (R16) |
| D9 | Stale "days since last update" uses the Work_Item `updated` field only; no any-field changelog in V1 | Open Question 5; cost. Past As_Of_Times usually yield `unknown`, which the UI explains |
| D10 | Rework incidence = share of Iteration_Members with at least one backward transition, plus a separate "Backward transitions" count Measure | Owner-confirmed; R22.7, R22.8 |
| D11 | Evidence retention and the Extraction_Job sweep run as two extra, independently failing steps inside the `CRON_SECRET`-authorised `GET` handler on `/api/system/purge`, and only while the Diagnostics_Flag is `"true"`. The handler itself comes from the bugfix spec `daily-purge-cron-fix` | Owner-confirmed; R1.4, R11.8, R11.9, R30.5; no new schedule |

### Dependency on `daily-purge-cron-fix`

`vercel.json` schedules `/api/system/purge` daily at 02:00 UTC. Vercel Cron calls it with `GET` and `Authorization: Bearer <CRON_SECRET>`. The separate bugfix spec `daily-purge-cron-fix` adds that `GET` handler and makes the existing purge (responses, audit logs, soft-deleted polls) run on schedule whatever the Diagnostics_Flag says. This feature does not change the handler's authorisation or the existing purge.

This feature adds two steps after the existing purge, through a small hook point (`runDiagnosticsCronSteps(now)` in `lib/diagnostics/cron.ts`) that the handler calls:

- If `isDiagnosticsEnabled()` is false, the hook returns `{ skipped: true }` with no database read or write (R1.4, R30.5).
- Otherwise it runs `evidenceRetentionService.purge(now)` and `extractionJobRunner.sweep(now)`, each wrapped in `settle()` so a failure in one cannot change the other's result or the existing purge result.

`daily-purge-cron-fix` must be merged before the cron steps of this feature are built (build step 8). Until then, the Evidence_Engine runs without the sweep; jobs are driven from the browser only.

## Architecture

```mermaid
flowchart TB
  subgraph Browser["Evidence_View (app/admin/diagnostics/...)"]
    UI[Connections / Mapping / Iterations / Progress / Snapshots]
    Loop[Step loop driver]
  end

  subgraph Routes["API routes (app/api/diagnostics/...)"]
    G[withDiagnosticsFlag → withAuth → Zod]
    Cron["GET /api/system/purge (CRON_SECRET, from daily-purge-cron-fix) → runDiagnosticsCronSteps if flag on"]
  end

  subgraph Services["lib/services (factory + singleton)"]
    CS[connectionService]
    TV[tokenVault]
    CFG[configurationService]
    DS[discoveryService]
    JR[extractionJobRunner]
    RL[rateLimiter]
    SS[snapshotService]
    QA[qualityAssessor]
    ER[evidenceRetentionService]
    AL[auditLogger]
  end

  subgraph Port["lib/diagnostics/connectors"]
    CP[ConnectorPort interface]
    JA[jira/jiraAdapter]
    JH[jira/httpClient]
  end

  subgraph Core["lib/diagnostics/core (pure, no I/O, no Jira terms)"]
    N[normalizer*]
    AR[asOfReconstructor]
    CA[calculator]
    WD[workingDays]
    IM[intervalMerge]
    TR[thresholdResolver]
    OE[observationEngine]
    QF[qualityState]
    TP[templates + prohibitedTerms]
  end

  DB[(Supabase Postgres via Prisma)]
  Jira[(Jira Cloud REST)]

  UI --> G
  Loop -->|POST /jobs/:id/step| G
  Cron --> JR
  Cron --> ER
  G --> CS & CFG & DS & JR & SS
  CS --> TV
  CS --> CP
  DS --> CP
  JR --> CP
  JR --> RL
  JR --> SS
  SS --> Core
  SS --> QA
  QA --> QF
  CP --> JA --> JH --> Jira
  JH --> RL
  Services --> DB
  Services --> AL
```

\* The Normalizer is split: `lib/diagnostics/connectors/jira/mapJiraPayload.ts` turns raw Jira JSON into a connector-neutral `SourceRecord` shape (the only place that knows Jira field names), and `lib/diagnostics/core/normalizer.ts` turns `SourceRecord`s into Work_Items and Flow_Events. Both are pure. The split keeps Jira terms out of the core (R13.10) while keeping all of normalization property-testable.

### Directory layout

```
app/admin/diagnostics/
  layout.tsx                      # flag check → notFound(); dynamic = 'force-dynamic'
  page.tsx                        # Connections list
  connections/[connectionId]/page.tsx
  scopes/[scopeId]/page.tsx       # Iterations, refresh, snapshot list
  scopes/[scopeId]/mapping/page.tsx
  jobs/[jobId]/page.tsx           # Refresh progress (drives step loop)
  snapshots/[snapshotId]/page.tsx # Snapshot detail
  snapshots/[snapshotId]/prepare/page.tsx  # Preparation_View
app/api/diagnostics/...           # see API Routes
components/diagnostics/           # UI components
lib/diagnostics/
  core/                           # pure evidence core
    types.ts  normalizer.ts  asOfReconstructor.ts  membership.ts
    workingDays.ts  intervalMerge.ts  calculator/*.ts  measures.ts
    thresholdResolver.ts  observationEngine.ts  ordering.ts
    templates.ts  prohibitedTerms.ts  qualityState.ts  completeness.ts
    continuity.ts  ruleSet.ts  backoff.ts  pagination.ts
  connectors/
    port.ts  capabilities.ts
    jira/ jiraAdapter.ts  httpClient.ts  mapJiraPayload.ts  endpoints.ts  scopes.ts
  flag.ts                         # isDiagnosticsEnabled()
  cron.ts                         # runDiagnosticsCronSteps(now), called by the purge GET handler
  env.ts                          # typed, lazily-read server env
lib/services/
  connectionService.ts  tokenVault.ts  configurationService.ts
  discoveryService.ts  extractionJobRunner.ts  rateLimiter.ts
  snapshotService.ts  qualityAssessor.ts  evidenceRetentionService.ts
  pseudonymService.ts
lib/validators/diagnostics.ts     # Zod v4 schemas
lib/api/diagnosticsGuard.ts       # withDiagnosticsFlag, tenant 404 helper
tests/fixtures/diagnostics/<scenario>/  # golden fixtures
```

### Feature flag

`lib/diagnostics/flag.ts` mirrors `lib/featureFlags.ts`:

```ts
export function isDiagnosticsEnabled(): boolean {
  return process.env.NEXT_PUBLIC_DIAGNOSTICS_ENABLED === 'true';
}
export const DIAGNOSTICS_ENABLED = isDiagnosticsEnabled(); // client/UI only
```

- `withDiagnosticsFlag(handler)` in `lib/api/diagnosticsGuard.ts` wraps the outermost handler, so it runs before `withAuth`, Zod and any DB access, and returns `notFoundError('Resource not found')` (R1.2). It is composed as `withDiagnosticsFlag(withAuth(...))`.
- `app/admin/diagnostics/layout.tsx` calls `notFound()` from `next/navigation` when `isDiagnosticsEnabled()` is false and sets `export const dynamic = 'force-dynamic'` so the check is evaluated per request, not frozen at build (R1.6, R1.8).
- The admin dashboard and help pages render the navigation entry only when `DIAGNOSTICS_ENABLED` is true (R1.3).
- `runDiagnosticsCronSteps` checks the flag first and does nothing when it is off (R1.4). The existing purge in the same handler is unaffected by the flag.

### Request flow for a refresh

```mermaid
sequenceDiagram
  participant V as Evidence_View
  participant R as API route
  participant S as snapshotService
  participant J as extractionJobRunner
  participant L as rateLimiter
  participant A as jiraAdapter
  participant DB as Postgres

  V->>R: POST /connection-scopes/:id/refresh {iterationId, asOf?, repull?}
  R->>S: requestRefresh()
  S->>DB: resolve As_Of_Time, idempotency key; INSERT job ON CONFLICT DO NOTHING
  S-->>V: {jobId} or {snapshotId} (< 2 s, no source request)
  loop until terminal state
    V->>R: POST /jobs/:id/step
    R->>J: step(jobId, tenantKey)
    J->>DB: claim lease (conditional UPDATE … RETURNING)
    loop until step budget elapsed or phase done
      J->>L: acquire(tenant, site)
      L->>DB: atomic budget upsert
      J->>A: fetch next page
      A-->>J: page + cursor
      J->>DB: Page_Ledger entry + RawPayload (same tx)
    end
    J->>DB: release lease, save progress
    J-->>V: {state, phase, pagesCompleted, itemsRetrieved, resumeAt, requestCounts}
  end
  J->>S: NORMALIZE → CALCULATE → PUBLISH (from stored payloads)
  S->>DB: staged writes, then publish tx (status, frozen, audit)
```

## Components and Interfaces

### Connector_Port and capability model

`lib/diagnostics/connectors/port.ts` (connector-neutral; no Jira words):

```ts
export type Capability =
  | 'ITERATIONS' | 'STAGE_HISTORY' | 'ITERATION_HISTORY' | 'BLOCKING_HISTORY'
  | 'UPDATED_TIMESTAMP' | 'STABLE_ITEM_LINK' | 'USER_CONTEXT';
export const ALL_CAPABILITIES: readonly Capability[] = [/* the 7, fixed order */];

export type SupportLevel = 'supported' | 'partial' | 'unsupported';
export interface CapabilityEntry { capability: Capability; level: SupportLevel; reason?: string; }
export interface CapabilityReport {
  entries: CapabilityEntry[];          // exactly one per capability (R5.3)
  requestCostNote?: string;            // e.g. "1 request per work item for history" (R5.4)
}

export type HealthStatus = 'healthy' | 'degraded' | 'reauthorization_required' | 'unreachable';
export interface HealthResult { status: HealthStatus; remediation: string; checkedAt: string; }

export interface PageRequest { sequenceKey: string; cursor: string | null; }
export interface Page<T> {
  items: T[];
  nextCursor: string | null;           // null = last page
  httpStatus: number;
  rawPayload: unknown;                 // stored verbatim in RawPayload
  rateHeaders?: RateHeaders;
}

export interface ScopeSummary { id: string; name: string; }
export interface IterationSummary {
  id: string; name: string; state: 'future' | 'active' | 'closed';
  startTime?: string; endTime?: string; completionTime?: string; goal?: string; // UTC ISO, omitted when absent
  scopeId: string;
}
export interface ResolvedFields { iterationFieldId: string | null; blockingFieldId: string | null; }
export interface SourceBoardConfig {
  columns: { name: string; statusIds: string[] }[];
  statuses: { id: string; name: string; category: 'todo' | 'in_progress' | 'done' }[];
  scopeFilter: { id: string | null; query: string | null };
}

export interface WorkItemQuery {
  kind: 'iteration_members' | 'supplementary' | 'by_ids';
  iterationId?: string; updatedSince?: string; ids?: string[];
}
export interface HistoryRequest { itemIds: string[]; fieldIds: string[]; mode: 'bulk' | 'per_item'; }

export interface ConnectorContext {
  connectionId: string; tenantKey: string;
  credentials: DecryptedCredentials;   // never logged
  fields: ResolvedFields;
}

export interface ConnectorPort {
  readonly connectorVersion: string;
  authorize(input: AuthorizeInput): Promise<AuthorizeResult>;            // builds URL / exchanges code
  health_check(ctx: ConnectorContext): Promise<HealthResult>;
  describe_capabilities(ctx: ConnectorContext): Promise<CapabilityReport>;
  list_scopes(ctx: ConnectorContext, req: PageRequest): Promise<Page<ScopeSummary>>;
  list_iterations(ctx: ConnectorContext, scopeId: string, req: PageRequest): Promise<Page<IterationSummary>>;
  get_iteration(ctx: ConnectorContext, iterationId: string): Promise<IterationSummary>;
  resolve_fields(ctx: ConnectorContext): Promise<ResolvedFields>;
  get_scope_config(ctx: ConnectorContext, scopeId: string): Promise<SourceBoardConfig>;
  fetch_work_items(ctx: ConnectorContext, scopeId: string, q: WorkItemQuery, req: PageRequest): Promise<Page<SourceItem>>;
  fetch_flow_events(ctx: ConnectorContext, h: HistoryRequest, req: PageRequest): Promise<Page<SourceHistory>>;
  get_source_link(ctx: ConnectorContext, itemKey: string): string | null;
}
```

`resolve_fields` and `get_scope_config` are additions to the nine operations named in the glossary. They are needed for R7.5 and R28.1 and are still connector-neutral. `SourceItem` and `SourceHistory` are the neutral `SourceRecord` shapes produced by `mapJiraPayload.ts`; they carry the raw payload alongside so the Page_Ledger can store it.

The port only exposes read operations. The Jira http client has an allow-list of HTTP method + path patterns (below) and throws before sending anything else, which enforces R4.8 for API-token mode as well as OAuth.

### Jira_Adapter endpoint usage

Base URL: OAuth → `https://api.atlassian.com/ex/jira/{cloudId}`; API-token → `https://{site}.atlassian.net` with Basic auth.

| Operation | Endpoint | Pagination | Notes |
|-----------|----------|-----------|-------|
| Authorize | `GET https://auth.atlassian.com/authorize`, `POST https://auth.atlassian.com/oauth/token`, `GET https://api.atlassian.com/oauth/token/accessible-resources` | n/a | `audience=api.atlassian.com`, `response_type=code`, `prompt=consent` |
| health_check | `GET /rest/api/3/myself` (10 s timeout) | n/a | Status derivation per R5.2 |
| list_scopes | `GET /rest/agile/1.0/board` | `startAt`/`isLast` | Sorted by name in service |
| list_iterations | `GET /rest/agile/1.0/board/{boardId}/sprint` | `startAt`/`isLast` until `isLast=true` (R7.3) | `completeDate` → `completionTime` |
| get_iteration | `GET /rest/agile/1.0/sprint/{sprintId}` | n/a | |
| resolve_fields | `GET /rest/api/3/field` | none | Sprint: `schema.custom = "com.pyxis.greenhopper.jira:gh-sprint"`; Flagged: `schema.custom = "com.atlassian.jira.plugin.system.customfieldtypes:multicheckboxes"` **and** custom key/option match for Flagged. Exactly one match or unresolved (R7.5). The exact Flagged discriminator must be validated on the prototype site |
| get_scope_config | `GET /rest/agile/1.0/board/{boardId}/configuration`, `GET /rest/api/3/status` | none | Columns + status IDs; status categories; board filter ID. Board configuration needs `read:board-scope.admin:jira-software` and `read:project:jira`; on a missing-scope failure, columns are omitted and statuses kept (R2.15) |
| fetch_work_items (members) | `POST /rest/api/3/search/jql` | `nextPageToken` until absent (R10.1) | JQL `"<sprintFieldClause>" = <iterationId>`, no other restriction (R8.1). `fields` limited to summary, issuetype, status, created, updated, resolutiondate, assignee, project, sprint field, flagged field |
| fetch_work_items (supplementary) | `POST /rest/api/3/search/jql` | `nextPageToken` | See "Supplementary discovery pass" |
| fetch_work_items (by_ids) | `POST /rest/api/3/search/jql` with `id in (...)` | `nextPageToken` | R14.7 recheck; a single-item `GET /rest/api/3/issue/{id}` is used when the JQL returns nothing, to observe 404/403 per item |
| fetch_flow_events (bulk) | `POST /rest/api/3/changelog/bulkfetch` | `nextPageToken` until absent (R10.3) | Body: `issueIdsOrKeys` (batch 250–500, default 500), `fieldIds` [status, sprint field, flagged field, assignee] |
| fetch_flow_events (fallback) | `GET /rest/api/3/issue/{key}/changelog` | `startAt`/`isLast` | Used on 404/403 from bulk or failed bulk batch (R10.4) |

`expand=changelog` never appears: the http client rejects any URL or body containing `expand` with `changelog` (R10.5), and a contract test asserts it.

Assignee is requested in `fieldIds` because R13.2 makes it a relevant field for `field_update` Flow_Events.

### Supplementary discovery pass (Open Question 1 resolved)

Recommendation: do not depend on `sprint WAS <id>`. Atlassian documents `WAS` for a fixed set of fields (status, assignee, priority, reporter, resolution, fix version), and it is not reliably supported for the Sprint field.

The pass:

1. From `get_scope_config`, take the board's filter ID.
2. Query `POST /rest/api/3/search/jql` with `filter = <boardFilterId> AND updated >= "<date>"`, where `<date>` is the Iteration start date minus one day, formatted `yyyy-MM-dd`. JQL dates are interpreted in the Jira user's timezone, so the one-day margin avoids missing items; the exact boundary is then applied in code. Paginate with `nextPageToken`.
3. Drop IDs already found by the members query (R8.9 dedupe by source ID).
4. Bulk-fetch changelogs for the Sprint field only (and status/flagged/assignee, since the item may be kept) for the remaining candidates.
5. Keep only candidates whose Sprint `iteration_change` history references the Iteration ID in a from- or to-list. Their full history is then already retrieved.

Cost: one search page per ~100 candidates plus one bulk changelog request per 500 candidates (more if the changelog paginates). For a board with heavy traffic this can be much larger than the sprint itself. A cap `DIAGNOSTICS_SUPPLEMENTARY_MAX_ITEMS` (default 2,000 candidates) bounds it. If the cap is reached, the pass stops, a `SUPPLEMENTARY_CAP_REACHED` Quality_Issue is raised (severity `warning`, affected Capability ITERATION_HISTORY), ITERATION_HISTORY is marked partial for the Snapshot and the Quality_State cannot be `complete` (R8.10).

The pass runs only if the Capability report confirms a board filter is readable. If `filter = <id>` is rejected, it falls back to `project in (<projects from board config>) AND updated >= …`. The exact JQL must be validated against the live site during the API-token prototype (board 919) before OAuth rollout.

### Capability derivation (Jira_Adapter)

| Capability | supported when | partial when | unsupported when |
|-----------|----------------|--------------|------------------|
| ITERATIONS | Sprint field resolved, board is scrum | — | Sprint field unresolved (R7.6) |
| STAGE_HISTORY | bulk changelog allowed | per-item fallback only (R5.4) | changelog scopes missing |
| ITERATION_HISTORY | Sprint field resolved + bulk changelog | per-item fallback, supplementary pass capped/failed | Sprint field unresolved |
| BLOCKING_HISTORY | Flagged field resolved + changelog | Flagged unresolved → blocked-status only (R7.7); per-item fallback | changelog scopes missing and no blocked statuses |
| UPDATED_TIMESTAMP | `updated` field readable | — | field not returned |
| STABLE_ITEM_LINK | site URL known | — | site URL unknown |
| USER_CONTEXT | `read:jira-user` (or API-token) granted | assignee readable but display names hidden | scope missing |

Missing scopes produce `unsupported` with the scope name as reason (R2.6).

### Services

All follow the existing pattern: `export interface XService`, `export function createXService(deps)`, `export const xService = createXService()`; exported from `lib/services/index.ts`. Every mutation runs in `prisma.$transaction` together with `auditLogger.log(entry, tx)`; if the audit insert throws, the transaction rolls back (R2.10, R6.10, R32.7).

```ts
interface ConnectionService {
  startOAuth(userId: string): Promise<{ redirectUrl: string }>;
  handleCallback(userId: string, q: { state?: string; code?: string; error?: string }): Promise<CallbackResult>;
  selectSite(userId: string, pendingId: string, siteId: string): Promise<ConnectionDTO>;
  createApiTokenConnection(userId: string): Promise<ConnectionDTO>;
  list(userId: string): Promise<ConnectionDTO[]>;
  get(userId: string, id: string): Promise<ConnectionDTO>;              // NotFound on tenant mismatch
  healthCheck(userId: string, id: string): Promise<HealthDTO>;
  revoke(userId: string, id: string): Promise<void>;
  getContext(tenantKey: string, id: string): Promise<ConnectorContext>; // refreshes token ≤60 s before expiry
}

interface TokenVault {
  encrypt(plaintext: string): Encrypted;      // { keyId, iv, ciphertext, tag } base64url
  decrypt(enc: Encrypted): string;            // throws VaultDecryptError, never partial output
  assertConfigured(): void;                   // throws VaultConfigError (no key material in message)
}

interface ConfigurationService {
  current(userId: string, scopeId: string): Promise<TeamConfigurationDTO>;
  versions(userId: string, scopeId: string): Promise<TeamConfigurationVersionSummary[]>;
  save(userId: string, scopeId: string, baseVersion: number, input: TeamConfigurationInput): Promise<TeamConfigurationDTO>;
  linkScope(userId: string, input: { connectionId: string; scopeId: string; teamId: string }): Promise<ConnectionScopeDTO>;
  unlinkScope(userId: string, connectionScopeId: string): Promise<void>;
}

interface DiscoveryService {
  listScopes(userId: string, connectionId: string): Promise<ScopeSummary[]>;
  listIterations(userId: string, connectionScopeId: string): Promise<IterationSummary[]>;
  proposeMapping(userId: string, connectionScopeId: string): Promise<MappingProposal>;
}

interface ExtractionJobRunner {
  step(tenantKey: string, jobId: string, opts?: { invocationId?: string }): Promise<JobProgressDTO>;
  sweep(now: Date): Promise<SweepResult>;     // cron: one step per eligible job
  cancel(userId: string, jobId: string): Promise<JobProgressDTO>;
  get(userId: string, jobId: string): Promise<JobProgressDTO>;
}

interface RateLimiter {
  acquire(key: { tenantKey: string; siteId: string }): Promise<{ ok: true } | { ok: false; resumeAt: Date; reason: WaitReason }>;
  recordResponse(key: { tenantKey: string; siteId: string; connectionId: string }, status: number, headers: Headers, receivedAt: Date): Promise<RetryDecision>;
}

interface SnapshotService {
  requestRefresh(userId: string, input: RefreshInput): Promise<{ jobId: string } | { snapshotId: string }>;
  buildAndStage(jobId: string): Promise<void>;     // NORMALIZE + CALCULATE (pure core)
  publish(jobId: string): Promise<string>;         // atomic flip
  list(userId: string, connectionScopeId: string): Promise<SnapshotSummaryDTO[]>; // with derived gaps (R28.7)
  get(userId: string, snapshotId: string): Promise<SnapshotDetailDTO>;           // MANUAL derived (R28.8)
  itemDetail(userId: string, snapshotId: string, workItemId: string): Promise<ItemDetailDTO>; // assignee only for owner
  annotate(userId: string, snapshotId: string, text: string): Promise<AnnotationDTO>;
}

interface QualityAssessor {
  assess(input: QualityInput): QualityResult;   // thin wrapper over core/qualityState + completeness
}

interface EvidenceRetentionService {
  purge(runStart: Date): Promise<EvidencePurgeResult>;
}
```

### Pure core interfaces

```ts
// core/types.ts
export type Stage = 'not_started' | 'active' | 'testing' | 'blocked' | 'terminal' | 'unmapped';
export type Tri<T> = { known: true; value: T } | { known: false; reason: UnknownReason };
export type FlowEventType = 'status_change' | 'iteration_change' | 'blocking_change' | 'field_update';

export interface WorkItem {
  sourceId: string; key: string; type: string; title: string;
  currentStatusId: string; currentStage: Stage;
  createdAt: Instant; updatedAt: Instant | null; resolvedAt: Instant | null;
  currentIterationIds: string[]; currentBlocked: boolean;
  projectId: string; sourceLink: string | null;
  assignee: PersonContext | null;
}
export interface FlowEvent {
  id: string;                     // sha256(sourceId|entryId|position) hex, first 32 chars
  workItemId: string; type: FlowEventType;
  at: Instant; entryId: string; position: number;
  from: string | null; to: string | null;
  fromStage?: Stage; toStage?: Stage;            // status_change
  added?: string[]; removed?: string[];          // iteration_change, sorted asc
  blocked?: boolean;                             // blocking_change
  actor: PersonContext | null;
}
export interface Instant { utcMs: number; sourceOffset: string; } // "+02:00"
export interface PersonContext { ref: string; displayName: string; } // never used by core logic

export interface EvidenceInput {
  items: WorkItem[]; events: FlowEvent[]; history: Record<string, HistoryState>;
  reasonCodes: Record<string, ReasonCode>;
  iteration: IterationSummary; earlierIterations: IterationSummary[];
  asOf: number; config: TeamConfiguration; capabilities: CapabilityReport;
  thresholds: ResolvedThreshold[]; ruleSet: RuleSet;
}
export function evaluateEvidence(input: EvidenceInput): EvidenceOutput; // measures, observations, per-item results
```

`evaluateEvidence` is the single entry point used by both publication and the reproducibility check (R27.10). `PersonContext` is carried through for display only; `evaluateEvidence` strips it before any computation (see "Assignee privacy").

### Token vault (R3)

- Algorithm: AES-256-GCM via `node:crypto`, 96-bit random IV per encryption, 128-bit tag. Additional authenticated data = `keyId` bytes, so tampering with the key ID also fails authentication (R3.5).
- Stored form: `{ v: 1, kid, iv, ct, tag }` (base64url) in a `Json` column; never plaintext.
- Env (server-only, never `NEXT_PUBLIC_`):
  - `DIAGNOSTICS_VAULT_KEYS` — comma-separated `kid:base64key` pairs, each key exactly 32 bytes after decoding.
  - `DIAGNOSTICS_VAULT_ACTIVE_KID` — key ID used for new encryptions.
- Validation: missing/empty variable, an active kid that is absent, or any key not decoding to 32 bytes → `VaultConfigError('DIAGNOSTICS_VAULT_KEYS is not configured correctly')`; encrypt and decrypt both refuse (R3.2).
- Decrypt looks up exactly the stored kid; unknown kid → `VaultDecryptError` with no fallback (R3.8, R3.9).
- Rotation: add the new key to `DIAGNOSTICS_VAULT_KEYS`, switch `DIAGNOSTICS_VAULT_ACTIVE_KID`, redeploy. Credentials are re-encrypted with the active key on their next token refresh. An old key is removed only after a dev-run query shows no rows with that kid.
- On `VaultDecryptError` the connectionService sets `reauthorization_required`, logs `CONNECTION_CREDENTIALS_UNREADABLE` with IDs only, and sends no request (R3.6).

### OAuth flow (R2)

| Step | Route | Behaviour |
|------|-------|-----------|
| Start | `GET /api/diagnostics/oauth/start` (withAuth) | Create `OAuthState` row: `stateHash = sha256(state)`, `userId`, `expiresAt = now + 10 min`. `state` = 32 random bytes base64url (256 bits ≥ 128, R2.3). Also set an `HttpOnly; Secure; SameSite=Lax` cookie `sp_diag_oauth` holding a second random nonce whose hash is stored on the row, binding the state to the browser session as well as the user. Redirect to Atlassian with the allow-listed scopes |
| Callback | `GET /api/diagnostics/oauth/callback` (withAuth) | Single conditional `UPDATE "OAuthState" SET "usedAt"=now() WHERE "stateHash"=$1 AND "userId"=$2 AND "usedAt" IS NULL AND "expiresAt">now() AND "nonceHash"=$3 RETURNING id`. Zero rows → reject + `OAUTH_CALLBACK_REJECTED` audit (no state value). `error` param, code-exchange failure or zero sites → `OAUTH_CALLBACK_FAILED` with reason enum (R2.11) |
| Single site | callback | Upsert Connection by (`tenantKey`, `siteId`, not revoked) → update credentials/scopes/status (R2.5) |
| Many sites | callback → `POST /api/diagnostics/oauth/select-site` | Callback stores the encrypted tokens and site list on the `OAuthState` row (`pendingCredential`, expires with the row) and redirects to a site picker. Selection creates exactly one Connection (R2.12) |

Unauthenticated start/callback is rejected by `withAuth` before any state or exchange (R2.13).

Scope_Allow_List (owner-confirmed, R2.1), server-side constant `JIRA_OAUTH_SCOPES`:

| Scope | Needed by |
|-------|-----------|
| `offline_access` | refresh tokens (R2.7) |
| `read:jira-work` | `/rest/api/3/search/jql`, `/rest/api/3/changelog/bulkfetch`, `/rest/api/3/issue/{key}/changelog`, `/rest/api/3/issue/{id}`, `/rest/api/3/field`, `/rest/api/3/status` |
| `read:jira-user` | `/rest/api/3/myself`, assignee and actor display names (USER_CONTEXT) |
| `read:board-scope:jira-software` | `/rest/agile/1.0/board` |
| `read:sprint:jira-software` | `/rest/agile/1.0/board/{boardId}/sprint`, `/rest/agile/1.0/sprint/{sprintId}` |
| `read:board-scope.admin:jira-software` | `/rest/agile/1.0/board/{boardId}/configuration` (read-only despite the name) |
| `read:project:jira` | `/rest/agile/1.0/board/{boardId}/configuration` |

`read:issue-details:jira` and `read:jql:jira` are not requested: no endpoint in the Jira_Adapter table needs them, because the classic `read:jira-work` scope covers search, changelog, field and status reads.

Scope guard (R2.2, R2.14), `isAllowedScope(scope)`, used by `assertReadOnlyScopes(scopes)` at module load, before building every authorization URL and in unit tests. A scope is accepted only if all of these hold:

1. it is in `JIRA_OAUTH_SCOPES`;
2. it does not start with `write:`, `delete:` or `manage:`;
3. it does not contain `admin`, unless it is exactly `read:board-scope.admin:jira-software`.

Rule 1 alone would be enough; rules 2 and 3 are kept as a second line of defence so a bad edit to the allow-list fails at module load and in CI.

Board-config fallback (R2.15): if `/board/{boardId}/configuration` returns 401 or 403 because a scope is missing, the Jira_Adapter captures the Configuration_Snapshot with `board.columns = null`, still captures `/rest/api/3/status` with each status ID's category, and the Quality_Assessor raises `BOARD_CONFIG_UNAVAILABLE` (severity `warning`) naming the missing scope (from the granted-scope list, else both board-config scopes) and stating that board column data is unavailable. The mapping proposal (R6.7) then uses categories only, and the continuity column comparison (R28.4) treats a `null` column set as "not compared" and records that in `continuityDetail`.

Risk to verify in the OAuth test: there are reports of HTTP 401 "scope does not match" on agile endpoints when classic (`read:jira-work`) and granular (`read:board-scope:jira-software` etc.) scopes are mixed in one authorization. The OAuth test must call every endpoint in the Jira_Adapter table with a token from this allow-list. If the mix fails, the fix is a reviewed change to the allow-list (R2.1 permits read scopes added in code review), not a guard bypass.

Env (server-only): `JIRA_OAUTH_CLIENT_ID`, `JIRA_OAUTH_CLIENT_SECRET`, `JIRA_OAUTH_REDIRECT_URI`.

### API-token prototype mode (R4)

Env (server-only, names only in committed files; values only in `.env.local`):

- `DIAGNOSTICS_API_TOKEN_MODE` — enabled only when exactly `"true"`
- `DIAGNOSTICS_JIRA_SITE_URL` — must parse as `https://<name>.atlassian.net`
- `DIAGNOSTICS_JIRA_EMAIL`
- `DIAGNOSTICS_JIRA_API_TOKEN`

All read at request time. The Connection row has `authType = 'api_token'` and stores the token encrypted like OAuth tokens. While mode is disabled, creation is rejected and the job claim query excludes `authType = 'api_token'` connections (R4.4). The UI renders a visible `prototype` label with `aria-label` text included in the accessible name (R4.3).

### Rate_Limiter (R12, Open Question 2 resolved)

Defaults, all overridable by env and validated at startup:

| Setting | Env | Default |
|--------|-----|---------|
| Per-tenant hourly budget | `DIAGNOSTICS_RATE_TENANT_PER_HOUR` | 2,000 requests |
| Per-tenant per-second budget | `DIAGNOSTICS_RATE_TENANT_PER_SECOND` | 5 requests |
| App-wide reserve | `DIAGNOSTICS_RATE_APP_RESERVE_FRACTION` | 0.20 of the last reported hourly quota |
| Backoff base / max / attempts | `DIAGNOSTICS_BACKOFF_BASE_MS` / `_MAX_MS` / `_MAX_ATTEMPTS` | 1,000 ms / 60,000 ms / 5 |

The owner confirmed these defaults; they stay env-overridable and are tuned from the per-job request counters below. Rationale: a 100-item sprint needs roughly 10–30 requests with bulk changelog, a few hundred with per-item fallback, so 2,000/hour lets several refreshes run per tenant while bounding one tenant's share. Five per second stays well under Jira's burst limits. Atlassian moved app quotas to an hourly points-based model with separate burst limits; points per request vary by endpoint, so the budget counts requests and the reserve uses the remaining quota the source reports in its headers.

Atomic budget acquisition (one SQL statement per window, both inside one transaction; if the second returns no row the transaction rolls back):

```sql
INSERT INTO "RateBudget" ("key", "windowStart", "used", "limit")
VALUES ($key, $windowStart, 1, $limit)
ON CONFLICT ("key") DO UPDATE
  SET "used" = CASE WHEN "RateBudget"."windowStart" = EXCLUDED."windowStart"
                    THEN "RateBudget"."used" + 1 ELSE 1 END,
      "windowStart" = EXCLUDED."windowStart",
      "limit" = EXCLUDED."limit"
  WHERE "RateBudget"."windowStart" <> EXCLUDED."windowStart"
     OR "RateBudget"."used" < EXCLUDED."limit"
RETURNING "used";
```

Keys: `tenant:{tenantKey}:h` (window = start of UTC hour), `tenant:{tenantKey}:s` (window = epoch second). Postgres row locks on the conflicting row serialise concurrent increments, so two invocations cannot both pass the last unit (R12.11). No session state is needed, which matters behind Supabase's transaction pooler.

Before every request the limiter also checks:

- `RateGate` row for (`tenantKey`, `siteId`): `resumeAt > now()` → wait (R12.1). `Retry-After` writes `resumeAt = receivedAt + parsed` with `GREATEST` so the gate only moves forward.
- `AppQuota` singleton row: if `remaining < reserveFraction × limit` and `resetAt > now()`, wait until `resetAt`, or the start of the next hour if no reset was reported (R12.12).

Response handling:

| Response | Action |
|---------|--------|
| 429/503 with valid `Retry-After` (seconds or HTTP date) | persist gate; job → `waiting_rate_limit` with `resumeAt` |
| 429/5xx without/invalid `Retry-After` | retry after `backoffDelay(attempt)`; if delay exceeds remaining step budget, persist `resumeAt` and end the step |
| attempts exhausted | page `failed` with final status and attempt count (R12.10) |
| 401, or 403 on a non-item request | no retry; job paused (`waiting_rate_limit` with reason `AUTH`); health check runs (R12.7) |
| 403 on item-scoped request | no retry, no health check; item `EXCLUDED_PERMISSION` subject to R14.3 |
| `X-RateLimit-Remaining`, `X-RateLimit-Reset`, `Retry-After`, `RateLimit-Reason` headers | stored in `AppQuota` and on the Connection (`rateSnapshot` JSON) with header names allow-listed; no auth headers (R12.9) |

Per-job request counters (R12.13): every request the http client actually sends, including retries, increments one row in `ExtractionJobRequestCount` keyed by (`jobId`, `endpoint`) with a single `INSERT … ON CONFLICT ("jobId","endpoint") DO UPDATE SET "count" = "count" + 1`. `endpoint` is the logical name from the endpoint table (`search_jql`, `changelog_bulk`, `changelog_item`, `issue_get`, `board_list`, `sprint_list`, `sprint_get`, `board_config`, `status_list`, `field_list`, `myself`); no URL, query, cursor or ID is stored. Requests refused by the limiter before sending are not counted. When the job reaches `completed`, `failed` or `cancelled`, the runner copies the rows into `ExtractionJob.requestCounts` (`{ total, byEndpoint }`) in the same transaction as the state change, so the record is fixed with the terminal state. `JobProgressDTO` carries the live counts, and the job progress screen shows them as a small table (endpoint, requests) plus the total, so the budget defaults can be tuned from real runs.

`core/backoff.ts`: `backoffDelay(attempt, baseMs, maxMs, rand: () => number) = floor(rand() * min(maxMs, baseMs * 2 ** attempt))` (full jitter). `rand` is injected so the property test can pass arbitrary values in [0,1).

### Extraction job model (R11)

```mermaid
stateDiagram-v2
  [*] --> queued
  queued --> running: first claim
  running --> running: step returns, more work
  running --> waiting_rate_limit: Retry-After / budget / backoff / auth pause
  waiting_rate_limit --> running: claim after resumeAt
  queued --> cancelled
  running --> cancelled
  waiting_rate_limit --> cancelled
  running --> completed: PUBLISH succeeded
  running --> failed: JOB_TIMEOUT / JOB_ATTEMPTS_EXHAUSTED / PUBLISH_PRECONDITION_* / INVALID_CONFIG
  waiting_rate_limit --> failed: JOB_TIMEOUT
  completed --> [*]
  failed --> [*]
  cancelled --> [*]
```

`waiting_rate_limit` is a refinement of "running with a rate-limit resume time" in R11.6/R11.8; it is non-terminal and claimable once `resumeAt <= now()`. `rateWaitMs` accumulates so timeouts exclude waiting time (R11.11).

Phases, stored on the job with a phase cursor:

| Phase | Work | Source requests |
|------|------|-----------------|
| DISCOVER | get_iteration, list earlier iterations of the Scope, get_scope_config (Configuration_Snapshot), verify fields, capability report | yes |
| SEARCH | members JQL pages | yes |
| SUPPLEMENTARY | board-filter pass + Sprint changelog filter; R14.7 by-ID recheck of items from the previous published Snapshot | yes |
| HISTORY | bulk changelog batches (cursor pages), per-item fallback for failed/forbidden batches | yes |
| NORMALIZE | build Work_Items/Flow_Events from stored payloads (pure) | no |
| CALCULATE | evaluateEvidence + quality; stage records under `status='staged'` | no |
| PUBLISH | precondition checks + atomic publish transaction | no |

Page plan and ledger: each page has a deterministic `sequenceKey` (`search`, `supp`, `recheck:{id}`, `hist:bulk:{batchNo}`, `hist:item:{sourceId}`) and `pageIndex`. Batches are built from the sorted ID list so a replay builds the same batches. A ledger row is inserted as `pending` before the request, then updated to `completed`/`failed` with the payload in the same transaction (R10.6, R11.3). Resume picks the first non-completed entry in (`phaseOrder`, `sequenceKey`, `pageIndex`) order and never re-requests a completed page (R11.5). Cursor loops: before requesting with cursor C, check whether C was already a request cursor in the same `sequenceKey`; if so, mark `failed` with `CURSOR_LOOP` (R10.9).

Lease claim:

```sql
UPDATE "ExtractionJob"
SET "leaseOwner" = $invocationId,
    "leaseExpiresAt" = now() + make_interval(secs => $leaseSeconds),
    "state" = CASE WHEN "state" = 'queued' THEN 'running' ELSE "state" END,
    "stepAttempts" = CASE WHEN "progressMarker" = "lastClaimMarker" THEN "stepAttempts" + 1 ELSE 1 END,
    "lastClaimMarker" = "progressMarker"
WHERE "id" = $jobId AND "tenantKey" = $tenantKey
  AND "state" IN ('queued','running','waiting_rate_limit')
  AND ("leaseExpiresAt" IS NULL OR "leaseExpiresAt" < now())
  AND ("resumeAt" IS NULL OR "resumeAt" <= now())
RETURNING *;
```

Zero rows → return current progress without processing (R11.4). Tenant mismatch and non-existence both produce the same 404 (R11.7), because the tenant filter is in the `WHERE` and a follow-up read also filters by tenant. `progressMarker` is the count of completed ledger entries plus phase index; when `stepAttempts > DIAGNOSTICS_JOB_MAX_STEP_ATTEMPTS` (default 5) the job fails with `JOB_ATTEMPTS_EXHAUSTED`. Before each page and at claim, `now - createdAt - rateWaitMs > DIAGNOSTICS_JOB_MAX_MINUTES` (default 30) → `JOB_TIMEOUT`.

Step budget: `DIAGNOSTICS_STEP_BUDGET_SECONDS` (default 45), `DIAGNOSTICS_LEASE_SECONDS` (default 90), `DIAGNOSTICS_FUNCTION_MAX_SECONDS` (default 60, mirrors `export const maxDuration = 60` on the step and cron routes). `lib/diagnostics/env.ts` validates `stepBudget <= functionMax - 10` and `lease > stepBudget` on first use and throws a configuration error otherwise (R11.2).

Cancellation: `cancel` sets `cancelRequestedAt` and, if no unexpired lease is held, sets `state='cancelled'` immediately. A running step checks `cancelRequestedAt` before each page and sets `cancelled` on exit. Claims never succeed on terminal states (R11.12). Revoking a Connection cancels its non-terminal jobs in the same transaction (R2.9).

Browser step loop (R11.6, R29.3): the progress page calls `POST /jobs/:id/step`; on return it schedules the next call after 250 ms, or at `resumeAt` if waiting; it stops on terminal states. A separate 1-second timer counts down the visible wait (R12.6). The response carries phase, pages completed, items retrieved and `resumeAt`; the UI updates at least every 5 seconds even while a step is in flight by polling `GET /jobs/:id` every 3 s.

Cron sweep (R11.8): the cron `GET` calls `extractionJobRunner.sweep(now)`, which selects up to `DIAGNOSTICS_SWEEP_MAX_JOBS` (default 3) eligible jobs and runs one step each within the function limit. Because the cron only fires daily, a job whose browser tab was closed resumes on the next visit to its progress page or at the next 02:00 UTC run; with the 30-minute timeout most such jobs will be failed as `JOB_TIMEOUT` by the sweep. The progress page says so.

Idempotency and revisions (R27.7–9): `idempotencyHash = sha256(tenantKey|connectionId|scopeId|iterationId|asOfIso|configVersion|ruleSetVersion)`. A partial unique index `ExtractionJob(idempotencyHash) WHERE state IN ('queued','running','waiting_rate_limit')` (raw SQL in the migration) plus `INSERT … ON CONFLICT DO NOTHING` then `SELECT` guarantees one open job per key under concurrency. If a published Snapshot exists for the hash and `repull` is false, the highest revision is returned. `repull=true` creates a new job; `revision = max(revision for hash) + 1` is assigned at publish under the unique constraint (`idempotencyHash`, `revision`), retried once on conflict.

### Snapshot build and atomic publication (R27)

1. CALCULATE writes the `EvidenceSnapshot` row with `status='staged'`, `frozen=false`, then child rows in batches (`createMany`), all keyed by `snapshotId`. Staged rows are invisible because every read filters `status='published'`.
2. PUBLISH checks preconditions (R27.1): no `pending` ledger rows; Completeness_Record reconciles and equals staged distinct Work_Item count; every Measure/Observation/Quality_Issue reference resolves within the snapshot (checked in memory from the staged evidence output, then a count query). Failure → job `failed` with `PUBLISH_PRECONDITION_LEDGER | _COMPLETENESS | _REFERENCES` (R27.11).
3. Publish transaction: `UPDATE "EvidenceSnapshot" SET status='published', frozen=true, "publishedAt"=now(), revision=$r WHERE id=$id AND status='staged'` (zero rows → already published, return existing id so retries publish at most one, R27.12), audit `EVIDENCE_SNAPSHOT_PUBLISHED`, job → `completed`. Any failure rolls back; the job stays in PUBLISH and is retryable.

Continuity_Flags are computed in CALCULATE from the Previous_Published_Snapshot (R28.10): same Connection_Scope, Iteration whose start time is the latest strictly earlier than this Iteration's start, highest published revision.

### Quality_Assessor

`core/qualityState.ts` and `core/completeness.ts` (pure); `qualityAssessor` gathers inputs from the ledger and capability report. See Algorithms.

### Pseudonymous account reference (R26.1)

`pseudonymService.ref(tenantKey, accountId)`:

```
tenantKey_k = HMAC-SHA256(DIAGNOSTICS_PSEUDONYM_KEY, "sp-diag-tenant:" + tenantKey)
ref         = "p_" + base64url(HMAC-SHA256(tenantKey_k, accountId))[0..22]
```

Stable per tenant, different across tenants, not reversible without the server key. `DIAGNOSTICS_PSEUDONYM_KEY` is server-only, 32 bytes. The Jira mapper computes the ref and drops `accountId`, `emailAddress` and `avatarUrls` before output (R26.2). The raw payload retains these fields until purged at the raw-payload window, because it must be stored verbatim for replay (R10.12); RawPayload is never returned by any API.

### Evidence_View screens (R29)

All under `app/admin/diagnostics`, server components fetch via services, client components for interaction. Styles in `components/diagnostics/diagnostics.css` using existing tokens (`var(--color-*)`, `var(--space-*)`, `var(--radius-*)`), WCAG AA.

| Screen | Content |
|--------|---------|
| Connections | List with status text, `prototype` label, connect (OAuth) / create API-token connection, revoke, health check; capability table with text support levels (R5.8) |
| Connection detail | Health result, remediation, capability report, scope picker → link to Team (TeamSelector reused) |
| Mapping | Proposed mapping table (status name as context, keyed by ID), set selectors, Stage ranks, timezone, holidays, thresholds with sources; field-level errors; conflict error with current version; source-unreachable banner with retry (R6.13) |
| Scope | Iteration list (multiple active shown separately), As_Of override, refresh / re-pull; snapshot list with gap markers |
| Job progress | Phase, pages, items, wait countdown, failure reason, source requests by endpoint with total (R12.13); `aria-live="polite"` region announces phase changes and final state (R29.9) |
| Snapshot detail | Quality_State → Completeness_Record (with reason-code counts and the DELETED_OR_MOVED note) → Quality_Issues → Continuity_Flags → banner → "Patterns that met a configured threshold" → Observations; `as_of_now` label; planned end/completion/As_Of/"closed early/late" (R9.10); expandable rows built on `<button aria-expanded>` with timeline and source links; "Unknown — reason" rendering helper (R29.8) |
| Preparation_View | Same as detail plus a per-item "Show assignee" button (owner only); revealed state kept in component state only, lost on reload/navigation (R26.5) |

## Data Models

All models are additive (R32.5). Every Evidence_Engine model has `tenantKey String` with an index, set to the owner's `userId` at creation and never updated (R32.2). Soft-deletable models have `isDeleted Boolean @default(false)`. Ids are `uuid()`. Times are `DateTime` (UTC, `@db.Timestamptz(3)` for millisecond precision).

```prisma
model DiagnosticsConnection {
  id               String   @id @default(uuid())
  tenantKey        String
  userId           String
  authType         String   // "oauth" | "api_token"
  siteId           String   // cloudId or normalized site host
  siteUrl          String
  siteName         String   @db.VarChar(255)
  status           String   // "active" | "reauthorization_required" | "revoked"
  credentials      Json?    // vault envelope(s); null after revocation
  tokenExpiresAt   DateTime? @db.Timestamptz(3)
  grantedScopes    String[]
  capabilityReport Json?
  capabilityCheckedAt DateTime? @db.Timestamptz(3)
  healthStatus     String?
  healthRemediation String?
  healthCheckedAt  DateTime? @db.Timestamptz(3)
  rateSnapshot     Json?
  isDeleted        Boolean  @default(false)
  revokedAt        DateTime? @db.Timestamptz(3)
  createdAt        DateTime @default(now())
  updatedAt        DateTime @updatedAt
  scopes           ConnectionScope[]
  jobs             ExtractionJob[]
  @@index([tenantKey])
  @@index([tenantKey, siteId])
}
// Partial unique (raw SQL): one non-revoked connection per (tenantKey, siteId).

model ConnectionScope {
  id           String   @id @default(uuid())
  tenantKey    String
  connectionId String
  scopeId      String   // source board ID
  scopeName    String   @db.VarChar(255)
  teamId       String
  isDeleted    Boolean  @default(false)
  createdAt    DateTime @default(now())
  updatedAt    DateTime @updatedAt
  connection   DiagnosticsConnection @relation(fields: [connectionId], references: [id])
  team         Team     @relation(fields: [teamId], references: [id])
  configs      TeamConfigurationVersion[]
  snapshots    EvidenceSnapshot[]
  @@index([tenantKey])
  @@index([teamId])
}
// Partial unique (raw SQL): (connectionId, scopeId) WHERE NOT isDeleted (R7.10).

model TeamConfigurationVersion {
  id                String   @id @default(uuid())
  tenantKey         String
  connectionScopeId String
  version           Int
  config            Json     // TeamConfiguration, validated by Zod on write and read
  isDeleted         Boolean  @default(false)
  createdBy         String
  createdAt         DateTime @default(now())
  connectionScope   ConnectionScope @relation(fields: [connectionScopeId], references: [id])
  @@unique([connectionScopeId, version])
  @@index([tenantKey])
}

model ExtractionJob {
  id                String   @id @default(uuid())
  tenantKey         String
  connectionId      String
  connectionScopeId String
  iterationId       String
  asOf              DateTime @db.Timestamptz(3)
  asOfMode          String   // "completion" | "completion_offset" | "planned_end" | "now" | "explicit"
  configVersion     Int
  ruleSetVersion    String
  idempotencyHash   String
  repull            Boolean  @default(false)
  state             String   // queued | running | waiting_rate_limit | completed | failed | cancelled
  phase             String   @default("DISCOVER")
  phaseCursor       Json?
  progressMarker    Int      @default(0)
  lastClaimMarker   Int      @default(-1)
  stepAttempts      Int      @default(0)
  leaseOwner        String?
  leaseExpiresAt    DateTime? @db.Timestamptz(3)
  resumeAt          DateTime? @db.Timestamptz(3)
  waitReason        String?
  rateWaitMs        Int      @default(0)
  pagesCompleted    Int      @default(0)
  itemsRetrieved    Int      @default(0)
  failureReason     String?
  cancelRequestedAt DateTime? @db.Timestamptz(3)
  requestCounts     Json?    // { total, byEndpoint: { [endpoint]: count } }, fixed at terminal state (R12.13)
  snapshotId        String?
  createdAt         DateTime @default(now()) @db.Timestamptz(3)
  updatedAt         DateTime @updatedAt
  finishedAt        DateTime? @db.Timestamptz(3)
  connection        DiagnosticsConnection @relation(fields: [connectionId], references: [id])
  pages             PageLedgerEntry[]
  requestCountRows  ExtractionJobRequestCount[]
  @@index([tenantKey])
  @@index([state, resumeAt])
  @@index([idempotencyHash])
}

model ExtractionJobRequestCount {
  jobId     String
  tenantKey String
  endpoint  String   // logical endpoint name only
  count     Int      @default(0)
  updatedAt DateTime @updatedAt
  job       ExtractionJob @relation(fields: [jobId], references: [id])
  @@id([jobId, endpoint])
  @@index([tenantKey])
}
// Partial unique (raw SQL): idempotencyHash WHERE state IN ('queued','running','waiting_rate_limit').

model PageLedgerEntry {
  id             String   @id @default(uuid())
  tenantKey      String
  jobId          String
  phase          String
  sequenceKey    String
  pageIndex      Int
  endpoint       String   // logical name, e.g. "search_jql", "changelog_bulk"
  itemSet        Json?    // sorted IDs for history batches
  requestCursor  String?
  responseCursor String?
  itemCount      Int      @default(0)
  httpStatus     Int?
  attempts       Int      @default(0)
  status         String   // pending | completed | failed
  failureCode    String?
  fetchedAt      DateTime? @db.Timestamptz(3)
  createdAt      DateTime @default(now())
  job            ExtractionJob @relation(fields: [jobId], references: [id])
  payload        RawPayload?
  @@unique([jobId, sequenceKey, pageIndex])
  @@index([tenantKey])
  @@index([jobId, status])
}

model RawPayload {
  id          String   @id @default(uuid())
  tenantKey   String
  ledgerId    String   @unique
  body        Json
  fetchedAt   DateTime @db.Timestamptz(3)
  ledger      PageLedgerEntry @relation(fields: [ledgerId], references: [id])
  @@index([fetchedAt])
  @@index([tenantKey])
}

model EvidenceSnapshot {
  id                 String   @id @default(uuid())
  tenantKey          String
  connectionScopeId  String
  jobId              String   @unique
  iterationId        String
  iterationStart     DateTime? @db.Timestamptz(3)
  iteration          Json     // IterationSummary incl. planned end, completion time
  idempotencyHash    String
  revision           Int?     // assigned at publish
  status             String   // staged | published
  frozen             Boolean  @default(false)
  asOf               DateTime @db.Timestamptz(3)
  asOfMode           String
  connectorVersion   String
  configVersion      Int
  config             Json     // full TeamConfiguration copy used
  schemaVersion      String
  ruleSet            Json     // { version, rules: {id: ruleVersion}, prohibitedTermsVersion }
  thresholds         Json     // ResolvedThreshold[] (R23.9)
  completeness       Json     // Completeness_Record
  qualityState       String
  capabilityReport   Json
  continuityFlags    String[]
  continuityDetail   Json     // differences, threshold drift, no-baseline marker
  measures           Json     // also in SnapshotMeasure rows; JSON copy for fast reads
  createdAt          DateTime @default(now()) @db.Timestamptz(3)
  publishedAt        DateTime? @db.Timestamptz(3)
  connectionScope    ConnectionScope @relation(fields: [connectionScopeId], references: [id])
  workItems          SnapshotWorkItem[]
  flowEvents         SnapshotFlowEvent[]
  measureRows        SnapshotMeasure[]
  observations       SnapshotObservation[]
  qualityIssues      SnapshotQualityIssue[]
  configurationSnapshot ConfigurationSnapshot?
  annotations        SnapshotAnnotation[]
  @@unique([idempotencyHash, revision])
  @@index([tenantKey])
  @@index([connectionScopeId, status, iterationStart])
  @@index([publishedAt])
}

model SnapshotWorkItem {
  id          String  @id @default(uuid())
  snapshotId  String
  tenantKey   String
  sourceId    String
  data        Json    // WorkItem without assignee, or {sourceId, reasonCode} only for excluded items (R14.5)
  assignee    Json?   // PersonContext; read only by itemDetail for owner
  results     Json    // membership, as-of state, tri-state calculations, history state, quality state
  snapshot    EvidenceSnapshot @relation(fields: [snapshotId], references: [id])
  @@unique([snapshotId, sourceId])
  @@index([tenantKey])
}

model SnapshotFlowEvent {
  id          String  @id @default(uuid())
  snapshotId  String
  tenantKey   String
  eventId     String  // deterministic Flow_Event ID
  workItemSourceId String
  seq         Int     // deterministic order
  data        Json    // FlowEvent without actor
  actor       Json?
  snapshot    EvidenceSnapshot @relation(fields: [snapshotId], references: [id])
  @@unique([snapshotId, eventId])
  @@index([snapshotId, workItemSourceId, seq])
}

model SnapshotMeasure {
  id         String @id @default(uuid())
  snapshotId String
  tenantKey  String
  measureKey String // carry_over_rate | ageing_wip_rate | testing_wait_rate | rework_incidence | never_started_share
                    // | blocking_incidence_per_10 | completion_count | backward_transitions | status_age | time_in_testing
  data       Json   // Measure
  snapshot   EvidenceSnapshot @relation(fields: [snapshotId], references: [id])
  @@unique([snapshotId, measureKey])
}

model SnapshotObservation {
  id         String @id @default(uuid())
  snapshotId String
  tenantKey  String
  ordinal    Int
  data       Json   // rule IDs/versions, text, evidence, ranking factors, confidence, quality
  snapshot   EvidenceSnapshot @relation(fields: [snapshotId], references: [id])
  @@unique([snapshotId, ordinal])
}

model SnapshotQualityIssue {
  id         String @id @default(uuid())
  snapshotId String
  tenantKey  String
  code       String
  severity   String // "error" | "warning"
  data       Json   // affected capabilities, measures, count, remediation
  snapshot   EvidenceSnapshot @relation(fields: [snapshotId], references: [id])
  @@index([snapshotId])
}

model ConfigurationSnapshot {
  id         String @id @default(uuid())
  snapshotId String @unique
  tenantKey  String
  board      Json   // columns with status IDs, scope filter
  statuses   Json   // [{id, name, category}]
  configVersion Int
  snapshot   EvidenceSnapshot @relation(fields: [snapshotId], references: [id])
}

model SnapshotAnnotation {
  id         String   @id @default(uuid())
  snapshotId String
  tenantKey  String
  authorId   String
  text       String   @db.VarChar(2000)
  createdAt  DateTime @default(now())
  snapshot   EvidenceSnapshot @relation(fields: [snapshotId], references: [id])
  @@index([snapshotId])
}

model RateBudget {
  key         String   @id           // "tenant:{tenantKey}:h" | "tenant:{tenantKey}:s"
  tenantKey   String
  windowStart BigInt                 // epoch ms of the window start
  used        Int
  limit       Int
  updatedAt   DateTime @updatedAt
  @@index([tenantKey])
}

model RateGate {
  id        String   @id @default(uuid())
  tenantKey String
  siteId    String
  resumeAt  DateTime @db.Timestamptz(3)
  reason    String
  @@unique([tenantKey, siteId])
}

model AppQuota {
  id         String   @id @default("jira")
  tenantKey  String   @default("app")    // app-wide row; tenantKey kept for uniform tooling
  limit      Int?
  remaining  Int?
  resetAt    DateTime? @db.Timestamptz(3)
  receivedAt DateTime? @db.Timestamptz(3)
}

model OAuthState {
  id                String   @id @default(uuid())
  tenantKey         String
  userId            String
  stateHash         String   @unique
  nonceHash         String
  expiresAt         DateTime @db.Timestamptz(3)
  usedAt            DateTime? @db.Timestamptz(3)
  pendingCredential Json?    // vault envelope, multi-site only
  pendingSites      Json?    // [{id, name, url}]
  createdAt         DateTime @default(now())
  @@index([tenantKey])
  @@index([expiresAt])
}

model DiagnosticsOpLog {
  id        String   @id @default(uuid())
  tenantKey String?
  level     String   // info | warn | error
  event     String   // code, e.g. "PAGE_FAILED"
  data      Json?    // identifiers, counts, durations, codes only
  createdAt DateTime @default(now())
  @@index([createdAt])
}
```

`Team` gets a back-relation `connectionScopes ConnectionScope[]`; this adds no column to `Team`. `AuditLog` is unchanged: new entries set `pollId = null`, carry `tenantKey` inside `metadata`, and use new `AuditAction` values.

New `AuditAction` values (R32.1): `DIAG_CONNECTION_CREATED`, `DIAG_CONNECTION_REAUTHORIZED`, `DIAG_CONNECTION_REVOKED`, `DIAG_CONNECTION_DELETED`, `DIAG_CONNECTION_CREDENTIALS_UNREADABLE`, `DIAG_OAUTH_CALLBACK_REJECTED`, `DIAG_OAUTH_CALLBACK_FAILED`, `DIAG_SCOPE_LINKED`, `DIAG_SCOPE_DELETED`, `DIAG_CONFIG_VERSION_CREATED`, `DIAG_REFRESH_REQUESTED`, `DIAG_JOB_CANCELLED`, `DIAG_REPULL_REQUESTED`, `DIAG_SNAPSHOT_PUBLISHED`, `DIAG_ANNOTATION_CREATED`, `DIAG_RETENTION_RUN`. Metadata is built by a typed helper that accepts only IDs, enums, versions, counts and timestamps (R32.8).

### TeamConfiguration JSON shape

```ts
interface TeamConfiguration {
  schema: 1;
  scopeId: string;
  iterationFieldId: string | null;
  blockingFieldId: string | null;
  statuses: Record<string, { name: string }>;           // keyed by status ID, name is display only (R6.2)
  sets: { not_started: string[]; active: string[]; testing: string[];
          blocked: string[]; terminal: string[]; cancelled: string[] };
  stageRanks: { not_started: number; active: number; testing: number; terminal: number; blocked: number };
  backwardOverrides: { fromStatusId: string; toStatusId: string; include: boolean }[];
  timezone: string;                                      // IANA
  holidays: string[];                                    // YYYY-MM-DD
  workingWeekdays: (1|2|3|4|5|6|7)[];                   // ISO weekday
  thresholds: Record<RuleId, ThresholdDefinition>;
  blockingMergeToleranceMinutes: number;
  minSampleSize: number; minCompleteness: number; percentileMinSampleSize: number;
  asOfOffsetMinutes: number;
  scopeOverloadEnabled: boolean;
}
interface ThresholdDefinition {
  source: 'fixed' | 'team_percentile' | 'iteration_relative';
  fixed: number; unit: 'working_days' | 'incidents' | 'ratio';
  percentile?: number; iterations?: number; fraction?: number;
}
```

Stage of a status = the set it is in; cancelled statuses have Stage `terminal` and an `isCancelled` marker. Not in any set → `unmapped`. Defaults per R6.3 are applied by `withDefaults()` in the validator.

### Immutability triggers (R27.5)

Added by editing the generated migration SQL:

```
npm run db:migrate -- --create-only --name diagnostics_evidence_engine
# edit prisma/migrations/<ts>_diagnostics_evidence_engine/migration.sql: append the SQL below
npm run db:migrate
```

```sql
CREATE OR REPLACE FUNCTION diag_purge_allowed() RETURNS boolean AS $$
  SELECT coalesce(current_setting('sprintpulse.diag_purge', true), '') = 'on'
$$ LANGUAGE sql STABLE;

CREATE OR REPLACE FUNCTION diag_guard_snapshot() RETURNS trigger AS $$
BEGIN
  IF diag_purge_allowed() THEN RETURN COALESCE(NEW, OLD); END IF;
  IF TG_OP = 'DELETE' AND OLD.status = 'published' THEN
    RAISE EXCEPTION 'SNAPSHOT_FROZEN' USING ERRCODE = 'P0001';
  END IF;
  IF TG_OP = 'UPDATE' AND OLD.status = 'published' THEN
    RAISE EXCEPTION 'SNAPSHOT_FROZEN' USING ERRCODE = 'P0001';
  END IF;
  RETURN COALESCE(NEW, OLD);
END $$ LANGUAGE plpgsql;

CREATE TRIGGER diag_snapshot_guard BEFORE UPDATE OR DELETE ON "EvidenceSnapshot"
  FOR EACH ROW EXECUTE FUNCTION diag_guard_snapshot();

CREATE OR REPLACE FUNCTION diag_guard_child() RETURNS trigger AS $$
DECLARE s text;
BEGIN
  IF diag_purge_allowed() THEN RETURN COALESCE(NEW, OLD); END IF;
  SELECT status INTO s FROM "EvidenceSnapshot" WHERE id = COALESCE(NEW."snapshotId", OLD."snapshotId");
  IF s = 'published' THEN RAISE EXCEPTION 'SNAPSHOT_FROZEN' USING ERRCODE = 'P0001'; END IF;
  RETURN COALESCE(NEW, OLD);
END $$ LANGUAGE plpgsql;
-- One BEFORE INSERT OR UPDATE OR DELETE trigger per child table:
-- SnapshotWorkItem, SnapshotFlowEvent, SnapshotMeasure, SnapshotObservation,
-- SnapshotQualityIssue, ConfigurationSnapshot.
-- SnapshotAnnotation: BEFORE UPDATE OR DELETE only (append-only, R28.8).
```

The staged → published `UPDATE` passes because `OLD.status = 'staged'`. The Retention_Service runs `SELECT set_config('sprintpulse.diag_purge', 'on', true)` as the first statement of its interactive `$transaction`; the `true` makes it transaction-local, so it cannot leak through the pooler to other requests. The same migration adds the partial unique indexes listed above. The application guard (`assertNotFrozen`) in snapshotService returns `SNAPSHOT_FROZEN` before attempting a write, and Prisma `P0001` errors with that message are mapped to the same API error (409 `SNAPSHOT_FROZEN`).

`scripts/check-schema-drift.js` compares the Prisma schema with the DB; triggers and partial indexes live only in migration SQL, so the drift check must be run after the migration to confirm it ignores them (to be verified in implementation).

## Algorithms

All functions below live in `lib/diagnostics/core` and are pure.

### Working days (R16) — `workingDays.ts`

Library: add `@date-fns/tz` pinned at exactly `1.5.0` (current latest on npm at time of writing). It is maintained by the date-fns organisation, is small, uses the runtime's `Intl` data and gives DST-correct wall-clock construction via `TZDate`. A Temporal polyfill would be much larger for the same need. Timezone validity: `isValidTimeZone(tz)` = `Intl.supportedValuesOf('timeZone').includes(tz) || tz === 'UTC'`, with a try/catch fallback on `new Intl.DateTimeFormat('en', { timeZone: tz })`.

```ts
function localMidnight(dateKey: string /*YYYY-MM-DD*/, tz: string): number  // TZDate(y, m-1, d, 0, 0, 0, tz).getTime()
function localDateKey(utcMs: number, tz: string): string
function nextDateKey(key: string): string                                     // pure calendar arithmetic

export function dayFractions(aMs: number, bMs: number, tz: string): Array<{ date: string; fraction: number }> {
  // requires aMs <= bMs
  const out = [];
  for (let d = localDateKey(aMs, tz); ; d = nextDateKey(d)) {
    const start = localMidnight(d, tz), end = localMidnight(nextDateKey(d), tz);
    if (start >= bMs && out.length > 0) break;
    const overlap = Math.max(0, Math.min(bMs, end) - Math.max(aMs, start));
    out.push({ date: d, fraction: overlap / (end - start) });     // 23/24/25 h day length
    if (end >= bMs) break;
  }
  return out;
}
export const calendarDays = (a, b, tz) => sum(dayFractions(a, b, tz).map(f => f.fraction));
export const workingDays  = (a, b, cal: WorkingCalendar) =>
  sum(dayFractions(a, b, cal.tz).filter(f => isWorkingDay(f.date, cal)).map(f => f.fraction));
// isWorkingDay: ISO weekday of the date key ∈ cal.workingWeekdays AND date ∉ cal.holidays
```

Summation uses Kahan summation so additivity holds within 1e-9 (R16.9). `a === b` returns 0 (R16.7). Invalid timezone or empty weekday set → `Tri` unknown plus a `WORKING_CALENDAR_INVALID` Quality_Issue (R16.6). Zones where local midnight does not exist on a DST date: `TZDate` resolves to the first valid instant; day length is still `end - start`, so a fully covered day still adds exactly 1 (R16.11–12).

### Membership intervals (R8) — `membership.ts`

```ts
type Interval = { start: number; end: number | null };    // half-open [start, end)
function membershipIntervals(item, events, iterationId, history): Tri<Interval[]> {
  if (history !== 'full' || caps.ITERATION_HISTORY !== 'supported') return unknown('ITERATION_HISTORY');
  const evs = events.filter(e => e.type === 'iteration_change' &&
                 (e.added!.includes(iterationId) || e.removed!.includes(iterationId)));   // ordered
  if (evs.length === 0)
    return known(item.currentIterationIds.includes(iterationId) ? [{ start: item.createdAt, end: null }] : []);
  const out = []; let open: number | null = null;
  // If the first relevant event is a removal, the item was a member from creation.
  if (evs[0].removed!.includes(iterationId)) open = item.createdAt;
  for (const e of evs) {
    if (e.added!.includes(iterationId) && open === null) open = e.at;
    else if (e.removed!.includes(iterationId) && open !== null) { out.push({ start: open, end: e.at }); open = null; }
  }
  if (open !== null) out.push({ start: open, end: null });
  return known(out);
}
const isMember = (ivs, iterStart, asOf) => ivs.some(i => i.start <= asOf && (i.end === null || i.end > iterStart));
// added_after_start: first overlapping interval with iterStart < start <= asOf
// removed_before_as_of: no interval open at asOf (i.e. none with start <= asOf && (end===null || end > asOf));
//                       value = max end among intervals with end <= asOf
```

### As-of reconstruction (R9) — `asOfReconstructor.ts`

```ts
function reconstruct(item, events, asOf, cfg): AsOfState {
  const evs = events.filter(e => e.at <= asOf);          // inclusive (R9.4–5), already ordered (R13.7)
  // Initial values: the 'from' of the first event of each type, else the current value.
  let status   = firstOfType(events,'status_change')?.from   ?? item.currentStatusId;
  let iters    = parseIds(firstOfType(events,'iteration_change')?.from) ?? item.currentIterationIds;
  let blocked  = firstOfType(events,'blocking_change') ? !!firstOfType(events,'blocking_change')!.from : item.currentBlocked;
  let assignee = /* same pattern for field_update */;
  for (const e of evs) apply(e);
  return history === 'full'
    ? { status, stage: stageOf(status, cfg), iterations: iters, blocked, assignee }
    : allUnknown('PARTIAL_HISTORY');                     // R9.8: no current-value substitution
}
```

Initial values come from the first event over the whole history (not just pre-asOf), so replay to the latest event reproduces the current value whenever the changelog is consistent (R9.7). As_Of_Time selection (R9.1–3, R9.9, R9.11) is in snapshotService: explicit → validate `iterStart <= asOf <= receivedAt`; closed → `completionTime ?? plannedEnd (+ Quality_Issue)` + offset; active → `floor(receivedAt to second)` labelled `as_of_now`; future → reject.

### Normalizer (R13) — `normalizer.ts`

- Dedupe items by `sourceId`, keeping the record from the lowest `(sequenceKey, pageIndex)`; sort by `sourceId`.
- For each changelog entry (deduped by entry ID), for each changed item at position `p`: relevant iff field is `status`, `cfg.iterationFieldId`, `cfg.blockingFieldId`, or `assignee` (the adapter maps Jira field IDs to neutral `fieldRole`s before core sees them).
- `id = sha256(sourceId + '\u0000' + entryId + '\u0000' + p)`.
- Iteration lists: `parseIds(s) = s.split(',').map(trim).filter(nonEmpty)`; `added = sort(to \ from)`, `removed = sort(from \ to)` using numeric-aware string compare (`localeCompare` with `numeric: true` is locale-dependent; use length-then-lexicographic for digit strings, plain code-point compare otherwise).
- Timestamps: parse ISO with offset to `{ utcMs, sourceOffset }`; unparseable → exclude entry and mark history partial (R13.9).
- Order: `(at, entryId numeric-aware, position)`.

### Interval merge (R18) — `intervalMerge.ts`

```ts
type BI = { start: number; end: number; source: 'blocked_status' | 'flagged'; unclippedStart: number };
function mergeIntervals(ivs: BI[], toleranceMs: number): Incident[] {
  const xs = ivs.filter(i => i.end > i.start)
                .sort((a, b) => a.start - b.start || a.end - b.end || cmp(a.source, b.source));
  const out: Incident[] = [];
  for (const i of xs) {
    const last = out.at(-1);
    if (last && i.start - last.end <= toleranceMs) {           // overlap or gap ≤ tolerance
      last.end = Math.max(last.end, i.end);
      last.sources.add(i.source);
      last.unclippedStart = Math.min(last.unclippedStart, i.unclippedStart);
    } else out.push({ start: i.start, end: i.end, sources: new Set([i.source]), unclippedStart: i.unclippedStart });
  }
  return out;
}
```

Pipeline: derive raw intervals from status (enter blocked set → next leave) and flagged (set → clear); open intervals end at `asOf` (ongoing); clip to `[iterStart, asOf]`, drop empty; merge; `startedBeforeIteration = unclippedStart < iterStart`; `ongoing` if an open interval contributed. Merging an incident list again is a no-op because gaps are already > tolerance (R18.6).

### Carry-over (R17)

```ts
function carryOver(item, events, earlier: IterationSummary[], history, caps): { value: Tri<boolean>; count?: number; countQuality?: 'partial' } {
  const ids = new Set(earlier.map(i => i.id));            // same Scope, end < selected start (R17.1, R17.7)
  const evidence = new Set<string>();
  for (const e of events) if (e.type === 'iteration_change')
    for (const id of [...e.added!, ...e.removed!, ...parseIds(e.from), ...parseIds(e.to)]) if (ids.has(id)) evidence.add(id);
  for (const id of item.currentIterationIds) if (ids.has(id)) evidence.add(id);
  if (evidence.size > 0) return { value: known(true), count: evidence.size,
       countQuality: history !== 'full' || caps.ITERATION_HISTORY === 'partial' ? 'partial' : undefined };
  if (history === 'full' && caps.ITERATION_HISTORY === 'supported') return { value: known(false), count: 0 };
  return { value: unknown('INSUFFICIENT_ITERATION_HISTORY') };
}
```

Decision: an earlier Iteration ID in either the from- or to-list of an iteration change counts as positive evidence, because both prove the item was in that Iteration at some point.

### Rework with blocked-detour collapse (R20)

```ts
function rework(item, events, cfg, window: { start: number; end: number }, history): ReworkResult {
  const sc = events.filter(e => e.type === 'status_change');
  let detourFrom: { stage: Stage; statusId: string } | null = null;
  let classified = 0, unknownSeen = false; const transitions = [];
  const initial = sc[0]?.from ?? item.currentStatusId;
  for (const e of sc) {
    const fs = stageOf(e.from), ts = stageOf(e.to);
    if (ts === 'blocked' && fs !== 'blocked') { detourFrom = { stage: fs, statusId: e.from! }; continue; }
    if (ts === 'blocked') continue;                           // blocked → blocked
    let src = { stage: fs, statusId: e.from! };
    if (fs === 'blocked') { if (!detourFrom) { detourFrom = null; continue; } src = detourFrom; detourFrom = null; }
    if (!(e.at > window.start && e.at <= window.end)) continue;   // R20.8: leaving event must be in window
    const c = classify(src, { stage: ts, statusId: e.to! }, cfg);
    if (c === 'unknown') unknownSeen = true;
    else if (c !== 'not_backward') { classified++; transitions.push({ eventId: e.id, kind: c }); }
  }
  if (history !== 'full' || unknownSeen) return { count: unknown, lowerBound: classified, transitions };
  return { count: known(classified), transitions };
}
function classify(src, tgt, cfg): 'reopen' | 'returned_from_testing' | 'backward' | 'not_backward' | 'unknown' {
  if (src.stage === 'unmapped' || tgt.stage === 'unmapped') return 'unknown';             // R20.6
  if (cfg.sets.cancelled.includes(tgt.statusId)) return 'not_backward';                    // R20.10
  if (src.stage === tgt.stage) return 'not_backward';                                      // R20.2
  const ov = cfg.backwardOverrides.find(o => o.fromStatusId === src.statusId && o.toStatusId === tgt.statusId);
  const kind = (src.stage === 'terminal' || cfg.sets.cancelled.includes(src.statusId)) && ['not_started','active','testing'].includes(tgt.stage) ? 'reopen'
             : src.stage === 'testing' && ['active','not_started'].includes(tgt.stage) ? 'returned_from_testing'
             : 'backward';
  if (ov) return ov.include ? kind : 'not_backward';                                       // R20.1
  if (kind !== 'backward') return kind;                                                    // R20.4, R20.5
  return cfg.stageRanks[tgt.stage] < cfg.stageRanks[src.stage] ? 'backward' : 'not_backward';
}
```

Decision: a detour that starts from the item's creation status when that status is blocked has no "stage before", so it is not classified as rework. An open detour at the As_Of_Time produces no classification (R20.8).

### Never started (R21)

```ts
function neverStarted(item, events, cfg, evalAt: number, history): Tri<boolean> {
  if (history !== 'full') return unknown('PARTIAL_HISTORY');
  const statusAt = statusAtInstant(item, events, evalAt);
  const visited = [initialStatus(item, events), ...events.filter(e => e.type==='status_change' && e.at <= evalAt).map(e => e.to!)];
  const stages = visited.map(s => stageOf(s, cfg));
  const enteredWork = stages.some(s => s === 'active' || s === 'testing' || s === 'terminal');
  if (stageOf(statusAt, cfg) === 'unmapped' || (stages.includes('unmapped') && !enteredWork)) return unknown('UNMAPPED_STATUS');
  return known(cfg.sets.not_started.includes(statusAt) && !enteredWork);
}
```

`evalAt` is `asOf`, or the last exit from the Iteration for `removed_before_as_of` items (R21.6).

### Stale flow, status age, measures (R16, R19, R22)

- Status age: start = last `status_change` at or before `asOf`, else `createdAt`; unknown unless full history.
- Days since last update: `updatedAt <= asOf` → `workingDays(updatedAt, asOf)`; else `unknown('UPDATED_AFTER_AS_OF')` plus a Quality_Issue, because V1 does not fetch any-field history (D9). A `cfg`-independent constant `ANY_FIELD_HISTORY = false` in the adapter marks where a later switch would go.
- Rework Measures (R22.7, R22.8), both from the per-item `rework()` result over all Iteration_Members:
  - `rework_incidence` (`proportion`): per item `unknown` when the history is not Full_History; otherwise `known(true)` if at least one transition is classified backward (even if others are `unknown`), `known(false)` if `count` is `known(0)`, and `unknown` when none is classified backward and at least one is `unknown`. Value = numerator / sample size.
  - `backward_transitions` (`count`, unit "transitions"): per item `count.value` when `count` is known, else `unknown` (R20.6, R20.9). Value = sum of known counts; unknown items go to `excludedUnknown`, and the lower bounds stay on the per-item results only, so the total never mixes exact counts with bounds.
- Measures: `buildMeasure(population, valueOf, kind)` counts `unknown` into `excludedUnknown`, derives sample size, numerator/denominator, Confidence (R22.3–4) and Quality_State (worst item history, raised for partial capabilities, R15.11). Quartiles by linear interpolation between closest ranks: `q(p) = x[⌊h⌋] + (h-⌊h⌋)(x[⌊h⌋+1]-x[⌊h⌋])` with `h = (n-1)p`.

### Percentile, nearest rank (R23)

```ts
function nearestRank(samples: number[], P: number): number {
  const s = [...samples].sort((a, b) => a - b);
  return s[Math.ceil((P / 100) * s.length) - 1];
}
```

The thresholdResolver collects completed Stage visits from the Flow_Events of the latest published revision for each of the last N closed Iterations with `end <= selected.start` (skipping ones without a snapshot), Full_History items only, then falls back to `fixed` if `n < percentileMinSampleSize` (R23.7). `iteration_relative` = `round2(fraction × workingDays(start, end))`.

### Quality state (R15)

```ts
function snapshotQualityState(i: QualityInputs): QualityState {
  if (!i.iterationMetadataOk || !i.configValid || !i.ledgerIntegrityOk) return 'invalid';
  if (i.itemsTotal > 0 && i.ratio < i.minCompleteness) return 'partial';
  if (i.ratio < 1 || i.usedCapabilitiesNotSupported || i.issues.length > 0) return 'degraded'; // all issues are warning|error
  return 'complete';
}
// completenessRatio: itemsTotal > 0 ? full / total : (invalid ? 0 : 1); empty iteration adds a warning → degraded (R15.13)
```

Category assignment follows the fixed rule order in R15.3, implemented as one `categorize(item)` function so the sum invariant holds by construction.

### Observation engine, ordering and normalized excess (R24)

- Rule registry `ruleSet.ts`: `{ id, version, capabilities, appliesTo: 'open_in_iteration' | 'all_members' | 'iteration' | 'snapshot', evaluate(ctx) }`; rule-set version = `sha`-free semantic version string `diagnostics-rules@1.0.0` plus each rule version and the prohibited-term list version.
- Gates in order: completeness below minimum → only DATA_QUALITY (R24.11); capability unsupported → rule `unknown` (R24.8); partial → evaluate with Confidence `low` (R24.9); per-item unknown inputs → `unknown` except REWORK lower bound ≥ 1 (R24.10).
- Merge key: `(workItemSourceId, evidenceStart, evidenceEnd)`; merged Observation lists rule IDs sorted by category rank.
- Ordering key: `[categoryRank(primary), -normalizedExcess, confidenceRank, tieBreak]` where `normalizedExcess = threshold > 0 ? (value - threshold) / threshold : primaryValue`, and `tieBreak` = item source ID, or for aggregate/iteration/snapshot Observations the rule ID followed by Quality_Issue code. Comparison by code-point (`a < b`), never `localeCompare`.

### Templates and prohibited terms (R25)

```ts
type TemplateValue = { kind: 'number'; value: number; unit: Unit } | { kind: 'stage'; stage: Stage }
                   | { kind: 'thresholdSource'; source: ThresholdSourceLabel } | { kind: 'count'; value: number };
function render(template: string, values: Record<string, TemplateValue>): string  // only typed values interpolate
function formatNumber(n: number): string  // integer, or one decimal place
const PROHIBITED_V1 = ['must discuss','problem','problems','issue','issues','bad','poor','late','failed by','because','due to','fault','blame'];
function findProhibited(text: string, terms = PROHIBITED_V1): string | null {
  for (const t of terms) {
    const re = new RegExp(`(?<![\\p{L}\\p{N}])${escape(t).replace(/ /g, '\\s+')}(?![\\p{L}\\p{N}])`, 'iu');
    if (re.test(text)) return t;
  }
  return null;
}
```

`loadRuleSet()` checks every template, every Observation label and every DATA_QUALITY remediation text (they are rendered into Observation text) and throws `RuleSetRejected(ruleId, term)` on a match (R25.8). Example template: `"Testing age {value} — threshold {threshold} ({source})"` where `{source}` renders `team 85th percentile`, `fixed` or `20% of iteration length`. Remediation texts and Quality_Issue labels in the UI use "data quality finding" wording so they pass the same check.

### Assignee privacy (R26)

`evaluateEvidence` begins with `stripPeople(input)`, which replaces every `assignee` and `actor` with `null` before any calculation. Measures, thresholds and Observations therefore cannot depend on people (R26.6, R26.8). People context is persisted only in the dedicated `assignee`/`actor` columns, which DTO mappers omit everywhere except `itemDetail` when `userId === snapshot.tenantKey` (R26.7).

### Continuity flags (R28)

`continuity(current, previous | null): { flags, detail }` compares config version, stage mapping/ranks, rule versions, threshold definitions, board columns/categories, scope ID/filter; `PARTIAL_EVIDENCE` iff Quality_State ≠ `complete`; resolved-value differences go to `detail.thresholdDrift` only (R28.12). No previous → `detail.noBaseline = true`, no CONFIG/SCOPE flags. Gaps and MANUAL are computed on read.

## API Routes

All routes: `withDiagnosticsFlag(withAuth(handler))` unless noted; inputs validated by Zod v4 schemas in `lib/validators/diagnostics.ts` with errors returned through `validationError(formatZodError(err))` before any service call (R29.10). Tenant mismatches throw `NotFoundError` from services, mapped to `notFoundError()` (identical body to a missing resource, R29.2, R32.6). `maxDuration = 60` on the step route and cron route.

| Method | Path | Body / query (Zod) | Response |
|-------|------|-------------------|----------|
| GET | `/api/diagnostics/connections` | — | `ConnectionDTO[]` |
| POST | `/api/diagnostics/connections` | `{ authType: 'api_token' }` | `ConnectionDTO` 201 |
| GET | `/api/diagnostics/connections/[connectionId]` | params uuid | `ConnectionDTO` (+ capability report, health) |
| DELETE | `/api/diagnostics/connections/[connectionId]` | — | 204 (revoke: delete credentials, soft-delete flag optional `?remove=true`) |
| POST | `/api/diagnostics/connections/[connectionId]/health` | — | `HealthDTO` |
| GET | `/api/diagnostics/connections/[connectionId]/scopes` | — | `ScopeSummary[]` |
| GET | `/api/diagnostics/oauth/start` | — | 302 to Atlassian |
| GET | `/api/diagnostics/oauth/callback` | `{ state?, code?, error? }` (strings ≤ 2,048) | 302 to connections page with `?result=` enum, or site picker |
| POST | `/api/diagnostics/oauth/select-site` | `{ pendingId: uuid, siteId: string }` | `ConnectionDTO` |
| GET | `/api/diagnostics/connection-scopes` | `?connectionId` | `ConnectionScopeDTO[]` |
| POST | `/api/diagnostics/connection-scopes` | `{ connectionId, scopeId, teamId }` | `ConnectionScopeDTO` 201 |
| DELETE | `/api/diagnostics/connection-scopes/[id]` | — | 204 (soft delete) |
| GET | `/api/diagnostics/connection-scopes/[id]/iterations` | — | `IterationSummary[]` |
| GET | `/api/diagnostics/connection-scopes/[id]/mapping-proposal` | — | `MappingProposal` (not persisted, R6.7) |
| GET | `/api/diagnostics/connection-scopes/[id]/configuration` | `?version` | `TeamConfigurationDTO` |
| POST | `/api/diagnostics/connection-scopes/[id]/configuration` | `{ baseVersion: int ≥ 0, config: TeamConfigurationInput }` | `TeamConfigurationDTO` 201; 409 `CONFIG_CONFLICT` with `currentVersion` |
| POST | `/api/diagnostics/connection-scopes/[id]/refresh` | `{ iterationId: string, asOf?: iso, repull?: boolean }` | `{ jobId }` 202 or `{ snapshotId }` 200 |
| GET | `/api/diagnostics/jobs/[jobId]` | — | `JobProgressDTO` |
| POST | `/api/diagnostics/jobs/[jobId]/step` | — | `JobProgressDTO` |
| POST | `/api/diagnostics/jobs/[jobId]/cancel` | — | `JobProgressDTO` |
| GET | `/api/diagnostics/connection-scopes/[id]/snapshots` | — | `SnapshotSummaryDTO[]` with gaps |
| GET | `/api/diagnostics/snapshots/[snapshotId]` | — | `SnapshotDetailDTO` (no people) |
| GET | `/api/diagnostics/snapshots/[snapshotId]/items/[sourceId]` | `?prepare=true` | `ItemDetailDTO`; people only for owner with `prepare=true` |
| POST | `/api/diagnostics/snapshots/[snapshotId]/annotations` | `{ text: string 1–2000 }` | `AnnotationDTO` 201 |
| GET | `/api/system/purge` (cron, handler from `daily-purge-cron-fix`) | `Authorization: Bearer <CRON_SECRET>` | bad or missing secret → 401 (owned by the bugfix spec); else existing purge result plus `diagnostics: { skipped }` when the flag is off or `{ evidence, sweep }` when on |

The cron secret check (constant-time comparison; unset `CRON_SECRET` rejects all calls) is implemented by `daily-purge-cron-fix`. This feature relies on it for R11.9 and adds a test that an unauthorised call never reaches `runDiagnosticsCronSteps`.

Key Zod schema (abridged):

```ts
export const teamConfigurationSchema = z.object({
  scopeId: z.string().min(1),
  iterationFieldId: z.string().nullable(), blockingFieldId: z.string().nullable(),
  statuses: z.record(z.string(), z.object({ name: z.string().max(255) })),
  sets: z.object({ not_started: ids, active: ids, testing: ids, blocked: ids, terminal: ids, cancelled: ids }),
  stageRanks: z.object({ not_started: rank, active: rank, testing: rank, terminal: rank, blocked: rank }), // int 0–99
  backwardOverrides: z.array(z.object({ fromStatusId: z.string(), toStatusId: z.string(), include: z.boolean() })),
  timezone: z.string().refine(isValidTimeZone),
  holidays: z.array(z.iso.date()),
  workingWeekdays: z.array(z.int().min(1).max(7)).min(1),
  thresholds: thresholdsSchema,            // per-rule ranges, percentile 50–99, N 1–26, fraction 0.05–1, stage-age only for non-fixed
  blockingMergeToleranceMinutes: z.int().min(0).max(1440),
  minSampleSize: z.int().min(1).max(100),
  minCompleteness: z.number().min(0).max(1),
  percentileMinSampleSize: z.int().min(5).max(500),
  asOfOffsetMinutes: z.int().min(0).max(4320),
  scopeOverloadEnabled: z.boolean(),
}).partial({ /* optional fields filled by withDefaults */ })
  .superRefine(noStatusInTwoSets);         // R6.5: names each conflicting ID and its sets
```

## Retention extension (R30)

`evidenceRetentionService.purge(runStart)` runs four independent data classes, each in its own interactive transaction that starts with `set_config('sprintpulse.diag_purge','on',true)`:

| Data class | Rule |
|-----------|------|
| Raw payloads | `RawPayload.fetchedAt < runStart − rawDays`, only for jobs in `completed`/`failed`/`cancelled` (R11.10); `rawDays` = `DIAGNOSTICS_RAW_RETENTION_DAYS` if integer 30–90 else 60 with `defaultApplied: true` (R30.8) |
| Snapshots | `EvidenceSnapshot.publishedAt < runStart − 13 calendar months` (date arithmetic in UTC): delete children (work items, flow events, measures, observations, quality issues, configuration snapshot, annotations), then the snapshot |
| Snapshot children | counted separately in the result |
| Op logs | `DiagnosticsOpLog.createdAt < runStart − 30 days` |

Large deletes are chunked (e.g. 5,000 IDs per statement) within the class transaction. A failure in one class rolls back that class only, is recorded as `failedClasses`, and is retried naturally on the next run (R30.9). One `DIAG_RETENTION_RUN` audit entry records run start and counts per class (zeros included) (R30.4). Normalized snapshot records do not reference RawPayload, so purging payloads leaves snapshots readable and identical (R30.7). Expired `OAuthState` rows are deleted in the op-log class.

Scheduling: the `CRON_SECRET`-authorised `GET` handler on `/api/system/purge` belongs to `daily-purge-cron-fix`; it authorises the call and runs the existing purge on schedule whatever the flag says. This feature adds one call after the existing purge:

```ts
// lib/diagnostics/cron.ts
export async function runDiagnosticsCronSteps(now: Date) {
  if (!isDiagnosticsEnabled()) return { skipped: true as const };   // no DB access (R1.4, R30.5)
  const evidence = await settle(() => evidenceRetentionService.purge(now));
  const sweep    = await settle(() => extractionJobRunner.sweep(now));
  return { skipped: false as const, evidence, sweep };
}

// app/api/system/purge/route.ts (GET from daily-purge-cron-fix), after its existing purge:
const diagnostics = await settle(() => runDiagnosticsCronSteps(new Date()));
// response adds a `diagnostics` field; the existing purge result and status are unchanged
```

`settle` returns `{ ok, value | errorCode }`, so a failure in either Evidence_Engine step leaves the other step and the existing purge result unaffected (R30.5). The handler's authorisation, the existing `retentionService` and the `POST` handler are not modified.

## Correctness Properties

*A property is a characteristic or behavior that should hold true across all valid executions of a system-essentially, a formal statement about what the system should do. Properties serve as the bridge between human-readable specifications and machine-verifiable correctness guarantees.*

Each property below is implemented as one fast-check test (minimum 100 runs) against the pure core or a pure helper in the I/O shell. Where a property needs I/O (job replay, rate budgets) it runs against in-memory fakes of the ledger, the source and the clock. Overlapping criteria were consolidated during reflection; the "Validates" line lists every criterion each property covers.

### Property 1: Exact-"true" flag predicates

*For any* string value (or absence) of `NEXT_PUBLIC_DIAGNOSTICS_ENABLED` or `DIAGNOSTICS_API_TOKEN_MODE`, the corresponding predicate returns true if and only if the value is exactly `"true"`, and the predicate reflects a value changed between two calls without re-importing the module.

**Validates: Requirements 1.1, 1.5, 1.8, 4.2**

### Property 2: Read-only scope guard

*For any* scope string, `isAllowedScope` accepts it if and only if it is one of the seven allow-listed scopes; in particular it rejects every scope starting with `write:`, `delete:` or `manage:` and every scope containing `admin` other than exactly `read:board-scope.admin:jira-software`, and every authorization URL built by the Connection_Service requests only accepted scopes.

**Validates: Requirements 2.1, 2.2, 2.14**

### Property 3: Capability report from granted scopes

*For any* subset of granted scopes and adapter conditions, the capability report contains each of the 7 Capabilities exactly once, every partial or unsupported entry has a non-empty reason, and every Capability whose required scope is missing is unsupported with the missing scope name in its reason.

**Validates: Requirements 2.6, 5.3**

### Property 4: Vault round trip across keyrings

*For any* credential string of 1 to 8,192 characters (any Unicode) and any valid keyring with any active key ID, `decrypt(encrypt(s))` returns `s`, and the envelope records the active key ID.

**Validates: Requirements 3.3, 3.8**

### Property 5: Vault encryption is non-deterministic

*For any* credential string of 1 to 8,192 characters, two encryptions with the same key produce different ciphertexts.

**Validates: Requirements 3.4**

### Property 6: Vault tamper detection

*For any* credential string and any single-byte modification of the IV, ciphertext, tag or key ID, decryption throws and returns no plaintext.

**Validates: Requirements 3.5, 3.9**

### Property 7: Read-only HTTP allow-list

*For any* HTTP method and path, the Jira http client sends the request only if the (method, path pattern) pair is on the read allow-list and neither URL nor body requests `expand=changelog`; otherwise it throws before the transport is called.

**Validates: Requirements 4.8, 10.5**

### Property 8: Health status derivation

*For any* combination of stored connection status, credential rejection after refresh, timeout, network error, server error, rate-limit response and capability levels, the derived health status equals the first matching rule in the order `reauthorization_required`, `unreachable`, `degraded`, `healthy`, and exactly one status is returned with a non-empty remediation message.

**Validates: Requirements 5.1, 5.2**

### Property 9: Status mapping is keyed by ID

*For any* valid Team_Configuration and any renaming of status display names, the Stage resolved for every status ID is unchanged.

**Validates: Requirements 6.2**

### Property 10: Conflicting status sets are rejected precisely

*For any* Team_Configuration into which a set of status IDs has been placed in two or more status sets, validation fails and the error names exactly those status IDs, each with the sets it appears in; configurations without such duplicates pass this check.

**Validates: Requirements 6.5**

### Property 11: Default mapping proposal follows categories

*For any* source status list with categories, the proposed mapping places every status ID in exactly one set, matching its category (to-do → not started, in-progress → active, done → terminal), and persists nothing.

**Validates: Requirements 6.7**

### Property 12: Team_Configuration serialization round trip

*For any* valid Team_Configuration, serializing to the stored JSON form and parsing it back with the Zod schema produces an equal value.

**Validates: Requirements 6.9**

### Property 13: Iteration listing shape and order

*For any* list of source Iterations with optional start, end, completion time and goal, the discovery output contains every Iteration once, omits absent fields rather than defaulting them, expresses times in UTC and is ordered by start time descending with start-less Iterations last.

**Validates: Requirements 7.4**

### Property 14: Field resolution requires a unique match

*For any* source field list, the Sprint (or Flagged) field ID is resolved if and only if exactly one field matches by schema type and custom key, independent of display names.

**Validates: Requirements 7.5**

### Property 15: Pagination returns the union exactly once

*For any* paginated source with page sizes from 0 to the source maximum and page counts from 1 to 1,000 (including an empty first page with no cursor), the paginator returns every source item exactly once and stops on the first page without a continuation cursor.

**Validates: Requirements 7.1, 7.3, 10.1, 10.3, 10.8**

### Property 16: Cursor loops terminate as failures

*For any* paginated source that returns a cursor already used as a request cursor in the same sequence, pagination stops, the page is recorded `failed` with `CURSOR_LOOP`, and the run terminates.

**Validates: Requirements 10.9**

### Property 17: Model-based Iteration membership

*For any* Work_Item history with Full_History and supported ITERATION_HISTORY, including repeated additions and removals and timestamps equal to Iteration start or As_Of_Time, the set of Iteration_Members equals the set computed by a reference model of half-open intervals intersecting `[iterationStart, asOf]`; every item marked `added_after_start` or `removed_before_as_of` is a member; items whose intervals all end at or before start or all start after As_Of_Time are non-members and excluded from `items_total` and every Measure.

**Validates: Requirements 8.2, 8.3, 8.4, 8.5, 8.6, 8.11, 8.12**

### Property 18: Insufficient history yields unknown membership

*For any* Work_Item whose history is not Full_History or whose ITERATION_HISTORY Capability is partial or unsupported, membership is `unknown`, the item is counted in `items_total`, it is not counted in `items_with_full_history`, and a Quality_Issue states the affected count.

**Validates: Requirements 8.7**

### Property 19: Deduplication by source ID

*For any* combination of member-query and supplementary-pass results with overlapping source IDs, the Normalizer receives and produces exactly one Work_Item per source ID.

**Validates: Requirements 8.9, 13.1**

### Property 20: As_Of_Time selection

*For any* Iteration (state, start, planned end, optional completion time), configured offset in 0 to 4,320 minutes, optional explicit As_Of_Time and request receipt time, the selected As_Of_Time equals completion time + offset for closed Iterations with a completion time, planned end + offset plus a Quality_Issue when the completion time is absent, receipt time truncated to the second for active Iterations, and the request is rejected naming the violated bound for future Iterations or out-of-range explicit or computed values.

**Validates: Requirements 9.1, 9.2, 9.3, 9.9, 9.11**

### Property 21: Future events do not change evidence

*For any* evidence set and As_Of_Time, appending Flow_Events with timestamps after the As_Of_Time leaves the reconstructed state, Measures and Observations unchanged.

**Validates: Requirements 9.4, 9.5, 9.6, 20.8**

### Property 22: Replay to the latest event reproduces current values

*For any* Full_History Work_Item history generated by applying a random event sequence to an initial state, reconstruction at the latest Flow_Event timestamp equals the generated current status, Stage, Iteration membership, blocking flag and assignee.

**Validates: Requirements 9.7**

### Property 23: Unknown propagation for partial history

*For any* Work_Item without Full_History, reconstructed status, Stage, membership and blocking flag, calendar and Working_Day status age, blocking count, durations and currently blocked, days since last flow event, rework count and never started are all `unknown` (never 0, `false` or a current-value substitute), with the classified backward transitions kept only as a lower bound and Confidence `unknown` where specified.

**Validates: Requirements 9.8, 16.4, 18.11, 19.4, 20.9, 21.2**

### Property 24: Bulk changelog batching

*For any* list of Work_Item IDs and batch size in 250 to 500, the batches cover every ID exactly once, no batch exceeds the batch size, a list no longer than the batch size forms a single batch, and the batching is the same on every call for the same input.

**Validates: Requirements 10.2**

### Property 25: History classification from the ledger

*For any* per-item ledger state, the item is Full_History if and only if every changelog page is `completed` and the last has no response cursor; it is partial if a failed page follows at least one completed page; and it is `excluded_error` if no page completed or its identity was never retrieved.

**Validates: Requirements 10.7, 10.11**

### Property 26: Idempotent resumable replay

*For any* source data and any sequence of step invocations with interruptions at page boundaries, concurrent claims, replays of completed steps and source mutations after a page has been stored, the final Page_Ledger contents and Evidence_Snapshot equal those of an uninterrupted run, and no page marked completed is requested again.

**Validates: Requirements 11.5, 11.10**

### Property 27: Sweep eligibility

*For any* set of jobs with states, lease expiries and resume times and any current time, the cron sweep selects exactly the jobs in a non-terminal state whose lease has expired or was never claimed and whose resume time has been reached.

**Validates: Requirements 11.8**

### Property 28: Retry-After parsing

*For any* `Retry-After` value that is a non-negative integer of seconds or a valid HTTP date, the persisted resume time is at least the indicated duration after receipt and no request for that tenant and site passes the gate before it; any other value is treated as absent.

**Validates: Requirements 12.1, 12.2**

### Property 29: Backoff bounds

*For any* attempt number from 0 to the maximum attempt count, positive base and maximum delays and jitter value in [0, 1), the backoff delay lies in `[0, min(maxDelay, baseDelay × 2^attempt)]`.

**Validates: Requirements 12.3**

### Property 30: Budget model never exceeded

*For any* sequence of timestamped acquire calls across several tenants against the budget model, the number accepted per tenant per hour window and per second window never exceeds the configured budget, a refused tenant gets a resume time at the start of its next window, and other tenants' acceptance is unaffected.

**Validates: Requirements 12.4, 12.5**

### Property 31: Relevant changelog items only

*For any* changelog entry with arbitrary changed fields, the Normalizer creates exactly one Flow_Event per relevant changed item (status, Sprint field, Flagged field, assignee) with the matching type, none for other fields, and a `blocking_change` records set when the to-value is non-empty and cleared otherwise.

**Validates: Requirements 13.2, 13.5**

### Property 32: Timestamp round trip

*For any* ISO-8601 timestamp with millisecond precision and a UTC offset, the stored UTC instant converted back with the kept offset reproduces the original timestamp.

**Validates: Requirements 13.6**

### Property 33: Unmapped statuses produce one finding each

*For any* configuration and set of items and events with random status IDs, every event or item with an unmapped status has Stage `unmapped`, and there is exactly one Quality_Issue per distinct unmapped status ID with the correct affected Work_Item count.

**Validates: Requirements 13.8**

### Property 34: Malformed source records are isolated

*For any* source payload into which malformed entries (missing or unparseable timestamp, missing source ID, missing changelog entry ID) are inserted, the output equals normalizing the well-formed subset, affected histories are partial (or the item is `excluded_error` if the item itself is dropped), and a Quality_Issue states the affected count.

**Validates: Requirements 13.9**

### Property 35: Normalization determinism

*For any* source issue and changelog payloads, normalizing twice or after permuting the order of issues and changelog entries produces identical Work_Items and Flow_Events, including Flow_Event IDs and order.

**Validates: Requirements 13.3, 13.7, 13.11**

### Property 36: Flow_Event order is non-decreasing

*For any* normalized Work_Item, its Flow_Event sequence is non-decreasing in UTC timestamp.

**Validates: Requirements 13.12**

### Property 37: Iteration list delta round trip

*For any* pair of comma-separated Iteration ID lists (with whitespace and empty entries), applying the recorded added and removed IDs to the from-set yields the to-set, and both lists are sorted ascending.

**Validates: Requirements 13.4, 13.13**

### Property 38: Reason-code classification

*For any* referenced Work_Item retrieval outcome sequence (statuses, project in or out of Scope, health result after 403), the final reason code is `DELETED_OR_MOVED` for 404, `MOVED_OUT_OF_SCOPE` for a successful read outside the Scope (keeping membership and history category), `EXCLUDED_PERMISSION` for 403 with a healthy connection, and `EXCLUDED_ERROR` for exhausted retries or 403 with a non-healthy connection, taken from the final attempt.

**Validates: Requirements 14.1, 14.2, 14.3, 14.4**

### Property 39: Only referenced items are counted

*For any* candidate item set, only items whose source ID appears in the current job's Page_Ledger or the most recent published Snapshot for the same Connection_Scope and Iteration contribute to any Completeness_Record count.

**Validates: Requirements 14.6**

### Property 40: Completeness reconciles

*For any* set of Iteration_Members, unknown-membership items and reason-coded items (with overlaps), `items_total` equals the number of distinct source IDs in their union, each item is in exactly one category under the R15.3 order, and `items_total` equals the sum of the five category counts.

**Validates: Requirements 14.5, 15.1, 15.3**

### Property 41: Completeness ratio is bounded

*For any* Completeness_Record, including `items_total = 0`, `completeness_ratio` lies in [0, 1].

**Validates: Requirements 15.4**

### Property 42: Completeness ratio is monotone

*For any* extraction state with fixed `items_total > 0`, converting one item from partial history or an excluded category to Full_History does not decrease `completeness_ratio`.

**Validates: Requirements 15.5**

### Property 43: Snapshot Quality_State is a total precedence function

*For any* combination of Completeness_Record values, capability reports, Quality_Issues and validation outcomes, exactly one Quality_State is assigned, it equals a reference model with precedence `invalid` > `partial` > `degraded` > `complete`, and repeated assessment gives the same result.

**Validates: Requirements 15.6, 15.7, 15.8, 15.9, 15.12**

### Property 44: Quality_Issue completeness

*For any* generated evidence set, every Quality_Issue raised has a code, severity `error` or `warning`, capability and measure lists, an affected count in `[0, items_total]` and non-empty remediation text.

**Validates: Requirements 15.10**

### Property 45: Item and Measure Quality_State

*For any* evidence set, each Work_Item history's Quality_State follows the R15.11 rules, and each Measure's Quality_State is the worst state in its sample population, raised to at least `degraded` when any Capability it uses is partial or unsupported.

**Validates: Requirements 15.11**

### Property 46: Working-day bounds

*For any* instants A ≤ B and working calendar, `0 ≤ workingDays(A, B) ≤ calendarDays(A, B)`, and the working-day count is 0 when every date in the interval is a non-working weekday or a holiday.

**Validates: Requirements 16.3, 16.7, 16.8, 16.10**

### Property 47: Day-count additivity

*For any* instants A ≤ B ≤ C, timezone and calendar, `workingDays(A, C)` equals `workingDays(A, B) + workingDays(B, C)` within 1e-9, and the same holds for `calendarDays`.

**Validates: Requirements 16.2, 16.9**

### Property 48: Full local days count as one

*For any* IANA timezone (including zones and dates with DST or offset changes) and any Working_Day D, the count from D's local midnight to the next local midnight is exactly 1 whether the day lasts 23, 24 or 25 hours, and any sub-interval of D counts between 0 and 1.

**Validates: Requirements 16.11, 16.12**

### Property 49: Carry-over tri-state and monotonicity

*For any* Iteration_Member history, set of Iterations from the same and other Scopes, Full_History state and ITERATION_HISTORY level, carry-over is exactly one of `true`, `false` or `unknown`; it is `true` with a count equal to the number of distinct same-Scope earlier Iterations with positive evidence (count Quality_State `partial` when history is partial or the capability partial); it is `false` with count 0 only for Full_History with supported ITERATION_HISTORY and no same-Scope evidence; otherwise it is `unknown` with no count; and adding same-Scope evidence never changes `true` to anything else.

**Validates: Requirements 17.1, 17.2, 17.3, 17.4, 17.5, 17.6, 17.7, 17.8**

### Property 50: Merged incidents are disjoint

*For any* set of blocking intervals and merge tolerance in 0 to 1,440 minutes, merged incidents are pairwise disjoint and every gap between consecutive incidents is greater than the tolerance.

**Validates: Requirements 18.2, 18.4**

### Property 51: Merged incidents cover inputs tightly

*For any* set of blocking intervals, the union of merged incidents contains the union of input intervals, the extra coverage consists only of gaps each no larger than the tolerance, and every incident start and end equals some clipped input start or end.

**Validates: Requirements 18.1, 18.5, 18.10**

### Property 52: Merge is idempotent

*For any* set of blocking intervals, merging the merged incidents again returns the same incidents.

**Validates: Requirements 18.6**

### Property 53: Merge is order-independent

*For any* set of blocking intervals and any permutation of it, merging produces the same incidents.

**Validates: Requirements 18.7**

### Property 54: Clipping to the evidence window

*For any* set of blocking intervals and evidence window, every incident lies within `[iterationStart, asOf]`, intervals not overlapping the window contribute nothing, and an incident is marked started-before-Iteration if and only if one of its constituents began before Iteration start.

**Validates: Requirements 18.9**

### Property 55: Stale update unknown after As_Of_Time

*For any* active-Stage item whose updated time is later than the As_Of_Time (V1 has no any-field history), days since last update is `unknown` with Confidence `unknown` and a Quality_Issue is raised; items not in the active Stage at the As_Of_Time get no stale values and are excluded from the stale Measure's sample size.

**Validates: Requirements 19.3, 19.6**

### Property 56: Stale ordering invariant

*For any* item where both values are known, days since last update ≤ days since last flow event, and both are non-negative.

**Validates: Requirements 19.7**

### Property 57: Rework classification matches the reference

*For any* `status_change` sequence, configuration (sets, ranks, overrides) and window, each in-window transition (after blocked-detour collapse) is classified exactly as a reference classifier applying: unmapped → `unknown`; into cancelled → not rework; same Stage → not rework; override → include/exclude; terminal-or-cancelled source to not-started/active/testing → `reopen`; testing to active/not-started → `returned_from_testing`; otherwise backward iff the target Stage_Rank is lower; and the count is `unknown` with a lower bound when any classification is `unknown`.

**Validates: Requirements 20.1, 20.3, 20.4, 20.5, 20.6, 20.10**

### Property 58: Rework metamorphic invariance

*For any* status sequence, relabelling statuses within the same Stage leaves the rework count unchanged, and inserting a blocked detour between two events whose statuses map to the same Stage leaves the count unchanged.

**Validates: Requirements 20.2, 20.3, 20.7**

### Property 59: Never-started reference model

*For any* Iteration_Member history and evaluation instant, never started is exactly one of `true`, `false` or `unknown`; it is `true` or `false` only for Full_History; it equals a reference model that returns `unknown` for unmapped statuses as specified, `true` iff the status at the evaluation instant is not-started and no visited status maps to active, testing or terminal, and `false` otherwise.

**Validates: Requirements 21.1, 21.3, 21.4, 21.5**

### Property 60: Measure invariants

*For any* evidence set, every Measure has the required fields; sample size + excluded-unknown count = sample population size; unknown inputs are excluded from numerator, denominator and distribution values; proportion Measures satisfy 0 ≤ numerator ≤ denominator and value in [0, 1]; incidence numerators are non-negative integers; distribution Measures satisfy Q1 ≤ median ≤ Q3.

**Validates: Requirements 22.1, 22.2, 22.6, 22.9**

### Property 61: Measure Confidence function

*For any* sample population size, sample size, unknown count and configuration, Confidence is `unknown` with value `unknown` when sample size is 0; `low` when sample size is below the minimum or the unknown share exceeds 1 − minimum completeness; and `normal` otherwise unless lowered by a partial capability.

**Validates: Requirements 22.3, 22.4**

### Property 62: Percentile samples are completed visits

*For any* Flow_Event sequence across Full_History and partial items in baseline snapshots, the extracted sample count equals the number of completed Stage visits (with both entering and leaving events) by Full_History items, counting repeat visits.

**Validates: Requirements 23.3**

### Property 63: Baseline Iteration selection

*For any* set of Iterations and published snapshots, the baseline uses at most N closed Iterations of the same Connection_Scope ending at or before the selected Iteration's start, never the selected Iteration, and skips Iterations without a published snapshot without substituting older ones.

**Validates: Requirements 23.2, 23.5**

### Property 64: Percentile fallback

*For any* sample count below the percentile minimum sample size, or no qualifying Iterations, the resolved Threshold equals the rule's fixed value and records the fallback reason, sample count and minimum.

**Validates: Requirements 23.7, 30.10**

### Property 65: Percentile lies within the sample range

*For any* non-empty sample and percentile P in 50 to 99, the nearest-rank result equals the sample at rank ⌈P/100 × n⌉ and lies between the minimum and maximum sample values.

**Validates: Requirements 23.4, 23.11**

### Property 66: Percentile is order-independent

*For any* sample and permutation of it, the computed percentile is the same.

**Validates: Requirements 23.12**

### Property 67: Percentile is monotone

*For any* sample, increasing any single sample value does not decrease the computed percentile.

**Validates: Requirements 23.13**

### Property 68: Rule applicability

*For any* evidence set, Observations from CURRENTLY_BLOCKED, TESTING_WAIT, AGEING_WIP, STALE_FLOW and NEVER_STARTED reference only items in the Iteration at the As_Of_Time and outside the terminal and cancelled sets.

**Validates: Requirements 24.3**

### Property 69: One Observation per match, merged by item and interval

*For any* evidence set, every rule match appears in exactly one Observation, and two matches share an Observation if and only if they reference the same Work_Item and the same evidence interval to the millisecond.

**Validates: Requirements 24.4, 24.5**

### Property 70: DATA_QUALITY mirrors Quality_Issues

*For any* evidence set, the number of DATA_QUALITY Observations equals the number of Quality_Issues, each carries its issue's remediation text, and none counts toward a team-pattern total.

**Validates: Requirements 24.7**

### Property 71: Capability gating

*For any* capability report, rules depending on an unsupported Capability yield `unknown` and no Observations while all other rules are still evaluated, and Observations from rules depending on a partial Capability have Confidence `low` or `unknown` and reference the naming Quality_Issue.

**Validates: Requirements 24.8, 24.9**

### Property 72: Unknown inputs produce no Observation

*For any* item whose required value for a rule is `unknown`, that rule produces no Observation for it, except REWORK, which matches when at least one transition is classified backward.

**Validates: Requirements 24.10**

### Property 73: Low completeness suppresses pattern rules

*For any* snapshot with `completeness_ratio` strictly below the minimum completeness, only DATA_QUALITY Observations are produced and every other rule's result is `unknown`.

**Validates: Requirements 24.11**

### Property 74: Observation attributes and Confidence

*For any* Observation, it carries rule IDs and versions, supporting Flow_Event IDs and interval, Measure and Threshold values with unit and source (or not applicable), As_Of_Time, source links, Quality_State and Confidence, and its Confidence is the lowest among the Measures and histories it depends on.

**Validates: Requirements 24.12, 24.13**

### Property 75: Observation ordering

*For any* evidence set, the Observation list is sorted by primary category rank, then normalized excess descending, then Confidence, then tie-break key in code-point order, and each Observation exposes these ranking factors with no combined score.

**Validates: Requirements 24.14, 24.15**

### Property 76: Evaluation is reproducible from frozen inputs

*For any* evidence set, Team_Configuration version, rule versions, recorded Threshold resolutions and As_Of_Time, evaluating twice, or re-evaluating a frozen snapshot's stored inputs regardless of current configuration or rule versions, produces identical Measures and Observations in identical order.

**Validates: Requirements 23.10, 24.16, 27.10**

### Property 77: Evaluation is permutation-invariant

*For any* evidence set and any permutation of Work_Item and Flow_Event input order, the Observations and their order are identical.

**Validates: Requirements 24.17**

### Property 78: Template rendering uses only typed values

*For any* rule template and typed values, the rendered text includes the measured value with unit, the Threshold value with unit and the Threshold_Source label, numbers appear as integers or with one decimal place followed by an allowed unit, and arbitrary source free text attached to the item (titles, keys, status names, Iteration names, goals) never appears in the text.

**Validates: Requirements 25.1, 25.2, 25.3**

### Property 79: Prohibited-term matching

*For any* prohibited term placed in text with arbitrary letter case and non-letter boundaries, the matcher finds it; *for any* term embedded inside a longer word (letters or digits on either side), the matcher does not match.

**Validates: Requirements 25.7**

### Property 80: Rule sets with prohibited terms are rejected

*For any* rule set where a prohibited term is inserted into a template, an Observation label or a remediation text, loading fails with an error naming the rule and the matched term and no Observations are produced.

**Validates: Requirements 25.8**

### Property 81: Rendered Observation text is clean

*For any* generated evidence set (including people with arbitrary names, emails and IDs), every rendered Observation text contains no prohibited term and no assignee or actor identity value.

**Validates: Requirements 25.9, 25.10**

### Property 82: Pseudonymous references

*For any* tenant keys and account IDs, the reference is stable for the same (tenant, account), differs between tenants for the same account (with overwhelming probability), never contains the account ID, and the mapper output for any source payload contains no email address, avatar URL or raw account ID.

**Validates: Requirements 26.1, 26.2**

### Property 83: People do not affect evidence

*For any* evidence set, replacing every assignee or actor with different values, or removing all assignee or actor context, produces identical Measures, Thresholds, Observation set and Observation order.

**Validates: Requirements 26.6, 26.8**

### Property 84: Publication preconditions

*For any* staged snapshot state, the precondition checker allows publication if and only if no ledger entry is pending, the Completeness_Record reconciles with the staged distinct item count, and every Measure, Observation and Quality_Issue reference resolves within the snapshot; otherwise it names the unmet condition.

**Validates: Requirements 27.1, 27.11**

### Property 85: Revision numbering

*For any* sequence of refreshes and re-pulls for one Idempotency_Key, published revisions are 1, 2, 3, … with no gaps or duplicates, and earlier revisions are unchanged.

**Validates: Requirements 27.9**

### Property 86: Continuity flags

*For any* pair of a snapshot and its Previous_Published_Snapshot, the stored flags are a duplicate-free set; CONFIG_CHANGED is present iff configuration version, mapping, ranks, rule versions, Threshold definitions, board columns or status categories differ (with each difference recorded); SCOPE_CHANGED iff Scope ID or filter differ; PARTIAL_EVIDENCE iff Quality_State is not `complete`; and differences only in resolved Threshold values or fallback state are recorded as Threshold_Drift without CONFIG_CHANGED.

**Validates: Requirements 28.2, 28.3, 28.4, 28.5, 28.6, 28.9, 28.12**

### Property 87: Iteration gaps

*For any* series of published snapshots and closed Iterations of a Connection_Scope, a gap is reported between two consecutive snapshots iff at least one closed Iteration starts strictly between their Iterations' starts and has no published snapshot.

**Validates: Requirements 28.7**

### Property 88: MANUAL flag derivation

*For any* snapshot and set of linked Annotations, MANUAL is in the presented flags iff at least one Annotation exists, and the stored flags are unchanged by adding Annotations.

**Validates: Requirements 28.8**

### Property 89: Previous_Published_Snapshot selection

*For any* set of Iterations and published revisions in a Connection_Scope, the selected baseline is the highest revision for the Iteration with the latest start strictly before the snapshot's Iteration start, the same for every revision of that Iteration, and none when no such Iteration has a published snapshot (with CONFIG_CHANGED and SCOPE_CHANGED omitted and no-baseline recorded).

**Validates: Requirements 27.13, 28.10, 28.11**

### Property 90: Unknown values render as text

*For any* unknown value with a reason (Measure value, numerator, denominator, sample size, Confidence), the formatter renders "Unknown" followed by the reason and never "0" or an empty string.

**Validates: Requirements 29.8**

### Property 91: Retention cutoffs

*For any* run start time, configured raw-payload window string and set of records, raw payloads are selected iff fetched more than the effective window before the run start and their job is terminal; the effective window is the configured value when it is an integer in 30 to 90 and otherwise 60 with the default recorded; snapshots are selected iff published more than 13 calendar months before the run start (correct at month ends); and nothing else is selected.

**Validates: Requirements 30.1, 30.2, 30.8**

### Property 92: Audit metadata is restricted

*For any* candidate metadata object, the audit metadata builder accepts only identifiers, enumerated values, version numbers, counts and timestamps, and rejects any free-text or secret-shaped value.

**Validates: Requirements 32.8**

### Property 93: Rework Measures agree with per-item results

*For any* evidence set, the Backward transitions count equals the sum of per-item rework counts over items whose count is known, its excluded-unknown count equals the number of items whose count is `unknown`, and the Rework incidence numerator is at most the Backward transitions value plus the number of numerator items whose total count is `unknown`.

**Validates: Requirements 22.7, 22.8**

### Property 94: Per-job request counters

*For any* scripted sequence of sent requests, retries and limiter refusals across endpoints, the job's recorded total equals the number of requests actually sent (retries included, refusals excluded), the per-endpoint counts sum to the total, and the record contains only logical endpoint names and integers.

**Validates: Requirements 12.13**

### Golden fixtures

Location: `tests/fixtures/diagnostics/<scenario>/` with `source/*.json` (raw payloads exactly as Jira returns them, synthetic content), `config.json`, `input.json` (As_Of_Time, Iteration, earlier Iterations, capability report, optional rate-limit script), and `expected.json` (Measures, Observations, Quality_State, Completeness_Record, `ruleVersions`).

- One fixture per scenario listed in R31.1 (20 scenarios).
- `tests/unit/diagnostics/golden.test.ts` iterates fixtures and runs the full pipeline: `mapJiraPayload` → normalizer → asOfReconstructor → calculator → thresholdResolver → observationEngine → qualityState, comparing field by field with a readable diff (R31.2).
- Rule_Version pinning: if `expected.ruleVersions[ruleId] !== currentRuleSet.rules[ruleId].version`, the test fails with `Fixture <name>: rule <ruleId> changed (<old> → <new>); re-record expected outputs` (R31.6).
- `rate-limited-replay` and `paginated-changelog` fixtures are also run through the Connector_Port contract harness with a fake transport that serves recorded pages and 429 responses, asserting every changelog entry exactly once, Full_History, the `Retry-After` wait on a fake clock, and outputs identical to the unthrottled replay (R31.7).
- `pulled-after-sprint-end` has two payload sets (captured at completion and later); both must produce equal outputs (R31.4).
- Content uses `example.atlassian.net`, keys like `TST-1`, names like `Person A`, account IDs like `synthetic-account-1`. A test scans fixtures and fails on any `atlassian.net` host other than `example.atlassian.net` or any email-shaped value (R31.5).
- An `npm run`-free helper `tests/fixtures/diagnostics/record.ts` re-records `expected.json` only when run explicitly with `RECORD_GOLDEN=1`, so recording is a deliberate act reviewed in the diff.

## Error Handling

| Condition | Where detected | Response / behaviour | Audit / log |
|-----------|---------------|----------------------|-------------|
| Diagnostics_Flag off | `withDiagnosticsFlag`, `runDiagnosticsCronSteps` | 404 `NOT_FOUND`, before auth; pages `notFound()`; cron steps skipped, existing purge unaffected | none |
| Cron step fails | `runDiagnosticsCronSteps` | `settle` records `errorCode`; other step and existing purge continue | op log |
| No session | `withAuth` | 401 `UNAUTHORIZED` | none |
| Resource of another tenant or missing | services (`where: { id, tenantKey }`) | 404 `NOT_FOUND`, identical body, no writes | none |
| Zod failure | route | 400 `VALIDATION_ERROR` with `{ path, message }[]` | none |
| Config conflict (stale base) | configurationService | 409 `CONFIG_CONFLICT` with `currentVersion` | none |
| Status in two sets / out-of-range field | validator | 400 naming IDs/sets or fields | none |
| Scope link: not owned / deleted / duplicate | configurationService | 400 `SCOPE_LINK_TEAM_NOT_OWNED` / `_TEAM_DELETED` / `_DUPLICATE` | none |
| OAuth state invalid | connectionService | redirect `?result=state_invalid` | `DIAG_OAUTH_CALLBACK_REJECTED` (no state) |
| OAuth denied / exchange failed / no sites | connectionService | redirect with `?result=denied|exchange_failed|no_sites` + retry action | `DIAG_OAUTH_CALLBACK_FAILED` |
| Vault misconfigured | tokenVault | 500 `CONFIG_ERROR` "Credential encryption is not configured" | op log `VAULT_CONFIG_ERROR` |
| Vault decrypt failure | tokenVault | connection → `reauthorization_required`; 409 `REAUTHORIZATION_REQUIRED` | `DIAG_CONNECTION_CREDENTIALS_UNREADABLE` |
| Token refresh `invalid_grant` | connectionService | `reauthorization_required`; jobs pause | op log |
| API-token mode off / env missing | connectionService | 400 `API_TOKEN_MODE_DISABLED` / 500 `CONFIG_ERROR` naming the variable only | none |
| Connection not healthy for discovery | discoveryService | 409 `CONNECTION_NOT_READY` with status and remediation | none |
| Iteration discovery page failure | discoveryService | 502 `DISCOVERY_FAILED` (retryable), no partial list | op log |
| Refresh without single Iteration / future Iteration / bad As_Of | snapshotService | 400 `ITERATION_REQUIRED` / `AS_OF_OUT_OF_RANGE` with bound name | none |
| Lease held | runner | 200 with current progress, no processing | none |
| 429/503/5xx | rateLimiter | wait/backoff; job `waiting_rate_limit` with `resumeAt` | op log `RATE_LIMITED` (counts only) |
| 401 / non-item 403 | rateLimiter + connectionService | job paused (`AUTH`), health check | op log |
| Item 403 / 404 | qualityAssessor | reason code | none |
| Cursor loop | runner | page `failed` `CURSOR_LOOP` | op log |
| Job timeout / attempts exhausted | runner | job `failed` `JOB_TIMEOUT` / `JOB_ATTEMPTS_EXHAUSTED` | op log |
| Publish preconditions unmet | snapshotService | job `failed` `PUBLISH_PRECONDITION_*` | op log |
| Publish transaction fails | snapshotService | rollback; job stays in PUBLISH, retryable | none until success |
| Write to frozen snapshot | app guard / trigger | 409 `SNAPSHOT_FROZEN`; DB raises `P0001 SNAPSHOT_FROZEN` | op log |
| Rule set contains prohibited term | ruleSet loader | job `failed` `RULESET_REJECTED` naming rule + term; CI test fails first | op log |
| Retention class failure | evidenceRetentionService | that class rolled back, others continue | `DIAG_RETENTION_RUN` with `failedClasses` |
| Audit insert fails | any mutation | whole transaction rolled back; 500 "The operation was not saved" | none |

Unexpected errors in routes map to `internalError()` with a generic message; the op log records only the error class name and IDs.

## Security Considerations

- **Secrets**: vault keys, pseudonym key, OAuth client secret, API token and `CRON_SECRET` are server-only env vars without the `NEXT_PUBLIC_` prefix; `lib/diagnostics/env.ts` imports `server-only` so a client import fails the build. Values only live in `.env.local` (dev) and Vercel env (set by the owner with `scripts/set-vercel-env.example.sh`-style tooling, never by this work).
- **No secrets in outputs** (R3.7, R30.6): a single `opLog(event, data)` helper accepts a typed allow-list of fields; DTO mappers never include `credentials`; audit metadata uses the restricted builder (Property 92). A sentinel test injects known secret values through every route and scans responses, audit rows, op log rows and captured `console` output for them.
- **Tenant isolation**: every query includes `tenantKey`; services take `userId` from `withAuth` only; mismatches return the same 404 as non-existence; no writes happen on mismatch.
- **CSRF / OAuth**: state is 256-bit, hashed at rest, single-use via a conditional update, expires in 10 minutes, bound to the user and to an `HttpOnly; Secure; SameSite=Lax` nonce cookie. All mutating diagnostics routes are `POST`/`DELETE` with JSON bodies, which Supabase cookie auth plus `SameSite=Lax` protects against cross-site form posts; the routes reject non-JSON content types.
- **Cron**: authorisation (constant-time `CRON_SECRET` comparison, unset secret rejects all) is provided by `daily-purge-cron-fix`; this feature adds steps only after that check.
- **Least privilege**: read-only scope allow-list; read-only HTTP allow-list (Property 7) protects API-token mode, where the token carries full account permissions.
- **Assignee hiding**: people stored in separate columns, stripped before evaluation, omitted from DTOs except owner item detail in the Preparation_View; reveal is client state only.
- **Raw payloads** contain personal data until purged (60 days default); never exposed by any API; covered by retention.
- **Database**: Prisma parameterises all queries; raw SQL (lease claim, budget upsert, triggers) uses `$queryRaw` tagged templates only. Supabase RLS is not relied on because the app connects with a server role; tenant filtering is enforced in services and tested.
- **Production safety**: migrations only via `npm run db:migrate` against dev; no Vercel CLI, no push. The first milestone runs locally only through `.env.local`.

## Testing Strategy

### Layers

- **Property tests** (`tests/properties/diagnostics/*.property.test.ts`): one fast-check test per property above, `numRuns: 100` minimum (200 for Properties 17, 26, 47, 48, 57), each tagged with a comment `// Feature: jira-evidence-engine, Property <n>: <title>`. Shared arbitraries in `tests/properties/diagnostics/arbitraries.ts`: configurations, status sequences, membership event sequences with boundary timestamps, interval sets, timezones drawn from a list that includes DST zones (`Europe/London`, `America/New_York`, `Australia/Lord_Howe`, `Africa/Johannesburg`, `Asia/Kolkata`, `Pacific/Chatham`), ledger states, source payloads.
- **Unit tests** (`tests/unit/diagnostics/`): examples and edge cases marked EXAMPLE in the prework, such as defaults (R6.3), token refresh boundaries (R2.7), API-token env validation, Connect-app capability report, measure definitions, Observation templates per rule.
- **Golden fixtures**: as described above; these are the main check on the measure and rule definitions in R22 and R24.
- **Contract tests** (`tests/integration/diagnostics/jiraAdapter.contract.test.ts`): fake `fetch` serving recorded synthetic Jira payloads; assert request shapes (JQL clause, `fields`, bulk body, `nextPageToken`, no `expand=changelog`), fallback on 404/403, capability reporting, header capture without auth headers.
- **Route and component tests** (`tests/unit/api/diagnostics/`, `tests/components/diagnostics/`): flag-off 404 for every route, auth, Zod errors, tenant 404s, no DB calls on rejection (mocked prisma), RTL for nav hiding, text labels, Unknown rendering, keyboard expand/collapse, live region announcements, reveal control. Accessibility contrast and screen-reader behaviour also need a manual check; automated tests cannot fully validate WCAG.
- **Existing suite**: runs unchanged, including the purge route tests from `daily-purge-cron-fix`. New tests cover `runDiagnosticsCronSteps`: flag off → skipped with no DB calls; flag on → both steps run; a thrown error in one step leaves the other step and the existing purge result unchanged.
- **Smoke tests** (`tests/smoke/diagnostics/*.smoke.test.ts`, `npm run test:smoke`, dev DB via `.env.local` only): migration applied; triggers reject UPDATE/DELETE on published snapshots and children and allow retention with the bypass flag; partial unique indexes; concurrent lease claims (one winner); concurrent budget acquires never exceed the limit; concurrent refresh requests create one job; publish atomicity; retention class isolation.
- **Prototype validation** (manual, owner-run, API-token mode against board 919, local `npm run dev` with `.env.local` only): see the Milestone 1 checklist below. Scope names are checked later, in the OAuth test.
- **Static checks**: a test scans `lib/diagnostics/core` for Jira terms (`jira`, `sprint`, `issue`, `customfield`, `/rest/`) and for `Date.now`, `new Date()`, `Math.random`, `fetch`, `prisma` imports (R13.10, D1); a test scans migration SQL for `DROP`, `RENAME`, `ALTER COLUMN … TYPE` (R32.5).

### Why PBT fits here

Most of this feature is pure transformation logic with large input spaces (event sequences, timezones, interval sets, configurations), and the requirements already state many criteria as universal properties. The UI, OAuth wiring, DB triggers and concurrency against real Postgres are covered by examples, RTL and smoke tests instead.

### Phased build order

**Milestone 1: API-token prototype against board 919, local only.** Everything runs through `npm run dev` with `.env.local` against the dev database; no push, no Vercel CLI, no production migration.

1. **Foundations**: flag helpers and `withDiagnosticsFlag`, env module, `@date-fns/tz@1.5.0` pin, audit actions, Zod schemas, Prisma models + migration with triggers and partial indexes via `npm run db:migrate` (dev DB). Tests: Properties 1, 12, 92; smoke for triggers.
2. **Pure core**: types, workingDays, intervalMerge, normalizer, membership, asOfReconstructor, calculators (including both rework Measures), measures, thresholdResolver, completeness and quality state, observation engine, templates, prohibited terms, continuity, backoff, pagination, batching. All core properties; golden fixtures for the 20 scenarios.
3. **Jira adapter in API-token mode**: connector port, `mapJiraPayload`, http client with the read allow-list, pseudonyms, Token_Vault encrypt/decrypt for the API token only, API-token Connection creation, discovery and configuration services with their routes. Properties 4–8, 13, 14, 82; contract tests.
4. **Job runner driven from the browser**: rate limiter with per-job request counters, lease claim, Page_Ledger and raw payloads, extraction phases, snapshot build and atomic publish. Properties 26 (in-memory simulation), 27–30 and 94; DB smoke tests for leases, budgets and publish. No cron sweep in this milestone.
5. **Minimal Evidence_View**: connections (with `prototype` label), mapping, Iteration selection and refresh, job progress (including request counts), snapshot detail with Quality_State, Completeness_Record, Quality_Issues and Observations.

Milestone 1 local test checklist (owner-run, board 919, dev DB only):

- [ ] Run the supplementary removed-items JQL (`filter = <boardFilterId> AND updated >= …`, and the `project in (…)` fallback) against board 919 and confirm it returns at least one item known to have been removed from a past sprint.
- [ ] Record per-endpoint request counts and the total from the job progress screen for at least two refreshes, and note them against the 2,000/hour and 5/second defaults.
- [ ] Check that a refresh of a 50–100 item sprint goes from `queued` to `completed` within 2 minutes, excluding rate-limit waits (R11.13).
- [ ] Pick ten items from the snapshot and compare status, Stage, membership, blocking incidents, carry-over and rework by hand against each item's Jira history; record any mismatch as a golden fixture before fixing it.
- [ ] Confirm the Flagged field discriminator resolves exactly one field on the site.

**Milestone 2 onwards** (after the checklist passes and the design is updated with its findings):

6. **OAuth**: Atlassian app registration, Scope_Allow_List guard, OAuth start/callback/site selection, token refresh, credential re-encryption and vault key rotation for OAuth tokens, revocation. Properties 2, 3. The OAuth test calls every adapter endpoint with an allow-list token to check the classic + granular mixing risk and the board-config fallback (R2.15).
7. **Remaining Evidence_View**: Preparation_View reveal, snapshot list with gaps, annotations, full accessibility checks.
8. **Cron steps** (D11): `runDiagnosticsCronSteps` with evidence retention and the job sweep. Depends on `daily-purge-cron-fix` being merged first.

### Owner decisions (recorded)

- Rework incidence (D10): decided, share of Iteration_Members with at least one backward transition, plus a separate Backward transitions count Measure.
- Cron (D11): decided. `daily-purge-cron-fix` owns the `GET` handler and the scheduled existing purge; this feature adds retention and sweep steps only while the flag is `"true"`.
- Rate budgets: decided, 2,000/hour and 5/second per tenant with a 20% app reserve, env-overridable, tuned from per-job request counters.
- OAuth scopes: decided, the seven-scope allow-list above. Still to verify in the OAuth test: classic + granular scope mixing on agile endpoints.
- Build order: decided, Milestone 1 is the local API-token prototype against board 919.
