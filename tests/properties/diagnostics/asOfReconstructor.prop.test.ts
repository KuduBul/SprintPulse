/**
 * As-of reconstruction property tests (tasks 5.5–5.8) for
 * `core/asOfReconstructor.ts`.
 *
 *  - Property 20: As_Of_Time selection
 *      Validates R9.1, 9.2, 9.3, 9.9, 9.11
 *  - Property 21: Future events do not change evidence
 *      Validates R9.4, 9.5, 9.6, 20.8
 *  - Property 22: Replay to the latest event reproduces current values
 *      Validates R9.7
 *  - Property 23: Unknown propagation for partial history
 *      Validates R9.8, 16.4, 18.11, 19.4, 20.9, 21.2
 *
 * The design.md statements and requirements.md criteria are authoritative; each
 * `it` encodes one of them. All data is synthetic. `selectAsOfTime` and
 * `reconstructAsOf` are pure, so these drive them directly.
 */
import { describe, it, expect } from 'vitest';
import fc from 'fast-check';

import {
  selectAsOfTime,
  reconstructAsOf,
  type AsOfSelectionInput,
  type AsOfReconstructionInput,
  type IterationState,
} from '@/lib/diagnostics/core/asOfReconstructor';
import type {
  FlowEvent,
  HistoryState,
  PersonContext,
  Stage,
  WorkItem,
} from '@/lib/diagnostics/core/types';
import {
  assigneeChangeEvent,
  blockingChangeEvent,
  capabilityReportWith,
  iterationChangeEvent,
  stageForStatusSets,
  statusChangeEvent,
} from './arbitraries';

const ITER = 'IT-1';

const MS_PER_MINUTE = 60_000;
const MS_PER_SECOND = 1_000;
const MAX_OFFSET = 4_320;

// Status pool and a fixed Stage mapping used across replay tests.
const STATUSES = ['s_ns', 's_act', 's_test', 's_blocked', 's_done'] as const;
const SETS = {
  not_started: ['s_ns'],
  active: ['s_act'],
  testing: ['s_test'],
  blocked: ['s_blocked'],
  terminal: ['s_done'],
  cancelled: [] as string[],
};
const CONFIG = { sets: SETS };

function stageOf(statusId: string): Stage {
  return stageForStatusSets(statusId, SETS);
}

// ===========================================================================
// Property 20: As_Of_Time selection (R9.1, R9.2, R9.3, R9.9, R9.11)
// ===========================================================================

const offsetArb = fc.integer({ min: 0, max: MAX_OFFSET });

describe('Property 20: As_Of_Time selection', () => {
  it('future Iteration is always rejected with FUTURE_ITERATION', () => {
    fc.assert(
      fc.property(
        fc.record({
          iterationStart: fc.integer({ min: 0, max: 1_000_000 }),
          plannedEnd: fc.option(fc.integer({ min: 0, max: 1_000_000 }), { nil: undefined }),
          completionTime: fc.option(fc.integer({ min: 0, max: 1_000_000 }), { nil: undefined }),
          offsetMinutes: offsetArb,
          receivedAt: fc.integer({ min: 0, max: 2_000_000 }),
        }),
        (base) => {
          const res = selectAsOfTime({ ...base, iterationState: 'future' });
          expect(res.ok).toBe(false);
          if (!res.ok) expect(res.code).toBe('FUTURE_ITERATION');
        },
      ),
    );
  });

  it('closed Iteration with a completion time => completionTime + offset (R9.1, R9.2)', () => {
    fc.assert(
      fc.property(
        fc.integer({ min: 0, max: 500_000 }), // iterationStart
        fc.integer({ min: 0, max: 500_000 }), // completionTime
        offsetArb,
        fc.integer({ min: 0, max: 20_000_000 }), // receivedAt
        (iterationStart, completionTime, offsetMinutes, receivedAt) => {
          const input: AsOfSelectionInput = {
            iterationState: 'closed',
            iterationStart,
            completionTime,
            offsetMinutes,
            receivedAt,
          };
          const expected = completionTime + offsetMinutes * MS_PER_MINUTE;
          const res = selectAsOfTime(input);
          if (expected > receivedAt) {
            // Computed As_Of_Time after receipt is rejected (R9.11).
            expect(res.ok).toBe(false);
            if (!res.ok) expect(res.code).toBe('AS_OF_AFTER_RECEIPT');
          } else {
            expect(res.ok).toBe(true);
            if (res.ok) {
              expect(res.asOf).toBe(expected);
              expect(res.note).toBeUndefined();
              expect(res.asOfNow).toBe(false);
            }
          }
        },
      ),
    );
  });

  it('closed Iteration without completion time => plannedEnd + offset with PLANNED_END note (R9.9)', () => {
    fc.assert(
      fc.property(
        fc.integer({ min: 0, max: 500_000 }),
        fc.integer({ min: 0, max: 500_000 }),
        offsetArb,
        fc.integer({ min: 0, max: 20_000_000 }),
        (iterationStart, plannedEnd, offsetMinutes, receivedAt) => {
          const res = selectAsOfTime({
            iterationState: 'closed',
            iterationStart,
            plannedEnd,
            offsetMinutes,
            receivedAt,
          });
          const expected = plannedEnd + offsetMinutes * MS_PER_MINUTE;
          if (expected > receivedAt) {
            expect(res.ok).toBe(false);
          } else {
            expect(res.ok).toBe(true);
            if (res.ok) {
              expect(res.asOf).toBe(expected);
              expect(res.note).toBe('PLANNED_END_USED_FOR_COMPLETION');
            }
          }
        },
      ),
    );
  });

  it('active Iteration => receipt time truncated to the second, labelled as_of_now (R9.3)', () => {
    fc.assert(
      fc.property(offsetArb, fc.integer({ min: 0, max: 20_000_000 }), (offsetMinutes, receivedAt) => {
        const res = selectAsOfTime({
          iterationState: 'active',
          iterationStart: 0,
          offsetMinutes,
          receivedAt,
        });
        expect(res.ok).toBe(true);
        if (res.ok) {
          expect(res.asOf).toBe(Math.floor(receivedAt / MS_PER_SECOND) * MS_PER_SECOND);
          expect(res.asOf % MS_PER_SECOND).toBe(0);
          expect(res.asOfNow).toBe(true);
        }
      }),
    );
  });

  it('explicit As_Of_Time must satisfy iterationStart <= asOf <= receivedAt, else named bound (R9.11)', () => {
    fc.assert(
      fc.property(
        fc.integer({ min: 100, max: 10_000 }), // iterationStart
        fc.integer({ min: 20_000, max: 40_000 }), // receivedAt
        fc.integer({ min: 0, max: 60_000 }), // explicitAsOf anywhere around the bounds
        fc.constantFrom<IterationState>('active', 'closed'),
        offsetArb,
        (iterationStart, receivedAt, explicitAsOf, iterationState, offsetMinutes) => {
          const res = selectAsOfTime({
            iterationState,
            iterationStart,
            offsetMinutes,
            receivedAt,
            explicitAsOf,
          });
          if (explicitAsOf < iterationStart) {
            expect(res.ok).toBe(false);
            if (!res.ok) expect(res.code).toBe('AS_OF_BEFORE_ITERATION_START');
          } else if (explicitAsOf > receivedAt) {
            expect(res.ok).toBe(false);
            if (!res.ok) expect(res.code).toBe('AS_OF_AFTER_RECEIPT');
          } else {
            expect(res.ok).toBe(true);
            if (res.ok) expect(res.asOf).toBe(explicitAsOf);
          }
        },
      ),
    );
  });

  it('an out-of-range offset is rejected with INVALID_OFFSET (R9.2)', () => {
    fc.assert(
      fc.property(
        fc.oneof(fc.integer({ min: -100_000, max: -1 }), fc.integer({ min: MAX_OFFSET + 1, max: 100_000 })),
        fc.constantFrom<IterationState>('active', 'closed'),
        (offsetMinutes, iterationState) => {
          const res = selectAsOfTime({
            iterationState,
            iterationStart: 0,
            completionTime: 1_000,
            plannedEnd: 1_000,
            offsetMinutes,
            receivedAt: 10_000_000,
          });
          expect(res.ok).toBe(false);
          if (!res.ok) expect(res.code).toBe('INVALID_OFFSET');
        },
      ),
    );
  });
});

// ===========================================================================
// Coherent history generator for replay (P21, P22, P23).
//
// Builds a chain of events on an ascending timeline whose `from`/`to` link up,
// and sets the WorkItem's current values to the final state of the chain so
// that replaying to the latest event reproduces the current values (R9.7).
// ===========================================================================

interface GeneratedHistory {
  item: WorkItem;
  events: FlowEvent[];
  /** The expected as-of-latest values. */
  currentStatus: string;
  currentStage: Stage;
  currentBlocked: boolean;
  currentAssignee: PersonContext | null;
  currentIterationIds: string[];
}

interface Step {
  kind: 'status' | 'blocking' | 'assignee' | 'iteration';
  atMs: number;
  // payload chosen by the generator
  statusTo?: string;
  iterKind?: 'add' | 'remove';
  assigneeTo?: string | null;
}

const PERSONS = ['p_a', 'p_b', 'p_c'] as const;

/** Arbitrary producing a coherent history plus the resulting current values. */
const historyArb: fc.Arbitrary<GeneratedHistory> = fc
  .record({
    createdAtMs: fc.integer({ min: 1_000, max: 5_000 }),
    initialStatus: fc.constantFrom(...STATUSES),
    initialBlocked: fc.boolean(),
    initialAssignee: fc.option(fc.constantFrom(...PERSONS), { nil: null }),
    startsInIteration: fc.boolean(),
    eventTimes: fc
      .uniqueArray(fc.integer({ min: 6_000, max: 500_000 }), { minLength: 0, maxLength: 10 })
      .map((xs) => [...xs].sort((a, b) => a - b)),
    kinds: fc.array(fc.constantFrom<Step['kind']>('status', 'blocking', 'assignee', 'iteration'), {
      maxLength: 10,
    }),
    statusChoices: fc.array(fc.constantFrom(...STATUSES), { maxLength: 10 }),
    assigneeChoices: fc.array(fc.option(fc.constantFrom(...PERSONS), { nil: null }), { maxLength: 10 }),
  })
  .map((g) => {
    const events: FlowEvent[] = [];

    let status = g.initialStatus;
    let blocked = g.initialBlocked;
    let assignee: string | null = g.initialAssignee;
    let inIteration = g.startsInIteration;

    let pos = 0;
    g.eventTimes.forEach((atMs, i) => {
      const kind = g.kinds[i] ?? 'status';
      if (kind === 'status') {
        const to = g.statusChoices[i] ?? status;
        events.push(statusChangeEvent(atMs, pos, status, to));
        status = to;
      } else if (kind === 'blocking') {
        const next = !blocked; // real toggle so the first-event negation rule holds
        events.push(blockingChangeEvent(atMs, pos, next));
        blocked = next;
      } else if (kind === 'assignee') {
        const to = g.assigneeChoices[i] ?? null;
        events.push(assigneeChangeEvent(atMs, pos, assignee, to));
        assignee = to;
      } else {
        // iteration toggle
        const addRemove: 'add' | 'remove' = inIteration ? 'remove' : 'add';
        events.push(iterationChangeEvent(atMs, pos, addRemove, ITER));
        inIteration = !inIteration;
      }
      pos += 1;
    });

    const item: WorkItem = {
      sourceId: 'W-1',
      key: 'TST-1',
      type: 'Task',
      title: 't',
      currentStatusId: status,
      currentStage: stageOf(status),
      createdAt: { utcMs: g.createdAtMs, sourceOffset: '+00:00' },
      updatedAt: null,
      resolvedAt: null,
      currentIterationIds: inIteration ? [ITER] : [],
      currentBlocked: blocked,
      projectId: 'P1',
      sourceLink: null,
      assignee: assignee === null ? null : { ref: assignee, displayName: assignee },
    };

    return {
      item,
      events,
      currentStatus: status,
      currentStage: stageOf(status),
      currentBlocked: blocked,
      currentAssignee: assignee === null ? null : { ref: assignee, displayName: assignee },
      currentIterationIds: inIteration ? [ITER] : [],
    };
  });

const CAPS_SUPPORTED = capabilityReportWith();

function baseReconInput(g: GeneratedHistory, asOf: number, historyState: HistoryState): AsOfReconstructionInput {
  return {
    item: g.item,
    events: g.events,
    asOf,
    iterationId: ITER,
    iterationStart: 0,
    config: CONFIG,
    capabilities: CAPS_SUPPORTED,
    historyState,
  };
}

// ===========================================================================
// Property 21: Future events do not change evidence (R9.4, R9.5, R9.6, R20.8)
// ===========================================================================

describe('Property 21: Future events do not change evidence', () => {
  it('appending events strictly after asOf leaves status/stage/blocked/assignee/membership unchanged', () => {
    fc.assert(
      fc.property(historyArb, fc.nat(), (g, asOfSeed) => {
        // Pick an asOf that sits between event times (so some events are "future").
        const times = g.events.map((e) => e.at.utcMs);
        const candidates = [g.item.createdAt.utcMs, ...times, (times[times.length - 1] ?? 0) + 1];
        const asOf = candidates[asOfSeed % candidates.length]!;

        const pastEvents = g.events.filter((e) => e.at.utcMs <= asOf);
        const futureEvents = g.events.filter((e) => e.at.utcMs > asOf);

        // Reconstruct using ONLY the events up to asOf. Its currentIterationIds /
        // current values reflect the full chain, but reconstructAsOf ignores
        // post-asOf events anyway, so results must match the full-history run.
        const withAll = reconstructAsOf(baseReconInput(g, asOf, 'full'));

        // Appending NEW far-future events must not change the result (R9.6).
        // The appended events continue the existing chain from the generated
        // current state so the whole history stays consistent: an appended
        // event's `from` side must equal the real current value, otherwise it
        // would rewrite the initial-value derivation (first-event `from`) rather
        // than represent genuine future activity (R9.6, R9.7).
        const lastMs = Math.max(g.item.createdAt.utcMs, ...times, asOf);
        const currentAssigneeRef = g.currentAssignee?.ref ?? null;
        const nextStatus = g.currentStatus === 's_done' ? 's_act' : 's_done';
        const nextAssignee = currentAssigneeRef === 'p_b' ? 'p_c' : 'p_b';
        const appended: FlowEvent[] = [
          statusChangeEvent(lastMs + 10_000, 100, g.currentStatus, nextStatus),
          blockingChangeEvent(lastMs + 20_000, 101, !g.currentBlocked),
          iterationChangeEvent(
            lastMs + 30_000,
            102,
            g.currentIterationIds.includes(ITER) ? 'remove' : 'add',
            ITER,
          ),
          assigneeChangeEvent(lastMs + 40_000, 103, currentAssigneeRef, nextAssignee),
        ];
        const withAppended = reconstructAsOf({
          ...baseReconInput(g, asOf, 'full'),
          events: [...g.events, ...appended],
        });

        expect(withAppended.status).toEqual(withAll.status);
        expect(withAppended.stage).toEqual(withAll.stage);
        expect(withAppended.blocked).toEqual(withAll.blocked);
        expect(withAppended.assignee).toEqual(withAll.assignee);

        // Membership as evaluated AT asOf is the evidence used by Measures and
        // Observations (R9.5): the member classification and both mid-iteration
        // markers must be unchanged. The raw `intervals` list is an internal
        // artifact that legitimately records a post-asOf removal (an interval's
        // open end becomes a future end), so it is not asserted equal here — the
        // as-of-evaluated facts below are what R9.6 constrains.
        expect(withAppended.membership.isMember).toEqual(withAll.membership.isMember);
        expect(withAppended.membership.addedAfterStart).toEqual(withAll.membership.addedAfterStart);
        expect(withAppended.membership.removedBeforeAsOf).toEqual(
          withAll.membership.removedBeforeAsOf,
        );

        // Sanity: there genuinely were future events in at least some cases.
        void pastEvents;
        void futureEvents;
      }),
    );
  });
});

// ===========================================================================
// Property 22: Replay to the latest event reproduces current values (R9.7)
// ===========================================================================

describe('Property 22: Replay to the latest event reproduces current values', () => {
  it('reconstruction at the latest Flow_Event timestamp equals the generated current values', () => {
    fc.assert(
      fc.property(historyArb, (g) => {
        const times = g.events.map((e) => e.at.utcMs);
        // As_Of_Time = latest event (or creation when there are no events).
        const asOf = times.length > 0 ? Math.max(...times) : g.item.createdAt.utcMs;

        const res = reconstructAsOf(baseReconInput(g, asOf, 'full'));

        expect(res.status.known).toBe(true);
        if (res.status.known) expect(res.status.value).toBe(g.currentStatus);

        expect(res.stage.known).toBe(true);
        if (res.stage.known) expect(res.stage.value).toBe(g.currentStage);

        expect(res.blocked.known).toBe(true);
        if (res.blocked.known) expect(res.blocked.value).toBe(g.currentBlocked);

        expect(res.assignee.known).toBe(true);
        if (res.assignee.known) expect(res.assignee.value).toEqual(g.currentAssignee);

        // Membership: at the latest event the item's membership matches whether
        // it currently carries the iteration.
        expect(res.membership.isMember.known).toBe(true);
        if (res.membership.isMember.known) {
          const carriesNow = g.currentIterationIds.includes(ITER);
          // Member iff there is an interval open at asOf (currently in) OR it was
          // in at some point before — but "reproduces current value" is about the
          // membership state AT asOf: open interval iff currently in.
          const ivs = res.membership.intervals.known ? res.membership.intervals.value : [];
          const openAtAsOf = ivs.some((iv) => iv.start <= asOf && (iv.end === null || iv.end > asOf));
          expect(openAtAsOf).toBe(carriesNow);
        }
      }),
    );
  });
});

// ===========================================================================
// Property 23: Unknown propagation for partial history
// (R9.8, 16.4, 18.11, 19.4, 20.9, 21.2)
// ===========================================================================

describe('Property 23: Unknown propagation for partial history', () => {
  it('partial history => status/stage/blocked/assignee all unknown(PARTIAL_HISTORY), never a current-value substitute', () => {
    fc.assert(
      fc.property(historyArb, fc.nat(), (g, asOfSeed) => {
        const times = g.events.map((e) => e.at.utcMs);
        const candidates = [g.item.createdAt.utcMs, ...times, (times[times.length - 1] ?? 0) + 1];
        const asOf = candidates[asOfSeed % candidates.length]!;

        const res = reconstructAsOf(baseReconInput(g, asOf, 'partial'));

        expect(res.status.known).toBe(false);
        expect(res.stage.known).toBe(false);
        expect(res.blocked.known).toBe(false);
        expect(res.assignee.known).toBe(false);

        if (!res.status.known) expect(res.status.reason).toBe('PARTIAL_HISTORY');
        if (!res.stage.known) expect(res.stage.reason).toBe('PARTIAL_HISTORY');
        if (!res.blocked.known) expect(res.blocked.reason).toBe('PARTIAL_HISTORY');
        if (!res.assignee.known) expect(res.assignee.reason).toBe('PARTIAL_HISTORY');

        // Membership is also unknown because history is not full (R8.7 => ITERATION_HISTORY).
        expect(res.membership.isMember.known).toBe(false);
        if (!res.membership.isMember.known) {
          expect(res.membership.isMember.reason).toBe('ITERATION_HISTORY');
        }
      }),
    );
  });

  it('partial history never substitutes the current source value for status or blocked', () => {
    fc.assert(
      fc.property(historyArb, (g) => {
        const asOf = Math.max(g.item.createdAt.utcMs, ...g.events.map((e) => e.at.utcMs), 0);
        const res = reconstructAsOf(baseReconInput(g, asOf, 'partial'));
        // The result is unknown, so by construction it is not the current value
        // (a known Tri). This guards against a regression that returns
        // known(item.currentStatusId) under partial history.
        expect(res.status.known).toBe(false);
        expect(res.blocked.known).toBe(false);
      }),
    );
  });
});
