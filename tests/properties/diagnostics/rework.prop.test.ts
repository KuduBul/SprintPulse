/**
 * Rework property tests (tasks 6.8, 6.9) for `core/calculator/rework.ts`.
 *
 *  - Property 57: Rework classification matches the reference (numRuns 200)
 *                 (R20.1, R20.3, R20.4, R20.5, R20.6, R20.10)
 *  - Property 58: Rework metamorphic invariance (R20.2, R20.3, R20.7)
 *
 * Design statements (authoritative, design.md):
 *   P57 — "...each in-window transition (after blocked-detour collapse) is
 *          classified exactly as a reference classifier applying: unmapped →
 *          `unknown`; into cancelled → not rework; same Stage → not rework;
 *          override → include/exclude; terminal-or-cancelled source to
 *          not-started/active/testing → `reopen`; testing to active/not-started
 *          → `returned_from_testing`; otherwise backward iff the target
 *          Stage_Rank is lower; and the count is `unknown` with a lower bound
 *          when any classification is `unknown`."
 *   P58 — "...relabelling statuses within the same Stage leaves the rework count
 *          unchanged, and inserting a blocked detour between two events whose
 *          statuses map to the same Stage leaves the count unchanged."
 *
 * The reference model below is written independently of the implementation
 * (its own detour walk + classifier) so P57 is a genuine cross-check, not a
 * self-comparison.
 */
import { describe, it, expect } from 'vitest';
import fc from 'fast-check';
import {
  computeRework,
  type ReworkConfig,
  type ReworkInput,
} from '@/lib/diagnostics/core/calculator/rework';
import type { BackwardOverride, FlowEvent, Instant, RankedStage, Stage } from '@/lib/diagnostics/core/types';

const inst = (utcMs: number): Instant => ({ utcMs, sourceOffset: '+00:00' });

// ---------------------------------------------------------------------------
// A small fixed status universe spanning every Stage plus an unmapped status.
// ---------------------------------------------------------------------------

/** status ID → Stage, used to BUILD the config and the reference model. */
const STATUS_STAGE: Record<string, Stage> = {
  ns1: 'not_started',
  ns2: 'not_started',
  ac1: 'active',
  ac2: 'active',
  te1: 'testing',
  bl1: 'blocked',
  bl2: 'blocked',
  tm1: 'terminal',
  cx1: 'terminal', // cancelled (Stage terminal), kept in cancelled set
  um1: 'unmapped',
};

const CANCELLED = ['cx1'];

function buildConfig(overrides: BackwardOverride[]): ReworkConfig {
  const sets = {
    not_started: ['ns1', 'ns2'],
    active: ['ac1', 'ac2'],
    testing: ['te1'],
    blocked: ['bl1', 'bl2'],
    terminal: ['tm1'],
    cancelled: CANCELLED,
  };
  const stageRanks: Record<RankedStage, number> = {
    not_started: 0,
    active: 1,
    testing: 2,
    blocked: 3, // blocked rank is irrelevant to backward comparison (collapsed away)
    terminal: 4,
  };
  return { sets, stageRanks, backwardOverrides: overrides };
}

const statusIdArb = fc.constantFrom(...Object.keys(STATUS_STAGE));

/** A status_change transition between two statuses at a time. */
interface SC {
  from: string;
  to: string;
  at: number;
}

const scArb: fc.Arbitrary<SC> = fc.record({
  from: statusIdArb,
  to: statusIdArb,
  at: fc.integer({ min: 0, max: 20_000 }),
});

function toFlowEvents(scs: SC[]): FlowEvent[] {
  return scs
    .slice()
    .sort((a, b) => a.at - b.at)
    .map((sc, i) => ({
      id: `sc-${i}-${sc.from}-${sc.to}-${sc.at}`,
      workItemId: 'W1',
      type: 'status_change' as const,
      at: inst(sc.at),
      entryId: `${sc.at}-${i}`,
      position: i,
      from: sc.from,
      to: sc.to,
      actor: null,
    }));
}

const overridesArb: fc.Arbitrary<BackwardOverride[]> = fc.array(
  fc.record({
    fromStatusId: statusIdArb,
    toStatusId: statusIdArb,
    include: fc.boolean(),
  }),
  { maxLength: 3 },
);

// ---------------------------------------------------------------------------
// Independent reference model (does NOT call the implementation)
// ---------------------------------------------------------------------------

type RefClass = 'reopen' | 'returned_from_testing' | 'backward' | 'not_backward' | 'unknown';

interface RefEndpoint {
  stage: Stage;
  statusId: string;
}

function refClassify(src: RefEndpoint, tgt: RefEndpoint, config: ReworkConfig): RefClass {
  if (src.stage === 'unmapped' || tgt.stage === 'unmapped') return 'unknown'; // R20.6
  if (config.sets.cancelled.includes(tgt.statusId)) return 'not_backward'; // R20.10
  if (src.stage === tgt.stage) return 'not_backward'; // R20.2

  const fromTerminalish = src.stage === 'terminal' || config.sets.cancelled.includes(src.statusId);
  const kind: RefClass =
    fromTerminalish && ['not_started', 'active', 'testing'].includes(tgt.stage)
      ? 'reopen'
      : src.stage === 'testing' && ['active', 'not_started'].includes(tgt.stage)
        ? 'returned_from_testing'
        : 'backward';

  const ov = config.backwardOverrides.find(
    (o) => o.fromStatusId === src.statusId && o.toStatusId === tgt.statusId,
  );
  if (ov) return ov.include ? kind : 'not_backward'; // R20.1
  if (kind !== 'backward') return kind; // R20.4, R20.5
  const sRank = config.stageRanks[src.stage as RankedStage];
  const tRank = config.stageRanks[tgt.stage as RankedStage];
  return tRank < sRank ? 'backward' : 'not_backward'; // R20.1
}

interface RefResult {
  known: boolean;
  classified: number; // the lower bound
}

/** Reference rework walk with blocked-detour collapse (R20.3, R20.8). */
function refRework(
  scs: SC[],
  config: ReworkConfig,
  window: { start: number; end: number },
  historyState: 'full' | 'partial',
): RefResult {
  const stageOf = (id: string): Stage => STATUS_STAGE[id] ?? 'unmapped';
  const sorted = [...scs].sort((a, b) => a.at - b.at);
  let detourFrom: RefEndpoint | null = null;
  let classified = 0;
  let unknownSeen = false;

  for (const e of sorted) {
    const fs = stageOf(e.from);
    const ts = stageOf(e.to);

    if (ts === 'blocked' && fs !== 'blocked') {
      detourFrom = { stage: fs, statusId: e.from };
      continue;
    }
    if (ts === 'blocked') continue; // blocked → blocked

    let src: RefEndpoint = { stage: fs, statusId: e.from };
    if (fs === 'blocked') {
      if (!detourFrom) continue; // detour with no "stage before"
      src = detourFrom;
      detourFrom = null;
    }

    if (!(e.at > window.start && e.at <= window.end)) continue; // R20.8

    const c = refClassify(src, { stage: ts, statusId: e.to }, config);
    if (c === 'unknown') unknownSeen = true;
    else if (c !== 'not_backward') classified += 1;
  }

  return { known: historyState === 'full' && !unknownSeen, classified };
}

// ---------------------------------------------------------------------------
// Input arbitrary
// ---------------------------------------------------------------------------

interface Scenario {
  scs: SC[];
  overrides: BackwardOverride[];
  window: { start: number; end: number };
  historyState: 'full' | 'partial';
}

const scenarioArb: fc.Arbitrary<Scenario> = fc
  .record({
    scs: fc.array(scArb, { maxLength: 8 }),
    overrides: overridesArb,
    windowStart: fc.integer({ min: -1, max: 10_000 }),
    windowEnd: fc.integer({ min: 0, max: 25_000 }),
    historyState: fc.constantFrom<'full' | 'partial'>('full', 'partial'),
  })
  .map(({ scs, overrides, windowStart, windowEnd, historyState }) => ({
    scs,
    overrides,
    window: { start: Math.min(windowStart, windowEnd), end: Math.max(windowStart, windowEnd) },
    historyState,
  }));

function toInput(s: Scenario): ReworkInput {
  return {
    item: { currentStatusId: 'ac1' },
    events: toFlowEvents(s.scs),
    config: buildConfig(s.overrides),
    window: s.window,
    historyState: s.historyState,
  };
}

// ---------------------------------------------------------------------------
// Property 57: Rework classification matches the reference (numRuns 200)
// ---------------------------------------------------------------------------

describe('Property 57: Rework classification matches the reference (R20.1,3,4,5,6,10)', () => {
  it('count, lowerBound and hasRework agree with an independent reference model', () => {
    fc.assert(
      fc.property(scenarioArb, (scenario) => {
        const result = computeRework(toInput(scenario));
        const ref = refRework(scenario.scs, buildConfig(scenario.overrides), scenario.window, scenario.historyState);

        // Lower bound (classified backward transitions) always matches (R20.6, R20.9).
        expect(result.lowerBound).toBe(ref.classified);

        if (ref.known) {
          // Full history, no unmapped in-window endpoint → exact count.
          expect(result.count).toEqual({ known: true, value: ref.classified });
          expect(result.hasRework).toEqual({ known: true, value: ref.classified > 0 });
        } else {
          // Unknown count, lower bound retained, never a count of 0 (R20.6, R20.9).
          expect(result.count.known).toBe(false);
          if (ref.classified > 0) {
            // A classified backward move makes incidence known-true even when the count is unknown (D10).
            expect(result.hasRework).toEqual({ known: true, value: true });
          } else {
            expect(result.hasRework.known).toBe(false);
          }
        }

        // The number of reported transitions equals the classified count.
        expect(result.transitions.length).toBe(ref.classified);
      }),
      { numRuns: 200 },
    );
  });

  it('every transition into a cancelled status is excluded, whatever the source rank (R20.10)', () => {
    // from terminal (rank 4) to cancelled target cx1 (would be reopen) must NOT count.
    const scs: SC[] = [{ from: 'tm1', to: 'cx1', at: 100 }];
    const result = computeRework({
      item: { currentStatusId: 'tm1' },
      events: toFlowEvents(scs),
      config: buildConfig([]),
      window: { start: 0, end: 1000 },
      historyState: 'full',
    });
    expect(result.count).toEqual({ known: true, value: 0 });
    expect(result.hasRework).toEqual({ known: true, value: false });
  });

  it('unmapped in-window endpoint → unknown count with lower bound retained (R20.6)', () => {
    // A genuine backward move (testing→active) plus an unmapped-target move in window.
    const scs: SC[] = [
      { from: 'te1', to: 'ac1', at: 100 }, // returned_from_testing → classified
      { from: 'ac1', to: 'um1', at: 200 }, // unmapped target → unknown
    ];
    const result = computeRework({
      item: { currentStatusId: 'ac1' },
      events: toFlowEvents(scs),
      config: buildConfig([]),
      window: { start: 0, end: 1000 },
      historyState: 'full',
    });
    expect(result.count.known).toBe(false);
    expect(result.lowerBound).toBe(1);
    expect(result.hasRework).toEqual({ known: true, value: true });
  });
});

// ---------------------------------------------------------------------------
// Property 58: Rework metamorphic invariance (R20.2, R20.3, R20.7)
// ---------------------------------------------------------------------------

/** Known mapped status IDs grouped by Stage, for same-Stage relabelling. */
const STATUS_BY_STAGE: Record<string, string[]> = {
  not_started: ['ns1', 'ns2'],
  active: ['ac1', 'ac2'],
  testing: ['te1'],
  blocked: ['bl1', 'bl2'],
  terminal: ['tm1'],
};

/** Deterministically pick a same-Stage sibling (keeps cancelled status cx1 fixed). */
function relabelSameStage(id: string, pick: number): string {
  if (CANCELLED.includes(id) || id === 'um1') return id;
  const stage = STATUS_STAGE[id];
  const siblings = STATUS_BY_STAGE[stage] ?? [id];
  return siblings[pick % siblings.length] ?? id;
}

describe('Property 58: Rework metamorphic invariance (R20.2, R20.3, R20.7)', () => {
  it('relabelling statuses within the same Stage leaves the count unchanged (R20.7)', () => {
    fc.assert(
      fc.property(
        fc.array(scArb, { maxLength: 8 }),
        overridesArb.filter((ovs) => ovs.length === 0), // overrides are status-ID specific; exclude them here
        fc.integer({ min: 0, max: 7 }),
        fc.integer({ min: -1, max: 25_000 }),
        fc.integer({ min: 0, max: 25_000 }),
        (scs, _noOverrides, pick, w0, w1) => {
          const window = { start: Math.min(w0, w1), end: Math.max(w0, w1) };
          const config = buildConfig([]);
          const base = computeRework({
            item: { currentStatusId: 'ac1' },
            events: toFlowEvents(scs),
            config,
            window,
            historyState: 'full',
          });
          const relabelled = scs.map((sc) => ({
            from: relabelSameStage(sc.from, pick),
            to: relabelSameStage(sc.to, pick),
            at: sc.at,
          }));
          const after = computeRework({
            item: { currentStatusId: relabelSameStage('ac1', pick) },
            events: toFlowEvents(relabelled),
            config,
            window,
            historyState: 'full',
          });
          // Same-Stage relabelling preserves every Stage, so the count is invariant.
          expect(after.count).toEqual(base.count);
          expect(after.lowerBound).toBe(base.lowerBound);
        },
      ),
      { numRuns: 200 },
    );
  });

  it('inserting a blocked detour between two same-Stage events leaves the count unchanged (R20.3, R20.7)', () => {
    // The metamorphic claim is about one controlled pair of same-Stage events:
    // `x -> y` (x, y both in `stage`) versus `x -> bl -> y` where the detour
    // collapses back to `x -> y` (R20.3). Surrounding context is a prefix built
    // from a LEADING transition INTO `x` (no blocked statuses), so no unrelated
    // detour bookkeeping can interfere. Both variants share the identical
    // prefix, so the count must be identical.
    fc.assert(
      fc.property(
        fc.constantFrom('not_started', 'active', 'testing', 'terminal'),
        // Optional leading non-blocked status the item sits in before entering `x`.
        fc.constantFrom('ns1', 'ac1', 'te1', 'tm1'),
        fc.constantFrom('bl1', 'bl2'),
        (stageName, lead, blockedStatus) => {
          const siblings = STATUS_BY_STAGE[stageName];
          const x = siblings[0];
          const y = siblings[siblings.length - 1];
          const config = buildConfig([]);
          const window = { start: -1, end: 30_000 };

          // Shared prefix: lead -> x at t=1000.
          const prefix: SC[] = [{ from: lead, to: x, at: 1_000 }];

          // Baseline: ... -> x -> y (same Stage; never rework by R20.2).
          const baseScs: SC[] = [...prefix, { from: x, to: y, at: 10_000 }];
          const base = computeRework({
            item: { currentStatusId: lead },
            events: toFlowEvents(baseScs),
            config,
            window,
            historyState: 'full',
          });

          // Detour inserted between x and y: x -> blocked -> y, collapses to x -> y.
          const detourScs: SC[] = [
            ...prefix,
            { from: x, to: blockedStatus, at: 10_000 },
            { from: blockedStatus, to: y, at: 11_000 },
          ];
          const withDetour = computeRework({
            item: { currentStatusId: lead },
            events: toFlowEvents(detourScs),
            config,
            window,
            historyState: 'full',
          });

          expect(withDetour.count).toEqual(base.count);
          expect(withDetour.lowerBound).toBe(base.lowerBound);
        },
      ),
      { numRuns: 200 },
    );
  });
});
