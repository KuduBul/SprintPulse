// @vitest-environment node
/**
 * Connector_Port contract run for the rate-limited-replay and paginated-changelog
 * golden fixtures (task 27.4, R31.7, R10.3, R12.1). Synthetic data only.
 *
 * Each fixture's recorded `transport/` pages are served to the real Jira adapter
 * by a fake transport on a fake clock (see `contractHarness.ts`). We check that
 * every changelog entry arrives exactly once, that the histories classify as
 * Full_History from the page ledger, that each 429's `Retry-After` was waited out,
 * that the member-search JQL stayed unquoted, and that the throttled replay's
 * outputs equal the unthrottled replay's, the golden pipeline's and the recorded
 * `expected.json`.
 */
import { describe, expect, it } from 'vitest';

import { evaluateEvidence } from '@/lib/diagnostics/core/index';
import { classifyHistory } from '@/lib/diagnostics/core/pagination';

import {
  replayThroughAdapter,
  type ReplayResult,
  type ThrottleRecord,
} from '../../fixtures/diagnostics/contractHarness';
import {
  diffFields,
  discoverScenarios,
  formatDiffs,
  loadExpected,
  readScenarioJson,
  runScenario,
  toExpected,
  type Scenario,
} from '../../fixtures/diagnostics/harness';

function scenarioNamed(name: string): Scenario {
  const found = discoverScenarios().find((s) => s.name === name);
  if (!found) throw new Error(`Fixture ${name} not found`);
  return found;
}

/** Entry IDs recorded in the fixture's merged `source/changelogs.json`. */
function recordedEntryIds(scenario: Scenario): string[] {
  const file = readScenarioJson<{ changelogs: Array<{ entries: Array<{ id: string }> }> }>(
    scenario,
    'source/changelogs.json',
  );
  return file.changelogs.flatMap((c) => c.entries.map((e) => String(e.id)));
}

function recordedIssueIds(scenario: Scenario): string[] {
  const file = readScenarioJson<{ issues: Array<{ id: string }> }>(scenario, 'source/issues.json');
  return file.issues.map((i) => i.id);
}

/** Throttles whose next request arrived before `Retry-After` had elapsed. */
function unhonoured(throttles: ThrottleRecord[]): ThrottleRecord[] {
  return throttles.filter(
    (t) => t.nextRequestAt === null || t.nextRequestAt - t.sentAt < t.retryAfterMs,
  );
}

function outputOf(result: ReplayResult) {
  return toExpected(evaluateEvidence(result.input));
}

describe.each(['rate-limited-replay', 'paginated-changelog'])('%s contract replay', (name) => {
  const scenario = scenarioNamed(name);

  it('returns every changelog entry exactly once across all pages', async () => {
    const replay = await replayThroughAdapter(scenario, { throttled: false });
    const expected = recordedEntryIds(scenario).sort();
    expect(new Set(expected).size).toBe(expected.length);
    expect([...replay.rawEntryIds].sort()).toEqual(expected);
    expect([...replay.mappedEntryIds].sort()).toEqual(expected);
  });

  it('returns each candidate Work_Item exactly once', async () => {
    const replay = await replayThroughAdapter(scenario, { throttled: false });
    expect(replay.items.map((i) => i.sourceId).sort()).toEqual(recordedIssueIds(scenario).sort());
  });

  it('classifies every history as Full_History from the page ledger', async () => {
    const replay = await replayThroughAdapter(scenario, { throttled: false });
    for (const item of replay.items) {
      const pages = replay.ledger[item.sourceId] ?? [];
      expect(pages.length).toBeGreaterThan(0);
      expect(pages.every((p) => p.status === 'completed')).toBe(true);
      expect(pages[pages.length - 1]?.responseCursor).toBeNull();
      expect(classifyHistory(pages).state).toBe('full');
      expect(replay.historyState[item.sourceId]).toBe('full');
    }
  });

  it('serves each recorded page once and keeps the member-search JQL unquoted', async () => {
    const replay = await replayThroughAdapter(scenario, { throttled: true });
    const keys = replay.log.served.map((s) => `${s.path}|${s.cursor ?? ''}`);
    expect(new Set(keys).size).toBe(keys.length);
    expect(replay.log.jqls.length).toBeGreaterThan(0);
    for (const jql of replay.log.jqls) expect(jql).toBe('cf[10020] = 201');
  });

  it('produces the same outputs throttled and unthrottled, and as the golden pipeline', async () => {
    const unthrottled = await replayThroughAdapter(scenario, { throttled: false });
    const throttled = await replayThroughAdapter(scenario, { throttled: true });
    const throttledOut = outputOf(throttled);

    for (const [label, other] of [
      ['unthrottled replay', outputOf(unthrottled)],
      ['golden pipeline (source/)', toExpected(runScenario(scenario))],
      ['recorded expected.json', loadExpected(scenario)],
    ] as const) {
      const diffs = diffFields(throttledOut, other);
      if (diffs.length > 0) throw new Error(`${label}: ${formatDiffs(name, diffs)}`);
    }
  });
});

describe('rate-limited-replay Retry-After handling (R12.1, R31.7)', () => {
  const scenario = scenarioNamed('rate-limited-replay');

  it('records the scripted 429 responses with their Retry-After values', async () => {
    const replay = await replayThroughAdapter(scenario, { throttled: true });
    expect(replay.log.throttles.map((t) => [t.path, t.cursor, t.status, t.retryAfterHeader])).toEqual([
      ['/rest/api/3/search/jql', 'search-page-2', 429, '7'],
      ['/rest/api/3/changelog/bulkfetch', null, 429, '3'],
      ['/rest/api/3/changelog/bulkfetch', 'changelog-page-2', 429, '2'],
      ['/rest/api/3/changelog/bulkfetch', 'changelog-page-2', 429, '5'],
    ]);
  });

  it('waits at least the Retry-After duration before the next request', async () => {
    const replay = await replayThroughAdapter(scenario, { throttled: true });
    expect(replay.waits.map((w) => w.waitedMs)).toEqual([7000, 3000, 2000, 5000]);
    expect(unhonoured(replay.log.throttles)).toEqual([]);
    for (const t of replay.log.throttles) {
      expect((t.nextRequestAt ?? 0) - t.sentAt).toBeGreaterThanOrEqual(t.retryAfterMs);
    }
    // The fake clock moved by exactly the waits and nothing else.
    expect(replay.clock.now() - replay.startedAt).toBe(17_000);
  });

  it('the unthrottled replay never waits', async () => {
    const replay = await replayThroughAdapter(scenario, { throttled: false });
    expect(replay.log.throttles).toEqual([]);
    expect(replay.waits).toEqual([]);
    expect(replay.clock.now()).toBe(replay.startedAt);
  });

  it('detects a limiter that retries without waiting', async () => {
    const replay = await replayThroughAdapter(scenario, { throttled: true, ignoreRetryAfter: true });
    expect(unhonoured(replay.log.throttles).length).toBe(replay.log.throttles.length);
  });
});

describe('paginated-changelog pages (R10.3, R10.7)', () => {
  const scenario = scenarioNamed('paginated-changelog');

  it('has more than 100 entries for one Work_Item over three linked pages', async () => {
    const replay = await replayThroughAdapter(scenario, { throttled: false });
    expect(recordedEntryIds(scenario).length).toBeGreaterThan(100);
    expect(replay.ledger['10001']?.map((p) => p.responseCursor)).toEqual([
      'changelog-page-2',
      'changelog-page-3',
      null,
    ]);
    expect(replay.histories).toHaveLength(1);
    expect(replay.histories[0]?.entries).toHaveLength(130);
  });

  it('keeps entries in recorded order with epoch-millisecond timestamps parsed', async () => {
    const replay = await replayThroughAdapter(scenario, { throttled: false });
    const entries = replay.histories[0]?.entries ?? [];
    const times = entries.map((e) => e.at.utcMs);
    expect([...times].sort((a, b) => a - b)).toEqual(times);
    expect(entries[0]?.entryId).toBe('70001');
    expect(entries[129]?.entryId).toBe('70130');
  });
});
