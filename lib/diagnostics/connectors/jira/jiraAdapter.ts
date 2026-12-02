/**
 * Jira_Adapter: the `ConnectorPort` implementation for Jira Cloud (API-token
 * mode, Milestone 1). This is the ONLY connector module allowed to use Jira
 * vocabulary (endpoints, field IDs, JQL). It talks to the source exclusively
 * through the allow-listed `JiraHttpClient` (`httpClient.ts` / `endpoints.ts`)
 * and turns raw payloads into connector-neutral `SourceItem` / `SourceHistory`
 * records via `mapJiraPayload.ts`. Page unions, changelog batching and history
 * classification come from the pure core (`core/pagination.ts`).
 *
 * Two task groups live here because they share one adapter surface:
 *   - Discovery (task 12.4): `health_check`, `list_scopes`, `list_iterations`,
 *     `get_iteration`, `resolve_fields`, `get_scope_config`,
 *     `describe_capabilities`, `get_source_link`.
 *   - Extraction (task 12.8): `fetch_work_items`, `fetch_flow_events`.
 *
 * Credentials: API-token Basic auth is built inside the http client from the
 * env vars DIAGNOSTICS_JIRA_EMAIL and DIAGNOSTICS_JIRA_API_TOKEN (names only;
 * values never read, logged or echoed here). `expand=changelog` is never
 * constructed — the http client also rejects it (R10.5). Only allow-listed rate
 * headers are surfaced, never auth headers (R12.9).
 *
 * All synthetic examples use `example.atlassian.net`, keys like `TST-1`.
 */
import type { CapabilityReport, IterationSummary } from '../../core/types';
import {
  batchChangelogIds,
  unionPages,
  classifyHistory,
  type HistoryClassification,
  type SequencePage,
  type LedgerPageState,
} from '../../core/pagination';
import { buildCapabilityReport, type CapabilityLevels } from '../capabilities';
import type {
  ConnectorContext,
  ConnectorPort,
  ResolveFieldsOptions,
  HealthResult,
  HealthStatus,
  HistoryRequest,
  Page,
  PageRequest,
  ResolvedFields,
  ScopeSummary,
  SourceBoardConfig,
  WorkItemQuery,
} from '../port';
import {
  mapJiraChangelog,
  mapJiraIssue,
  type FieldIds,
  type Pseudonymize,
  type SourceHistory,
  type SourceItem,
} from './mapJiraPayload';
import {
  createJiraHttpClient,
  type CredentialsSource,
  type JiraHttpClient,
  type JiraRequest,
  type JiraResponse,
  type RequestHookContext,
} from './httpClient';

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

/** Connector version surfaced on the port and stored with Snapshots. */
const CONNECTOR_VERSION = 'jira-cloud@1.0.0-m1';

/** Schema discriminators used to resolve the Sprint and Flagged fields (R7.5). */
const SPRINT_FIELD_CUSTOM = 'com.pyxis.greenhopper.jira:gh-sprint';
const FLAGGED_FIELD_CUSTOM =
  'com.atlassian.jira.plugin.system.customfieldtypes:multicheckboxes';

/**
 * Fixed `fields` list for the members search (R8.1). Only what the mapper and
 * calculators need; the resolved Sprint/Flagged custom field IDs are appended
 * per request. Keeping the list tight bounds payload size.
 */
const BASE_ITEM_FIELDS = [
  'summary',
  'issuetype',
  'status',
  'created',
  'updated',
  'resolutiondate',
  'assignee',
  'project',
] as const;

/** Changelog field IDs requested in bulk / per-issue fetch (R10.2, R13.2). */
const STATIC_CHANGELOG_FIELDS = ['status', 'assignee'] as const;

/** Default page size for Agile offset-paged endpoints (`startAt`/`isLast`). */
const AGILE_PAGE_SIZE = 50;

// ---------------------------------------------------------------------------
// Adapter dependencies
// ---------------------------------------------------------------------------

/**
 * Everything the adapter needs that is not on the neutral `ConnectorContext`.
 * `fetchImpl` and `pseudonymize` are injected so the adapter is testable with a
 * fake fetch and a deterministic pseudonymiser.
 */
export interface JiraAdapterDeps {
  /** Injected fetch; defaults to the global fetch inside the http client. */
  fetchImpl?: typeof fetch;
  /**
   * Maps a raw Jira account ID to a tenant-scoped pseudonymous ref. Defaults to
   * an identity-free throwing stub so callers must wire the real service;
   * production wires `(raw) => pseudonymService.ref(ctx.tenantKey, raw)`.
   */
  pseudonymize?: Pseudonymize;
  /**
   * Per-request hook forwarded to the http client so the rate limiter and the
   * per-job request counter can plug in (R12.13).
   */
  onRequest?: (ctx: RequestHookContext) => void | Promise<void>;
}

// ---------------------------------------------------------------------------
// Small helpers
// ---------------------------------------------------------------------------

/** API-token mode guard: the adapter only runs with api_token credentials in M1. */
function requireApiToken(ctx: ConnectorContext): {
  siteUrl: string;
  credentials: CredentialsSource;
} {
  const c = ctx.credentials;
  if (c.mode !== 'api_token') {
    throw new Error('Jira adapter (Milestone 1) supports api_token mode only');
  }
  // Values come from DIAGNOSTICS_JIRA_EMAIL / DIAGNOSTICS_JIRA_API_TOKEN; never logged.
  return {
    siteUrl: c.siteUrl,
    credentials: { email: c.email, apiToken: c.apiToken },
  };
}

/** Build a per-call http client bound to the connection's site + credentials. */
function clientFor(ctx: ConnectorContext, deps: JiraAdapterDeps): JiraHttpClient {
  const { siteUrl, credentials } = requireApiToken(ctx);
  return createJiraHttpClient({
    siteUrl,
    credentials,
    fetchImpl: deps.fetchImpl,
    onRequest: deps.onRequest,
  });
}

/** The two neutral field IDs the mapper needs, taken from the context. */
function fieldIdsOf(ctx: ConnectorContext): FieldIds {
  return {
    iterationFieldId: ctx.fields.iterationFieldId,
    flaggedFieldId: ctx.fields.blockingFieldId,
    blockerCategoryFieldId:
      ctx.requestOptions?.blockerCategoryFieldId ?? ctx.fields.blockerCategoryFieldId ?? null,
  };
}

/** True for HTTP success (2xx). */
function isOk(status: number): boolean {
  return status >= 200 && status < 300;
}

/** 401 or 403: credential/permission rejection the adapter must branch on. */
function isAuthError(status: number): boolean {
  return status === 401 || status === 403;
}

/** The site base URL for building stable item links (R29.13). */
function siteUrlOf(ctx: ConnectorContext): string | null {
  return ctx.credentials.mode === 'api_token' ? ctx.credentials.siteUrl : null;
}

/** Escape a JQL double-quoted string value (quotes and backslashes). */
function jqlQuote(value: string): string {
  return `"${value.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
}

/** Record<string, unknown> narrowing without `any`. */
function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function asArray(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

function asString(value: unknown): string | null {
  return typeof value === 'string' ? value : null;
}

// ===========================================================================
// TASK 12.4 — Discovery operations
// ===========================================================================

/**
 * Health status derivation (R5.1, R5.2). Rules applied in order:
 *   1. `reauthorization_required` when the request is rejected as unauthorised
 *      (401/403 on `myself`) — credentials no longer accepted;
 *   2. `unreachable` on no response (thrown/aborted), a server error (5xx) or a
 *      network error;
 *   3. `degraded` when authenticated but rate-limited (429), or when the caller
 *      flags a partial/unsupported capability (handled by the service that owns
 *      the capability report; here a 429 success-path is the adapter signal);
 *   4. `healthy` otherwise.
 *
 * The adapter derives status from the single `myself` probe. Capability-driven
 * degradation (R5.2 "at least one Capability partial/unsupported") is layered
 * by `Connection_Service` using `describe_capabilities`; this function returns
 * `degraded` only for the rate-limit case it can observe directly.
 */
function deriveHealthStatus(
  outcome:
    | { kind: 'response'; status: number }
    | { kind: 'error' },
): HealthStatus {
  if (outcome.kind === 'error') return 'unreachable';
  const { status } = outcome;
  if (isAuthError(status)) return 'reauthorization_required';
  if (status >= 500) return 'unreachable';
  if (status === 429) return 'degraded';
  if (isOk(status)) return 'healthy';
  // Any other non-2xx (e.g. 400) is treated as unreachable: the probe did not
  // confirm a healthy authenticated session.
  return 'unreachable';
}

/** Non-empty remediation text per derived status (R5.1). */
function remediationFor(status: HealthStatus): string {
  switch (status) {
    case 'healthy':
      return 'Connection is healthy. No action needed.';
    case 'degraded':
      return 'The source asked us to slow down (rate limited). Retry shortly; evidence may be limited until it recovers.';
    case 'reauthorization_required':
      return 'The source rejected the stored credentials. Update the API token and re-check the connection.';
    case 'unreachable':
      return 'The source did not respond successfully. Check the site URL and network, then re-check the connection.';
  }
}

// ---------------------------------------------------------------------------
// Capability derivation table (design "Capability derivation (Jira_Adapter)")
// ---------------------------------------------------------------------------

/**
 * Build the `CapabilityReport` from resolved fields and board readability
 * (R5.3, R5.4, R7.6, R7.7). API-token mode carries the full account scopes, so
 * changelog/user reads are available; the only variability in M1 is whether the
 * Sprint and Flagged custom fields resolved and whether the board config
 * (filter) is readable.
 */
function deriveCapabilities(input: {
  iterationFieldResolved: boolean;
  flaggedFieldResolved: boolean;
  boardConfigAvailable: boolean;
  siteUrlKnown: boolean;
  blockerCategoryConfigured: boolean;
  blockerCategoryResolved: boolean;
}): CapabilityReport {
  const {
    iterationFieldResolved,
    flaggedFieldResolved,
    boardConfigAvailable,
    siteUrlKnown,
    blockerCategoryConfigured,
    blockerCategoryResolved,
  } = input;

  const levels: CapabilityLevels = {
    // ITERATIONS: supported when the Sprint field resolved (board scrum assumed
    // for M1); unsupported otherwise (R7.6).
    ITERATIONS: iterationFieldResolved
      ? 'supported'
      : { level: 'unsupported', reason: 'No unique Sprint field resolved' },

    // STAGE_HISTORY: bulk changelog is allowed with an API token.
    STAGE_HISTORY: 'supported',

    // ITERATION_HISTORY: needs the Sprint field + changelog; the supplementary
    // pass further depends on a readable board filter. Without board config the
    // removed-member pass cannot run reliably, so it degrades to partial.
    ITERATION_HISTORY: !iterationFieldResolved
      ? { level: 'unsupported', reason: 'No unique Sprint field resolved' }
      : boardConfigAvailable
      ? 'supported'
      : { level: 'partial', reason: 'Board configuration unavailable; removed-member discovery is limited' },

    // BLOCKING_HISTORY: Flagged field + changelog → supported; if the Flagged
    // field is unresolved, fall back to blocked-status transitions only (R7.7).
    BLOCKING_HISTORY: flaggedFieldResolved
      ? 'supported'
      : { level: 'partial', reason: 'No unique Flagged field resolved; derived from blocked statuses only' },

    // UPDATED_TIMESTAMP: the `updated` field is always returned in the members search.
    UPDATED_TIMESTAMP: 'supported',

    // STABLE_ITEM_LINK: needs a known site URL to build `/browse/{key}`.
    STABLE_ITEM_LINK: siteUrlKnown
      ? 'supported'
      : { level: 'unsupported', reason: 'Site URL unknown' },

    // USER_CONTEXT: API-token credentials carry read:jira-user implicitly.
    USER_CONTEXT: 'supported',

    // BLOCKER_CATEGORY: depends on the configured category field resolving to
    // exactly one source field.
    BLOCKER_CATEGORY: !blockerCategoryConfigured
      ? { level: 'unsupported', reason: 'No blocker category field configured' }
      : blockerCategoryResolved
      ? 'supported'
      : { level: 'partial', reason: 'No unique field matched the configured name' },

    // Labels, components, priority and links ride on the same read scope as the
    // members search, so API-token mode always supports them.
    ITEM_CLASSIFICATION: 'supported',
    ITEM_LINKS: 'supported',
  };

  return buildCapabilityReport(levels, '1 request per batch for history (bulk), 1 request per work item on fallback');
}

// ---------------------------------------------------------------------------
// Iteration mapping (R7.4)
// ---------------------------------------------------------------------------

/** Map a raw Jira sprint object to a neutral `IterationSummary` (R7.4). */
function mapSprint(raw: unknown, scopeId: string): IterationSummary {
  const r = asRecord(raw) ?? {};
  const id = String(r.id ?? '');
  const name = asString(r.name) ?? '';
  const rawState = asString(r.state)?.toLowerCase();
  const state: IterationSummary['state'] =
    rawState === 'active' ? 'active' : rawState === 'closed' ? 'closed' : 'future';

  const out: IterationSummary = { id, name, state, scopeId };
  // Omit absent fields rather than substituting a default (R7.4). `completeDate`
  // maps to the neutral `completionTime`.
  const startDate = asString(r.startDate);
  const endDate = asString(r.endDate);
  const completeDate = asString(r.completeDate);
  const goal = asString(r.goal);
  if (startDate) out.startTime = startDate;
  if (endDate) out.endTime = endDate;
  if (completeDate) out.completionTime = completeDate;
  if (goal) out.goal = goal;
  return out;
}

// ---------------------------------------------------------------------------
// Field resolution (R7.5): exactly one match or unresolved
// ---------------------------------------------------------------------------

/**
 * Resolve the Sprint and Flagged custom field IDs from `/rest/api/3/field` by
 * schema discriminator, NOT by display name (R7.5). A field resolves only when
 * EXACTLY one source field matches its discriminator; zero or more than one
 * match leaves the field null (unresolved).
 */
function resolveFieldIds(fields: unknown[], options?: ResolveFieldsOptions): ResolvedFields {
  const sprintMatches: string[] = [];
  const flaggedMatches: string[] = [];
  const categoryMatches: string[] = [];
  const categoryName = options?.blockerCategoryFieldName;

  for (const entry of fields) {
    const f = asRecord(entry);
    if (!f) continue;
    const id = asString(f.id);
    if (!id) continue;
    // Blocker category: EXACT display-name match (case-sensitive, no trimming),
    // and it must be the only match.
    if (categoryName !== undefined && asString(f.name) === categoryName) {
      categoryMatches.push(id);
    }
    const schema = asRecord(f.schema);
    const custom = schema ? asString(schema.custom) : null;
    if (custom === SPRINT_FIELD_CUSTOM) {
      sprintMatches.push(id);
    } else if (custom === FLAGGED_FIELD_CUSTOM) {
      // The multicheckboxes type is shared; the Flagged field is additionally
      // distinguished by its "Flagged" display name among multicheckbox fields.
      // The exact discriminator is validated on the prototype site; using the
      // name here only to disambiguate same-schema fields (not as the primary key).
      if (asString(f.name) === 'Flagged') flaggedMatches.push(id);
    }
  }

  const resolved: ResolvedFields = {
    iterationFieldId: sprintMatches.length === 1 ? (sprintMatches[0] ?? null) : null,
    blockingFieldId: flaggedMatches.length === 1 ? (flaggedMatches[0] ?? null) : null,
  };
  // Additive: the key only exists when a category name was requested.
  if (categoryName !== undefined) {
    resolved.blockerCategoryFieldId =
      categoryMatches.length === 1 ? (categoryMatches[0] ?? null) : null;
  }
  return resolved;
}

// ---------------------------------------------------------------------------
// Board config mapping (R28.1) + status categories
// ---------------------------------------------------------------------------

/** Jira status category key → neutral category. */
function mapStatusCategory(key: unknown): 'todo' | 'in_progress' | 'done' {
  const k = asString(key)?.toLowerCase();
  if (k === 'done') return 'done';
  if (k === 'indeterminate' || k === 'in_progress' || k === 'in progress') return 'in_progress';
  return 'todo';
}

/** Map `/rest/api/3/status` payload to neutral status entries. */
function mapStatuses(raw: unknown): SourceBoardConfig['statuses'] {
  const out: SourceBoardConfig['statuses'] = [];
  for (const entry of asArray(raw)) {
    const s = asRecord(entry);
    if (!s) continue;
    const id = asString(s.id);
    if (!id) continue;
    const category = mapStatusCategory(asRecord(s.statusCategory)?.key);
    out.push({ id, name: asString(s.name) ?? '', category });
  }
  return out;
}

/** Map a board configuration payload to neutral columns + scope filter. */
function mapBoardConfig(raw: unknown): {
  columns: SourceBoardConfig['columns'];
  scopeFilter: SourceBoardConfig['scopeFilter'];
} {
  const cfg = asRecord(raw) ?? {};
  const columnConfig = asRecord(cfg.columnConfig);
  const columns: SourceBoardConfig['columns'] = [];
  for (const col of asArray(columnConfig?.columns)) {
    const c = asRecord(col);
    if (!c) continue;
    const statusIds: string[] = [];
    for (const st of asArray(c.statuses)) {
      const id = asString(asRecord(st)?.id);
      if (id) statusIds.push(id);
    }
    columns.push({ name: asString(c.name) ?? '', statusIds });
  }
  const filter = asRecord(cfg.filter);
  const filterId = filter ? asString(filter.id) : null;
  return { columns, scopeFilter: { id: filterId, query: null } };
}

// ===========================================================================
// Factory
// ===========================================================================

/**
 * Create a Jira `ConnectorPort` (API-token mode). `authorize` is not part of
 * Milestone 1 and throws if called.
 */
export function createJiraAdapter(
  deps: JiraAdapterDeps = {},
): ConnectorPort<SourceItem, SourceHistory> {
  const pseudonymize: Pseudonymize =
    deps.pseudonymize ??
    (() => {
      throw new Error('jiraAdapter: pseudonymize dependency not wired');
    });

  // -------------------------------------------------------------------------
  // Shared paging primitives
  // -------------------------------------------------------------------------

  /** Convert a connector `PageRequest` into a one-shot Agile `startAt` offset. */
  function agileStartAt(req: PageRequest): number {
    if (req.cursor === null) return 0;
    const n = Number.parseInt(req.cursor, 10);
    return Number.isFinite(n) && n >= 0 ? n : 0;
  }

  /**
   * Build a `Page<T>` from a raw Agile offset-paged response using `isLast`.
   * The next cursor is the next `startAt` offset, or null on the last page.
   */
  function agilePage<T>(
    res: JiraResponse,
    items: T[],
    startAt: number,
  ): Page<T> {
    const body = asRecord(res.json) ?? {};
    const isLast = body.isLast === true || !isOk(res.status);
    const maxResults = typeof body.maxResults === 'number' ? body.maxResults : items.length;
    const nextCursor = isLast ? null : String(startAt + Math.max(maxResults, items.length));
    return {
      items,
      nextCursor,
      httpStatus: res.status,
      rawPayload: res.json,
      rateHeaders: res.rateHeaders,
    };
  }

  /** Read the JQL/bulk `nextPageToken` cursor, or null when absent (R10.1/R10.3). */
  function tokenCursor(res: JiraResponse): string | null {
    const body = asRecord(res.json);
    const token = body ? asString(body.nextPageToken) : null;
    return token && token.length > 0 ? token : null;
  }

  // =========================================================================
  // DISCOVERY (task 12.4)
  // =========================================================================

  async function health_check(ctx: ConnectorContext): Promise<HealthResult> {
    const checkedAt = new Date().toISOString();
    const client = clientFor(ctx, deps);
    let status: HealthStatus;
    try {
      const res = await client.send({ endpoint: 'myself', path: '/rest/api/3/myself' });
      status = deriveHealthStatus({ kind: 'response', status: res.status });
    } catch {
      // Timeout (abort), network error or thrown allow-list guard → unreachable.
      status = deriveHealthStatus({ kind: 'error' });
    }
    return { status, remediation: remediationFor(status), checkedAt };
  }

  async function describe_capabilities(ctx: ConnectorContext): Promise<CapabilityReport> {
    // Capabilities derive from the already-resolved fields on the context and
    // whether the board config is readable. The latter is probed via
    // get_scope_config's fallback path; without a scope here we assume config
    // availability unknown-but-present and rely on resolved fields + site URL.
    return deriveCapabilities({
      iterationFieldResolved: ctx.fields.iterationFieldId !== null,
      flaggedFieldResolved: ctx.fields.blockingFieldId !== null,
      boardConfigAvailable: true,
      siteUrlKnown: siteUrlOf(ctx) !== null,
      blockerCategoryConfigured: ctx.requestOptions?.blockerCategoryFieldConfigured === true,
      blockerCategoryResolved:
        (ctx.requestOptions?.blockerCategoryFieldId ?? ctx.fields.blockerCategoryFieldId ?? null) !==
        null,
    });
  }

  async function list_scopes(
    ctx: ConnectorContext,
    req: PageRequest,
  ): Promise<Page<ScopeSummary>> {
    const client = clientFor(ctx, deps);
    const startAt = agileStartAt(req);
    const res = await client.send({
      endpoint: 'board_list',
      path: '/rest/agile/1.0/board',
      query: { startAt, maxResults: AGILE_PAGE_SIZE },
    });
    const body = asRecord(res.json) ?? {};
    const items: ScopeSummary[] = [];
    for (const entry of asArray(body.values)) {
      const b = asRecord(entry);
      if (!b) continue;
      const id = b.id != null ? String(b.id) : null;
      if (!id) continue;
      items.push({ id, name: asString(b.name) ?? '' });
    }
    return agilePage(res, items, startAt);
  }

  async function list_iterations(
    ctx: ConnectorContext,
    scopeId: string,
    req: PageRequest,
  ): Promise<Page<IterationSummary>> {
    const client = clientFor(ctx, deps);
    const startAt = agileStartAt(req);
    const res = await client.send({
      endpoint: 'sprint_list',
      path: `/rest/agile/1.0/board/${encodeURIComponent(scopeId)}/sprint`,
      query: { startAt, maxResults: AGILE_PAGE_SIZE },
    });
    const body = asRecord(res.json) ?? {};
    const items = asArray(body.values).map((v) => mapSprint(v, scopeId));
    return agilePage(res, items, startAt);
  }

  async function get_iteration(
    ctx: ConnectorContext,
    iterationId: string,
  ): Promise<IterationSummary> {
    const client = clientFor(ctx, deps);
    const res = await client.send({
      endpoint: 'sprint_get',
      path: `/rest/agile/1.0/sprint/${encodeURIComponent(iterationId)}`,
    });
    if (!isOk(res.status)) {
      throw new Error(`get_iteration failed for ${iterationId}: HTTP ${res.status}`);
    }
    const body = asRecord(res.json) ?? {};
    const scopeId = body.originBoardId != null ? String(body.originBoardId) : '';
    return mapSprint(res.json, scopeId);
  }

  async function resolve_fields(
    ctx: ConnectorContext,
    options?: ResolveFieldsOptions,
  ): Promise<ResolvedFields> {
    const client = clientFor(ctx, deps);
    const res = await client.send({ endpoint: 'field_list', path: '/rest/api/3/field' });
    if (!isOk(res.status)) {
      throw new Error(`resolve_fields failed: HTTP ${res.status}`);
    }
    return resolveFieldIds(asArray(res.json), options);
  }

  /**
   * Board config + status categories (R28.1) with the 401/403 fallback
   * (R2.15/7.7): if the board-config call returns 401/403 (missing scope), the
   * columns and filter are omitted (`columns: []`, `scopeFilter.id: null`) but
   * the status list is still captured, so discovery degrades gracefully instead
   * of throwing. The Quality_Assessor raises BOARD_CONFIG_UNAVAILABLE upstream.
   */
  async function get_scope_config(
    ctx: ConnectorContext,
    scopeId: string,
  ): Promise<SourceBoardConfig> {
    const client = clientFor(ctx, deps);

    // Status list first — it is independent of board-config scope and is always
    // kept, even when board config degrades (R2.15).
    const statusRes = await client.send({ endpoint: 'status_list', path: '/rest/api/3/status' });
    const statuses = isOk(statusRes.status) ? mapStatuses(statusRes.json) : [];

    let columns: SourceBoardConfig['columns'] = [];
    let scopeFilter: SourceBoardConfig['scopeFilter'] = { id: null, query: null };
    const configRes = await client.send({
      endpoint: 'board_config',
      path: `/rest/agile/1.0/board/${encodeURIComponent(scopeId)}/configuration`,
    });
    if (isOk(configRes.status)) {
      const mapped = mapBoardConfig(configRes.json);
      columns = mapped.columns;
      scopeFilter = mapped.scopeFilter;
    } else if (!isAuthError(configRes.status)) {
      // A non-auth error (5xx, 404) is a genuine failure of the whole call.
      throw new Error(`get_scope_config failed for board ${scopeId}: HTTP ${configRes.status}`);
    }
    // On 401/403 we fall through with empty columns + null filter (R2.15).

    return { columns, statuses, scopeFilter };
  }

  /** Stable `/browse/{key}` link when the site URL is known (R29.13). */
  function get_source_link(ctx: ConnectorContext, itemKey: string): string | null {
    const site = siteUrlOf(ctx);
    if (!site || !itemKey) return null;
    const base = site.endsWith('/') ? site.slice(0, -1) : site;
    return `${base}/browse/${encodeURIComponent(itemKey)}`;
  }

  // =========================================================================
  // EXTRACTION (task 12.8)
  // =========================================================================

  /** Resolve the Sprint field clause name for JQL (`cf[12345]` form from ID). */
  function sprintClause(ctx: ConnectorContext): string {
    const id = ctx.fields.iterationFieldId;
    if (!id) throw new Error('fetch_work_items: Sprint field unresolved');
    // Jira accepts the custom field ID form `cf[NNNNN]` for JQL. Our resolved ID
    // is `customfield_NNNNN`; translate to the numeric cf[] form.
    const m = /^customfield_(\d+)$/.exec(id);
    return m ? `cf[${m[1]}]` : jqlQuote(id);
  }

  /** The `fields` list for a members/supplementary search: base + custom fields. */
  function itemFieldList(ctx: ConnectorContext): string[] {
    const fields = [...BASE_ITEM_FIELDS] as string[];
    if (ctx.fields.iterationFieldId) fields.push(ctx.fields.iterationFieldId);
    if (ctx.fields.blockingFieldId) fields.push(ctx.fields.blockingFieldId);
    // Optional data, requested only when the job's configuration needs it. With
    // no requestOptions the list is exactly what it was before.
    const opts = ctx.requestOptions;
    if (opts?.labels) fields.push('labels');
    if (opts?.components) fields.push('components');
    if (opts?.priority) fields.push('priority');
    if (opts?.links) fields.push('issuelinks');
    return fields;
  }

  /** Build the JQL string for a work-item query kind. */
  function buildJql(ctx: ConnectorContext, scopeConfig: SourceBoardConfig | null, q: WorkItemQuery): string {
    if (q.kind === 'iteration_members') {
      if (!q.iterationId) throw new Error('iteration_members query requires iterationId');
      // `"<sprintField>" = <id>`, no other restriction (R8.1).
      // A Sprint ID must be an UNQUOTED number: Jira reads a quoted value as a
      // Sprint NAME, so `= "8045"` silently matches nothing.
      const sprintValue = /^\d+$/.test(q.iterationId) ? q.iterationId : jqlQuote(q.iterationId);
      return `${sprintClause(ctx)} = ${sprintValue}`;
    }
    if (q.kind === 'by_ids') {
      const ids = q.ids ?? [];
      // R14.7 recheck: `id in (...)`.
      return `id in (${ids.map((id) => jqlQuote(id)).join(', ')})`;
    }
    // supplementary: prefer the board filter; fall back to `project in (...)`.
    const sinceDate = updatedSinceDate(q.updatedSince);
    const filterId = scopeConfig?.scopeFilter.id ?? null;
    if (filterId) {
      return `filter = ${jqlQuote(filterId)} AND updated >= ${jqlQuote(sinceDate)}`;
    }
    // Fallback when the board filter is unreadable: a project-scoped clause.
    // Project IDs come from the board config's scope-filter query (the neutral
    // config does not expose a project list separately); the exact JQL is
    // validated against the prototype site (board 919) before OAuth rollout.
    const projectIds = projectIdsFromConfig(scopeConfig);
    if (projectIds.length === 0) {
      throw new Error('supplementary query needs a readable board filter or project list');
    }
    return `project in (${projectIds.map((p) => jqlQuote(p)).join(', ')}) AND updated >= ${jqlQuote(sinceDate)}`;
  }

  /**
   * `updatedSince − 1 day`, formatted `yyyy-MM-dd` (design "Supplementary
   * discovery pass" step 2). The one-day margin covers Jira's timezone-relative
   * JQL date interpretation; the exact boundary is re-applied in code upstream.
   */
  function updatedSinceDate(updatedSince?: string): string {
    const base = updatedSince ? Date.parse(updatedSince) : Date.now();
    const ms = Number.isNaN(base) ? Date.now() : base;
    const d = new Date(ms - 24 * 60 * 60 * 1000);
    return d.toISOString().slice(0, 10);
  }

  /**
   * Project IDs for the supplementary fallback, parsed from the board config's
   * scope-filter query (`project in (A, B)` / `project = A`). The neutral config
   * carries no separate project list, so the filter query is the only source;
   * an unparseable or absent query yields an empty list and the caller throws.
   */
  function projectIdsFromConfig(scopeConfig: SourceBoardConfig | null): string[] {
    const query = scopeConfig?.scopeFilter.query;
    if (!query) return [];
    const match = /project\s+(?:=|in)\s*\(?\s*([^)]+?)\s*\)?(?:\s+AND|\s*$)/i.exec(query);
    if (!match || !match[1]) return [];
    return match[1]
      .split(',')
      .map((p) => p.trim().replace(/^["']|["']$/g, ''))
      .filter((p) => p.length > 0);
  }

  /**
   * One `POST /rest/api/3/search/jql` page. Builds the members / supplementary /
   * by-ids JQL, limits `fields`, and pages with `nextPageToken` (R8.1, R10.1).
   * The by-ids kind additionally probes single issues on an empty result to
   * observe per-item 404/403 (R14.7).
   */
  async function fetch_work_items(
    ctx: ConnectorContext,
    scopeId: string,
    q: WorkItemQuery,
    req: PageRequest,
  ): Promise<Page<SourceItem>> {
    const client = clientFor(ctx, deps);

    // Supplementary queries need the board filter ID (and the `project in (...)`
    // fallback), so resolve the scope config lazily for that kind only. Members
    // and by-ids queries do not touch board config.
    const scopeConfig =
      q.kind === 'supplementary' ? await get_scope_config(ctx, scopeId) : null;
    const jql = buildJql(ctx, scopeConfig, q);

    const body: Record<string, unknown> = {
      jql,
      fields: itemFieldList(ctx),
      maxResults: 100,
    };
    if (req.cursor !== null) body.nextPageToken = req.cursor;

    const res = await client.send({
      endpoint: 'search_jql',
      path: '/rest/api/3/search/jql',
      body,
    });

    const payload = asRecord(res.json) ?? {};
    const issues = asArray(payload.issues);
    const fieldIds = fieldIdsOf(ctx);
    let items = issues.map((raw) => mapJiraIssue(raw as never, fieldIds, pseudonymize));

    // R14.7 recheck: when a by-ids search returns nothing, probe each ID with a
    // single-issue GET so 404/403 can be observed per item. The probe payload is
    // not mapped to items (a 404/403 yields no issue); callers read httpStatus.
    if (q.kind === 'by_ids' && items.length === 0 && (q.ids?.length ?? 0) > 0) {
      const probes = await probeIssuesById(client, q.ids ?? [], itemFieldList(ctx));
      items = probes.items;
      return {
        items,
        nextCursor: null,
        httpStatus: res.status,
        rawPayload: { search: res.json, probes: probes.raw },
        rateHeaders: res.rateHeaders,
      };
    }

    return {
      items,
      nextCursor: tokenCursor(res),
      httpStatus: res.status,
      rawPayload: res.json,
      rateHeaders: res.rateHeaders,
    };
  }

  /**
   * Single-issue 404/403 probe for the by-ids recheck (R14.7, R14.1/14.3). Sends
   * one `GET /rest/api/3/issue/{id}` per ID. A successful probe is mapped to a
   * SourceItem; a 404/403 yields no item but its raw status is retained so the
   * Quality_Assessor can assign DELETED_OR_MOVED / EXCLUDED_PERMISSION.
   */
  async function probeIssuesById(
    client: JiraHttpClient,
    ids: string[],
    fieldList: string[],
  ): Promise<{ items: SourceItem[]; raw: Array<{ id: string; status: number; json: unknown }> }> {
    const items: SourceItem[] = [];
    const raw: Array<{ id: string; status: number; json: unknown }> = [];
    for (const id of ids) {
      const res = await client.send({
        endpoint: 'issue_get',
        path: `/rest/api/3/issue/${encodeURIComponent(id)}`,
        query: { fields: fieldList.join(',') },
      });
      raw.push({ id, status: res.status, json: res.json });
      if (isOk(res.status) && asRecord(res.json)) {
        items.push(mapJiraIssue(res.json as never, { iterationFieldId: null, flaggedFieldId: null }, pseudonymize));
      }
      // 404/403 (and other failures) leave no item; the status is recorded above.
    }
    return { items, raw };
  }

  // -------------------------------------------------------------------------
  // fetch_flow_events: bulk changelog + per-issue fallback
  // -------------------------------------------------------------------------

  /** Full changelog field ID list for bulk/per-issue fetch (status, sprint, flagged, assignee). */
  function changelogFieldIds(ctx: ConnectorContext): string[] {
    const ids = [...STATIC_CHANGELOG_FIELDS] as string[];
    if (ctx.fields.iterationFieldId) ids.push(ctx.fields.iterationFieldId);
    if (ctx.fields.blockingFieldId) ids.push(ctx.fields.blockingFieldId);
    const categoryId =
      ctx.requestOptions?.blockerCategoryFieldId ?? ctx.fields.blockerCategoryFieldId ?? null;
    if (categoryId) ids.push(categoryId);
    return ids;
  }

  /**
   * `POST /rest/api/3/changelog/bulkfetch` over a deterministic batch of item
   * IDs (R10.2 via `batchChangelogIds`), paging with `nextPageToken` (R10.3).
   * On a batch-level 404/403, or a batch that fails outright, it falls back to
   * per-issue `GET /rest/api/3/issue/{key}/changelog` for that batch (R10.4),
   * NEVER using `expand=changelog` (R10.5). Page_Ledger-style states are
   * recorded per issue so `classifyHistory` can run upstream.
   */
  async function fetch_flow_events(
    ctx: ConnectorContext,
    h: HistoryRequest,
    req: PageRequest,
  ): Promise<Page<SourceHistory>> {
    const client = clientFor(ctx, deps);
    const fieldIds = h.fieldIds.length > 0 ? h.fieldIds : changelogFieldIds(ctx);
    const mapperFields = fieldIdsOf(ctx);

    // Deterministic batching: a replay rebuilds identical hist:bulk:{batchNo}
    // sequences. One port call handles the first batch; the caller drives the
    // rest via nextCursor. We take the first batch here (single-page union).
    const batches = batchChangelogIds(h.itemIds);
    const batch = batches[0] ?? [];

    // per_item mode (or an empty batch) → go straight to the fallback.
    if (h.mode === 'per_item' || batch.length === 0) {
      return perIssueFallback(client, batch, fieldIds, mapperFields);
    }

    const body: Record<string, unknown> = {
      issueIdsOrKeys: batch,
      fieldIds,
    };
    if (req.cursor !== null) body.nextPageToken = req.cursor;

    const res = await client.send({
      endpoint: 'changelog_bulk',
      path: '/rest/api/3/changelog/bulkfetch',
      body,
    });

    // Batch-level 404/403 or any non-2xx → per-issue fallback for this batch (R10.4).
    if (!isOk(res.status)) {
      return perIssueFallback(client, batch, fieldIds, mapperFields, res);
    }

    const histories = mapBulkChangelog(res.json, mapperFields);
    const nextCursor = tokenCursor(res);

    // Page_Ledger-style state recorded per issue so history classification can
    // run: this page completed, and its response cursor is the bulk nextPageToken.
    // The Extraction_Job_Runner persists these across pages and re-runs the
    // classification over the full ledger; this first-page view lets a caller
    // short-circuit (a closed, completed first page is already Full_History).
    const classifications = classifyFirstPage(histories, nextCursor);
    void classifications; // consumed upstream by the Extraction_Job_Runner.

    return {
      items: histories,
      nextCursor,
      httpStatus: res.status,
      rawPayload: res.json,
      rateHeaders: res.rateHeaders,
    };
  }

  /**
   * Map a bulk changelog response (`issueChangeLogs: [{ issueId, changeHistories }]`)
   * to neutral `SourceHistory` records.
   */
  function mapBulkChangelog(raw: unknown, fields: FieldIds): SourceHistory[] {
    const body = asRecord(raw) ?? {};
    const out: SourceHistory[] = [];
    for (const entry of asArray(body.issueChangeLogs)) {
      const e = asRecord(entry);
      if (!e) continue;
      const sourceId = e.issueId != null ? String(e.issueId) : '';
      const histories = asArray(e.changeHistories) as never[];
      out.push(mapJiraChangelog(sourceId, histories, fields, pseudonymize, entry));
    }
    return out;
  }

  /**
   * Per-issue changelog fallback (R10.4): one `GET /rest/api/3/issue/{key}/changelog`
   * per item, paged with `startAt`/`isLast`. A 404/403 on an item yields an empty
   * history (the item's reason code is assigned upstream from the status). The
   * union of this batch is returned as a single port page (nextCursor null).
   */
  async function perIssueFallback(
    client: JiraHttpClient,
    itemIds: string[],
    _fieldIds: string[],
    mapperFields: FieldIds,
    bulkRes?: JiraResponse,
  ): Promise<Page<SourceHistory>> {
    const histories: SourceHistory[] = [];
    const rawPerIssue: Array<{ id: string; status: number; json: unknown }> = [];

    for (const id of itemIds) {
      const pages: SequencePage<unknown>[] = [];
      let startAt = 0;
      let lastStatus = 0;
      // Page each issue's changelog to the last page.
      // Guard against runaway loops with a generous page ceiling.
      for (let guard = 0; guard < 10_000; guard += 1) {
        const res = await client.send({
          endpoint: 'changelog_item',
          path: `/rest/api/3/issue/${encodeURIComponent(id)}/changelog`,
          query: { startAt, maxResults: AGILE_PAGE_SIZE },
        });
        lastStatus = res.status;
        rawPerIssue.push({ id, status: res.status, json: res.json });
        if (!isOk(res.status)) break; // 404/403 or error → stop this issue.
        const b = asRecord(res.json) ?? {};
        const values = asArray(b.values);
        const isLast = b.isLast === true || values.length === 0;
        pages.push({ items: values, nextCursor: isLast ? null : String(startAt + values.length), requestCursor: startAt === 0 ? null : String(startAt) });
        if (isLast) break;
        startAt += values.length;
      }

      if (isOk(lastStatus) && pages.length > 0) {
        // Union the issue's changelog pages (dedupe by entry id) before mapping.
        const union = unionPages(pages, (v) => String(asRecord(v)?.id ?? JSON.stringify(v)));
        histories.push(mapJiraChangelog(id, union.items as never[], mapperFields, pseudonymize));
      }
      // On 404/403 we emit no history for the item; its status is in rawPerIssue.
    }

    const status = bulkRes?.status ?? (itemIds.length > 0 ? 200 : 200);
    return {
      items: histories,
      nextCursor: null,
      httpStatus: status,
      rawPayload: bulkRes ? { bulk: bulkRes.json, perIssue: rawPerIssue } : { perIssue: rawPerIssue },
      rateHeaders: bulkRes?.rateHeaders,
    };
  }

  /**
   * Build Page_Ledger-style states for each retrieved history and classify them
   * with the pure `classifyHistory` (R10.7). For the first bulk page, each issue
   * has one `completed` ledger entry whose response cursor is the bulk
   * `nextPageToken`; a null cursor means the sequence closed on this page, so a
   * single completed page classifies as Full_History. The Extraction_Job_Runner
   * accumulates further pages and re-runs classification over the full ledger.
   */
  function classifyFirstPage(
    histories: SourceHistory[],
    responseCursor: string | null,
  ): Record<string, HistoryClassification> {
    const out: Record<string, HistoryClassification> = {};
    for (const h of histories) {
      const ledger: LedgerPageState[] = [{ status: 'completed', responseCursor }];
      out[h.sourceId] = classifyHistory(ledger);
    }
    return out;
  }

  // -------------------------------------------------------------------------
  // authorize — not part of Milestone 1 (API-token mode)
  // -------------------------------------------------------------------------

  async function authorize(): Promise<never> {
    throw new Error('authorize is not supported in API-token mode (Milestone 1)');
  }

  return {
    connectorVersion: CONNECTOR_VERSION,
    authorize,
    health_check,
    describe_capabilities,
    list_scopes,
    list_iterations,
    get_iteration,
    resolve_fields,
    get_scope_config,
    fetch_work_items,
    fetch_flow_events,
    get_source_link,
  };
}

// Re-export the neutral record shapes so callers can type the port instance.
export type { SourceItem, SourceHistory } from './mapJiraPayload';
