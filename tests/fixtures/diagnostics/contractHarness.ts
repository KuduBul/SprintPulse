/**
 * Connector_Port contract harness for the rate-limited-replay and
 * paginated-changelog golden fixtures (task 27.4, R31.7, R10.3, R12.1).
 *
 * It drives the REAL Jira adapter (`createJiraAdapter`, the http client and the
 * payload mapper) against a fake transport that serves a fixture's recorded
 * pages from `transport/*.json`, on a fake clock:
 *
 *   - the fake transport asserts what the adapter sends (the member-search JQL
 *     must be `cf[NNNNN] = <unquoted numeric id>`, the bulk body carries the
 *     status, Sprint and Flagged field IDs, and nothing asks for
 *     `expand=changelog`);
 *   - it replays the fixture's `rateLimitScript`, answering 429 with a
 *     `Retry-After` header before the recorded page, and records when each 429
 *     was sent and when the next request arrived;
 *   - a stand-in for the Rate_Limiter (`createRetryAfterFetch`) sleeps on the
 *     fake clock for the `Retry-After` duration and retries. The production
 *     limiter persists its resume time in Postgres, which a pure contract test
 *     cannot use; this stand-in implements the same wait contract (R12.1)
 *     using the real `parseRetryAfter`.
 *
 * Nothing here sleeps in real time or reads the wall clock.
 *
 * Payload shapes are the real Jira Cloud ones: search `created` / `updated` are
 * ISO strings with a colon-less offset, bulk changelog `created` is an
 * epoch-milliseconds number, Sprint values are objects with numeric `id`.
 */
import { createJiraAdapter } from '@/lib/diagnostics/connectors/jira/jiraAdapter';
import type { SourceHistory, SourceItem } from '@/lib/diagnostics/connectors/jira/mapJiraPayload';
import type { ConnectorContext } from '@/lib/diagnostics/connectors/port';
import { parseRetryAfter } from '@/lib/diagnostics/core/backoff';
import { normalize } from '@/lib/diagnostics/core/normalizer';
import { classifyHistory, type LedgerPageState } from '@/lib/diagnostics/core/pagination';
import type {
  EvidenceInput,
  HistoryState,
  TeamConfiguration,
} from '@/lib/diagnostics/core/types';

import {
  buildEvidenceInputFrom,
  fixturePseudonymize,
  loadRateLimitScript,
  readScenarioJson,
  type RateLimitStep,
  type Scenario,
} from './harness';

const SITE = 'https://example.atlassian.net';
const SEARCH_PATH = '/rest/api/3/search/jql';
const BULK_PATH = '/rest/api/3/changelog/bulkfetch';

// ---------------------------------------------------------------------------
// Fake clock
// ---------------------------------------------------------------------------

/** A clock that only moves when something sleeps on it. */
export interface FakeClock {
  now(): number;
  sleep(ms: number): Promise<void>;
}

export function createFakeClock(startMs: number): FakeClock {
  let current = startMs;
  return {
    now: () => current,
    sleep: async (ms) => {
      current += Math.max(0, ms);
    },
  };
}

// ---------------------------------------------------------------------------
// Recorded transport
// ---------------------------------------------------------------------------

interface RecordedPage {
  cursor: string | null;
  body: unknown;
}

interface SearchTransport {
  jql: string;
  pages: RecordedPage[];
}

interface ChangelogTransport {
  issueIdsOrKeys: string[];
  pages: RecordedPage[];
}

/** One 429/503 the fake transport sent, and when the next request arrived. */
export interface ThrottleRecord {
  path: string;
  cursor: string | null;
  status: number;
  retryAfterHeader: string;
  retryAfterMs: number;
  sentAt: number;
  /** Fake-clock time of the next request to the site; null until one arrives. */
  nextRequestAt: number | null;
}

export interface TransportLog {
  /** Every request in order, including the throttled attempts. */
  requests: Array<{ path: string; cursor: string | null; at: number }>;
  /** Pages actually served (200), in order. */
  served: Array<{ path: string; cursor: string | null }>;
  throttles: ThrottleRecord[];
  /** JQL strings seen on member searches. */
  jqls: string[];
}

interface FakeTransport {
  fetchImpl: typeof fetch;
  log: TransportLog;
}

function jsonResponse(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json', ...headers },
  });
}

/** Fails loudly when the adapter sends something the contract forbids. */
function assertContract(condition: boolean, message: string): void {
  if (!condition) throw new Error(`Connector contract violation: ${message}`);
}

function createFakeTransport(
  search: SearchTransport,
  changelog: ChangelogTransport,
  script: RateLimitStep[],
  clock: FakeClock,
): FakeTransport {
  const log: TransportLog = { requests: [], served: [], throttles: [], jqls: [] };
  const consumed = new Map<string, number>();

  const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input));
    const path = url.pathname;
    const body: Record<string, unknown> =
      typeof init?.body === 'string' ? (JSON.parse(init.body) as Record<string, unknown>) : {};
    const cursor = typeof body.nextPageToken === 'string' ? body.nextPageToken : null;
    const at = clock.now();

    assertContract(url.origin === SITE, `unexpected site ${url.origin}`);
    assertContract(!url.searchParams.has('expand'), 'expand must not be sent');
    assertContract(!('expand' in body), 'expand must not be sent in a body');

    // The previous 429 is satisfied only if this request came late enough.
    for (const t of log.throttles) if (t.nextRequestAt === null) t.nextRequestAt = at;
    log.requests.push({ path, cursor, at });

    // Scripted throttling, in order, before the recorded page.
    const key = `${path}|${cursor ?? ''}`;
    const steps = script.find((s) => s.path === path && s.cursor === cursor)?.responses ?? [];
    const used = consumed.get(key) ?? 0;
    const step = steps[used];
    if (step) {
      consumed.set(key, used + 1);
      log.throttles.push({
        path,
        cursor,
        status: step.status,
        retryAfterHeader: step.retryAfter,
        retryAfterMs: Number(step.retryAfter) * 1000,
        sentAt: at,
        nextRequestAt: null,
      });
      return jsonResponse({ message: 'Rate limit exceeded' }, step.status, {
        'Retry-After': step.retryAfter,
      });
    }

    if (path === SEARCH_PATH) {
      const jql = String(body.jql ?? '');
      log.jqls.push(jql);
      // A quoted number is read by Jira as a Sprint NAME, so it must stay bare.
      assertContract(/^cf\[\d+\] = \d+$/.test(jql), `member JQL must be unquoted: ${jql}`);
      assertContract(jql === search.jql, `unexpected JQL: ${jql}`);
      const page = search.pages.find((p) => p.cursor === cursor);
      assertContract(page !== undefined, `no recorded search page for cursor ${cursor}`);
      log.served.push({ path, cursor });
      return jsonResponse(page?.body);
    }

    if (path === BULK_PATH) {
      assertContract(
        JSON.stringify(body.issueIdsOrKeys) === JSON.stringify(changelog.issueIdsOrKeys),
        `unexpected bulk batch ${JSON.stringify(body.issueIdsOrKeys)}`,
      );
      const fieldIds = (body.fieldIds as string[] | undefined) ?? [];
      for (const required of ['status', 'customfield_10020', 'customfield_10021']) {
        assertContract(fieldIds.includes(required), `bulk fieldIds missing ${required}`);
      }
      const page = changelog.pages.find((p) => p.cursor === cursor);
      assertContract(page !== undefined, `no recorded changelog page for cursor ${cursor}`);
      log.served.push({ path, cursor });
      return jsonResponse(page?.body);
    }

    return jsonResponse({}, 404);
  }) as typeof fetch;

  return { fetchImpl, log };
}

// ---------------------------------------------------------------------------
// Rate_Limiter stand-in
// ---------------------------------------------------------------------------

export interface WaitRecord {
  path: string;
  status: number;
  /** Fake-clock milliseconds slept for this response. */
  waitedMs: number;
}

/**
 * Wraps a fetch so that a 429/503 carrying a parseable `Retry-After` is waited
 * out on the fake clock and then retried (R12.1). A throttled response without a
 * usable header is a contract failure here: the fixtures always record one.
 */
export function createRetryAfterFetch(
  inner: typeof fetch,
  clock: FakeClock,
  waits: WaitRecord[],
  maxAttempts = 10,
): typeof fetch {
  return (async (input: RequestInfo | URL, init?: RequestInit) => {
    for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
      const response = await inner(input, init);
      if (response.status !== 429 && response.status !== 503) return response;
      const waitMs = parseRetryAfter(response.headers.get('retry-after'), new Date(clock.now()));
      if (waitMs === null) throw new Error('Throttled response without a usable Retry-After');
      waits.push({ path: new URL(String(input)).pathname, status: response.status, waitedMs: waitMs });
      await clock.sleep(waitMs);
    }
    throw new Error(`Still throttled after ${maxAttempts} attempts`);
  }) as typeof fetch;
}

// ---------------------------------------------------------------------------
// Replay through the adapter
// ---------------------------------------------------------------------------

export interface ReplayResult {
  items: SourceItem[];
  histories: SourceHistory[];
  /** Per Work_Item changelog ledger pages, in request order (R10.6, R10.7). */
  ledger: Record<string, LedgerPageState[]>;
  /** Changelog entry IDs exactly as the pages carried them (raw payload). */
  rawEntryIds: string[];
  /** Changelog entry IDs the adapter returned, across all pages. */
  mappedEntryIds: string[];
  historyState: Record<string, HistoryState>;
  waits: WaitRecord[];
  log: TransportLog;
  clock: FakeClock;
  startedAt: number;
  input: EvidenceInput;
}

function makeContext(config: TeamConfiguration): ConnectorContext {
  return {
    connectionId: 'conn-1',
    tenantKey: 'tenant-1',
    credentials: {
      mode: 'api_token',
      siteUrl: SITE,
      email: 'person-a@example.invalid',
      apiToken: 'synthetic-token',
    },
    fields: {
      iterationFieldId: config.iterationFieldId,
      blockingFieldId: config.blockingFieldId,
    },
  };
}

/** Page through member search and bulk changelog with the real adapter. */
export async function replayThroughAdapter(
  scenario: Scenario,
  options: {
    throttled: boolean;
    startMs?: number;
    /** Negative control: a limiter that retries at once, without waiting. */
    ignoreRetryAfter?: boolean;
  },
): Promise<ReplayResult> {
  const search = readScenarioJson<SearchTransport>(scenario, 'transport/search-pages.json');
  const changelog = readScenarioJson<ChangelogTransport>(scenario, 'transport/changelog-pages.json');
  const config = readScenarioJson<TeamConfiguration>(scenario, 'config.json');
  const script = options.throttled ? loadRateLimitScript(scenario) : [];

  const startedAt = options.startMs ?? Date.parse('2026-11-28T08:00:00.000Z');
  const realClock = createFakeClock(startedAt);
  const clock: FakeClock = options.ignoreRetryAfter
    ? { now: realClock.now, sleep: async () => undefined }
    : realClock;
  const transport = createFakeTransport(search, changelog, script, clock);
  const waits: WaitRecord[] = [];
  const fetchImpl = createRetryAfterFetch(transport.fetchImpl, clock, waits);
  const adapter = createJiraAdapter({ fetchImpl, pseudonymize: fixturePseudonymize });
  const ctx = makeContext(config);
  const iterationId = readScenarioJson<EvidenceInput>(scenario, 'input.json').iteration.id;

  // 1. Candidate Work_Items: every search page until no nextPageToken (R10.1).
  const items: SourceItem[] = [];
  let cursor: string | null = null;
  for (let guard = 0; guard < 100; guard += 1) {
    const page = await adapter.fetch_work_items(
      ctx,
      config.scopeId,
      { kind: 'iteration_members', iterationId },
      { sequenceKey: 'search', cursor },
    );
    items.push(...page.items);
    if (page.nextCursor === null) break;
    cursor = page.nextCursor;
  }

  // 2. Changelogs: every bulk page until no continuation cursor (R10.3).
  const histories = new Map<string, SourceHistory>();
  const ledger: Record<string, LedgerPageState[]> = {};
  const rawEntryIds: string[] = [];
  cursor = null;
  for (let guard = 0; guard < 100; guard += 1) {
    const page = await adapter.fetch_flow_events(
      ctx,
      { itemIds: items.map((i) => i.sourceId), fieldIds: [], mode: 'bulk' },
      { sequenceKey: 'hist:bulk:0', cursor },
    );
    for (const h of page.items) {
      const merged = histories.get(h.sourceId);
      if (merged) merged.entries.push(...h.entries);
      else histories.set(h.sourceId, { ...h, entries: [...h.entries] });
      (ledger[h.sourceId] ??= []).push({ status: 'completed', responseCursor: page.nextCursor });
    }
    const raw = page.rawPayload as {
      issueChangeLogs?: Array<{ changeHistories?: Array<{ id: string }> }>;
    };
    for (const issue of raw.issueChangeLogs ?? []) {
      for (const entry of issue.changeHistories ?? []) rawEntryIds.push(String(entry.id));
    }
    if (page.nextCursor === null) break;
    cursor = page.nextCursor;
  }

  const historyList = [...histories.values()];
  const historyState: Record<string, HistoryState> = {};
  for (const item of items) {
    historyState[item.sourceId] = classifyHistory(ledger[item.sourceId] ?? []).state;
  }

  const normalized = normalize({ items, histories: historyList, config });
  const input = buildEvidenceInputFrom(
    scenario,
    normalized.workItems,
    normalized.flowEvents,
    historyState,
  );

  return {
    items,
    histories: historyList,
    ledger,
    rawEntryIds,
    mappedEntryIds: historyList.flatMap((h) => h.entries.map((e) => e.entryId)),
    historyState,
    waits,
    log: transport.log,
    clock,
    startedAt,
    input,
  };
}
