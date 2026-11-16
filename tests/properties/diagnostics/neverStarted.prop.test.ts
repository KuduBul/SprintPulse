/**
 * Never-started property test (task 6.11) for `core/calculator/neverStarted.ts`.
 *
 *  - Property 59: Never-started reference model (R21.1, R21.3, R21.4, R21.5)
 *
 * Design statement (authoritative, design.md "Property 59"):
 *   "For any Iteration_Member history and evaluation instant, never started is
 *    exactly one of `true`, `false` or `unknown`; it is `true` or `false` only
 *    for Full_History; it equals a reference model that returns `unknown` for
 *    unmapped statuses as specified, `true` iff the status at the evaluation
 *    instant is not-started and no visited status maps to active, testing or
 *    terminal, and `false` otherwise."
 *
 * The reference model below replays status itself (initial `from` of the first
 * status_change, else currentStatusId, then every status_change.to ≤ evalAt)
 * and classifies against the design pseudocode (design.md "Never started").
 * It does NOT call `computeNeverStarted`, so this is a genuine cross-check. To
 * keep the evaluation instant equal to the As_Of_Time (so the reference does
 * not have to re-derive membership exit instants), the item is always a plain
 * member still in the Iteration at the As_Of_Time.
 */
import { describe, it, expect } from 'vitest';
import fc from 'fast-check';
import {
  computeNeverStarted,
  type NeverStartedInput,
} from '@/lib/diagnostics/core/calculator/neverStarted';
import type { MembershipResult } from '@/lib/diagnostics/core/membership';
import type {
  CapabilityReport,
  FlowEvent,
  HistoryState,
  Instant,
  Stage,
  TeamConfiguration,
  WorkItem,
} from '@/lib/diagnostics/core/types';
import { ALL_CAPABILITIES, known } from '@/lib/diagnostics/core/types';

const inst = (utcMs: number): Instant => ({ utcMs, sourceOffset: '+00:00' });

// ---------------------------------------------------------------------------
// Status universe and config
// ---------------------------------------------------------------------------

const STATUS_STAGE: Record<string, Stage> = {
  ns1: 'not_started',
  ns2: 'not_started',
  ac1: 'active',
  te1: 'testing',
  bl1: 'blocked',
  tm1: 'terminal',
  cx1: 'terminal', // cancelled set member
  um1: 'unmapped',
};

const CONFIG_SETS: TeamConfiguration['sets'] = {
  not_started: ['ns1', 'ns2'],
  active: ['ac1'],
  testing: ['te1'],
  blocked: ['bl1'],
  terminal: ['tm1'],
  cancelled: ['cx1'],
};

function fullCapabilities(): CapabilityReport {
  return { entries: ALL_CAPABILITIES.map((capability) => ({ capability, level: 'supported' })) };
}

const statusIdArb = fc.constantFrom(...Object.keys(STATUS_STAGE));

const ITERATION_START = 1_000;
const AS_OF = 100_000;

interface Scenario {
  initialStatus: string;
  transitions: { to: string; at: number }[];
  historyState: HistoryState;
}

const scenarioArb: fc.Arbitrary<Scenario> = fc.record({
  initialStatus: statusIdArb,
  transitions: fc.array(
    fc.record({ to: statusIdArb, at: fc.integer({ min: ITERATION_START + 1, max: 200_000 }) }),
    { maxLength: 6 },
  ),
  historyState: fc.constantFrom<HistoryState>('full', 'partial'),
});

/**
 * Builds the Work_Item + Flow_Events. The first status_change's `from` seeds the
 * initial status (matching reconstructAsOf), so `currentStatusId` is only the
 * fallback when there are no status_changes; set it to the initial status.
 */
function buildItemAndEvents(s: Scenario): { item: WorkItem; events: FlowEvent[] } {
  const sorted = [...s.transitions].sort((a, b) => a.at - b.at);
  const events: FlowEvent[] = [];
  let prev = s.initialStatus;
  sorted.forEach((t, i) => {
    events.push({
      id: `sc-${i}-${t.at}`,
      workItemId: 'W1',
      type: 'status_change',
      at: inst(t.at),
      entryId: `${t.at}-${i}`,
      position: i,
      from: prev,
      to: t.to,
      actor: null,
    });
    prev = t.to;
  });
  const item: WorkItem = {
    sourceId: 'W1',
    key: 'TST-1',
    type: 'Task',
    title: 'x',
    currentStatusId: prev,
    currentStage: STATUS_STAGE[prev] ?? 'unmapped',
    createdAt: inst(0),
    updatedAt: null,
    resolvedAt: null,
    currentIterationIds: ['IT-1'],
    currentBlocked: false,
    projectId: 'P1',
    sourceLink: null,
    assignee: null,
  };
  return { item, events };
}

/** A plain membership: still a member, never removed → evalAt = AS_OF. */
function plainMembership(): MembershipResult {
  return {
    intervals: known([{ start: ITERATION_START, end: null }]),
    isMember: known(true),
    addedAfterStart: known<number | null>(null),
    removedBeforeAsOf: known<number | null>(null),
  };
}

// ---------------------------------------------------------------------------
// Independent reference model (design.md "Never started")
// ---------------------------------------------------------------------------

type Tri3 = { kind: 'known'; value: boolean } | { kind: 'unknown'; reason: string };

function stageOf(id: string): Stage {
  return STATUS_STAGE[id] ?? 'unmapped';
}
const startedStage = (st: Stage): boolean => st === 'active' || st === 'testing' || st === 'terminal';

function refNeverStarted(s: Scenario, evalAt: number): Tri3 {
  if (s.historyState !== 'full') return { kind: 'unknown', reason: 'PARTIAL_HISTORY' };

  // Replay status to evalAt (matches reconstructAsOf).
  let statusAt = s.initialStatus;
  const sorted = [...s.transitions].sort((a, b) => a.at - b.at);
  for (const t of sorted) {
    if (t.at <= evalAt) statusAt = t.to;
  }

  // Visited statuses: initial + each transition.to ≤ evalAt.
  const visited = [s.initialStatus, ...sorted.filter((t) => t.at <= evalAt).map((t) => t.to)];
  const stages = visited.map(stageOf);
  const enteredWork = stages.some(startedStage);

  if (stageOf(statusAt) === 'unmapped' || (stages.includes('unmapped') && !enteredWork)) {
    return { kind: 'unknown', reason: 'UNMAPPED_STATUS' };
  }
  return { kind: 'known', value: CONFIG_SETS.not_started.includes(statusAt) && !enteredWork };
}

function toInput(s: Scenario): NeverStartedInput {
  const { item, events } = buildItemAndEvents(s);
  return {
    item,
    events,
    config: { sets: CONFIG_SETS },
    capabilities: fullCapabilities(),
    iterationId: 'IT-1',
    iterationStart: ITERATION_START,
    asOf: AS_OF,
    historyState: s.historyState,
    membership: plainMembership(),
  };
}

// ---------------------------------------------------------------------------
// Property 59
// ---------------------------------------------------------------------------

describe('Property 59: Never-started reference model (R21.1, R21.3, R21.4, R21.5)', () => {
  it('equals an independent reference model; tri-state; known only for Full_History', () => {
    fc.assert(
      fc.property(scenarioArb, (scenario) => {
        const res = computeNeverStarted(toInput(scenario));
        const ref = refNeverStarted(scenario, AS_OF);

        // R21.3: tri-state — the value is always one of the three shapes.
        if (res.neverStarted.known) {
          expect(typeof res.neverStarted.value).toBe('boolean');
          // Known only for Full_History.
          expect(scenario.historyState).toBe('full');
        }

        if (ref.kind === 'known') {
          expect(res.neverStarted).toEqual(known(ref.value));
        } else {
          expect(res.neverStarted.known).toBe(false);
          if (!res.neverStarted.known) expect(res.neverStarted.reason).toBe(ref.reason);
        }

        // A plain member is evaluated at the As_Of_Time and not removed.
        expect(res.evaluatedAt).toBe(AS_OF);
        expect(res.removedBeforeAsOf).toBe(false);
      }),
      { numRuns: 300 },
    );
  });

  it('partial history is always unknown(PARTIAL_HISTORY), even from a not-started status (R21.2/R21.3)', () => {
    fc.assert(
      fc.property(scenarioArb, (scenario) => {
        const partial: Scenario = { ...scenario, historyState: 'partial' };
        const res = computeNeverStarted(toInput(partial));
        expect(res.neverStarted.known).toBe(false);
        if (!res.neverStarted.known) expect(res.neverStarted.reason).toBe('PARTIAL_HISTORY');
      }),
      { numRuns: 200 },
    );
  });

  it('created in not-started with no started Stage ever → true; blocked-only does not count (R21.1, R21.4)', () => {
    // ns1 → bl1 → ns1: only blocked visited besides not-started → still never-started true.
    const scenario: Scenario = {
      initialStatus: 'ns1',
      transitions: [
        { to: 'bl1', at: 2_000 },
        { to: 'ns1', at: 3_000 },
      ],
      historyState: 'full',
    };
    const res = computeNeverStarted(toInput(scenario));
    expect(res.neverStarted).toEqual(known(true));
  });

  it('entering active then returning to not-started → false (R21.4)', () => {
    const scenario: Scenario = {
      initialStatus: 'ns1',
      transitions: [
        { to: 'ac1', at: 2_000 },
        { to: 'ns1', at: 3_000 },
      ],
      historyState: 'full',
    };
    const res = computeNeverStarted(toInput(scenario));
    expect(res.neverStarted).toEqual(known(false));
  });

  it('unmapped current status → unknown(UNMAPPED_STATUS) (R21.5)', () => {
    const scenario: Scenario = {
      initialStatus: 'ns1',
      transitions: [{ to: 'um1', at: 2_000 }],
      historyState: 'full',
    };
    const res = computeNeverStarted(toInput(scenario));
    expect(res.neverStarted.known).toBe(false);
    if (!res.neverStarted.known) expect(res.neverStarted.reason).toBe('UNMAPPED_STATUS');
  });
});
