/**
 * Stale-flow property tests (tasks 6.5, 6.6) for `core/calculator/staleFlow.ts`.
 *
 *  - Property 55: Stale update unknown after As_Of_Time (R19.3, R19.6)
 *  - Property 56: Stale ordering invariant (R19.7)
 *
 * Design statements (authoritative, design.md):
 *   P55 — "For any active-Stage item whose updated time is later than the
 *          As_Of_Time (V1 has no any-field history), days since last update is
 *          `unknown`...; items not in the active Stage at the As_Of_Time get no
 *          stale values and are excluded from the stale Measure's sample size."
 *   P56 — "For any item where both values are known, days since last update ≤
 *          days since last flow event, and both are non-negative."
 *
 * `ANY_FIELD_HISTORY` is `false` in V1, so the "updated after As_Of" branch must
 * resolve to `unknown('UPDATED_AFTER_AS_OF')`. The test asserts against that
 * constant; a future flip to `true` would correctly break P55's first clause
 * and signal the behaviour changed.
 */
import { describe, it, expect } from 'vitest';
import fc from 'fast-check';
import {
  computeStaleFlow,
  ANY_FIELD_HISTORY,
  type StaleFlowInput,
} from '@/lib/diagnostics/core/calculator/staleFlow';
import { workingCalendarFrom, type WorkingCalendar } from '@/lib/diagnostics/core/workingDays';
import type { FlowEvent, HistoryState, Instant, Stage, Tri, WorkItem } from '@/lib/diagnostics/core/types';
import { known, unknown } from '@/lib/diagnostics/core/types';
import { acceptedWorkingCalendarArb, instantArb } from './arbitraries';

const inst = (utcMs: number): Instant => ({ utcMs, sourceOffset: '+00:00' });

// A fully-working-week, no-holiday UTC calendar so working-day counts are
// never 0-by-calendar; used where we need both stale counts to be known.
const ALWAYS_WORKING: WorkingCalendar = workingCalendarFrom({
  timezone: 'UTC',
  workingWeekdays: [1, 2, 3, 4, 5, 6, 7],
  holidays: [],
});

// ---------------------------------------------------------------------------
// Flow-event arbitraries
// ---------------------------------------------------------------------------

const flowTypeArb = fc.constantFrom<FlowEvent['type']>(
  'status_change',
  'iteration_change',
  'blocking_change',
  'field_update',
);

function flowEvent(type: FlowEvent['type'], at: number, seq: number): FlowEvent {
  return {
    id: `fe-${type}-${at}-${seq}`,
    workItemId: 'W1',
    type,
    at: inst(at),
    entryId: `${at}-${seq}`,
    position: seq,
    from: type === 'status_change' ? '1' : null,
    to: type === 'status_change' ? '2' : null,
    blocked: type === 'blocking_change' ? true : undefined,
    actor: null,
  };
}

const eventsArb: fc.Arbitrary<FlowEvent[]> = fc
  .array(fc.tuple(flowTypeArb, instantArb), { maxLength: 6 })
  .map((pairs) =>
    pairs
      .map(([type, at], i) => flowEvent(type, at, i))
      .sort((a, b) => a.at.utcMs - b.at.utcMs),
  );

function workItem(createdAt: number, updatedAt: number | null): WorkItem {
  return {
    sourceId: 'W1',
    key: 'TST-1',
    type: 'Task',
    title: 'x',
    currentStatusId: '2',
    currentStage: 'active',
    createdAt: inst(createdAt),
    updatedAt: updatedAt === null ? null : inst(updatedAt),
    resolvedAt: null,
    currentIterationIds: [],
    currentBlocked: false,
    projectId: 'P1',
    sourceLink: null,
    assignee: null,
  };
}

const stageArb = fc.constantFrom<Stage>(
  'not_started',
  'active',
  'testing',
  'blocked',
  'terminal',
  'unmapped',
);

// ---------------------------------------------------------------------------
// Property 55: Stale update unknown after As_Of_Time (R19.3, R19.6)
// ---------------------------------------------------------------------------

describe('Property 55: Stale update unknown after As_Of_Time (R19.3, R19.6)', () => {
  it('active item with updatedAt > asOf → daysSinceLastUpdate is unknown(UPDATED_AFTER_AS_OF)', () => {
    fc.assert(
      fc.property(
        instantArb,
        fc.integer({ min: 1, max: 30 * 24 * 60 }).map((m) => m * 60_000), // positive offset
        fc.integer({ min: 0, max: 60 * 24 * 60 }).map((m) => m * 60_000),
        (asOf, afterGap, createdGap) => {
          const updatedAt = asOf + afterGap; // strictly after asOf
          const item = workItem(asOf - createdGap, updatedAt);
          const input: StaleFlowInput = {
            item,
            events: [],
            asOf,
            asOfStage: known<Stage>('active'),
            historyState: 'full',
            calendar: ALWAYS_WORKING,
          };
          const res = computeStaleFlow(input);
          // V1 has no any-field history, so this is unknown, never a count.
          expect(ANY_FIELD_HISTORY).toBe(false);
          expect(res.daysSinceLastUpdate).toEqual(unknown('UPDATED_AFTER_AS_OF'));
          // The flow-event count is still produced for an active item.
          expect(res.daysSinceLastFlowEvent).not.toBeNull();
        },
      ),
      { numRuns: 300 },
    );
  });

  it('active item with a missing updated time → daysSinceLastUpdate unknown (R19.3)', () => {
    fc.assert(
      fc.property(instantArb, fc.integer({ min: 0, max: 60 * 24 * 60 }).map((m) => m * 60_000), (asOf, g) => {
        const res = computeStaleFlow({
          item: workItem(asOf - g, null),
          events: [],
          asOf,
          asOfStage: known<Stage>('active'),
          historyState: 'full',
          calendar: ALWAYS_WORKING,
        });
        expect(res.daysSinceLastUpdate).toEqual(unknown('UPDATED_AFTER_AS_OF'));
      }),
      { numRuns: 200 },
    );
  });

  it('item created after the As_Of_Time never throws and leaves the sample', () => {
    fc.assert(
      fc.property(instantArb, fc.integer({ min: 1, max: 60 * 24 * 60 }).map((m) => m * 60_000), (asOf, g) => {
        const res = computeStaleFlow({
          item: workItem(asOf + g, asOf + g),
          events: [],
          asOf,
          asOfStage: known<Stage>('active'),
          historyState: 'full',
          calendar: ALWAYS_WORKING,
        });
        expect(res.statusAgeWorkingDays).toEqual(unknown('NO_SAMPLE'));
        expect(res.daysSinceLastUpdate).toBeNull();
        expect(res.daysSinceLastFlowEvent).toBeNull();
      }),
      { numRuns: 200 },
    );
  });
  it('non-active item yields null stale values (excluded from sample), status age still known (R19.6)', () => {
    fc.assert(
      fc.property(
        instantArb,
        fc.integer({ min: 0, max: 60 * 24 * 60 }).map((m) => m * 60_000),
        stageArb.filter((s) => s !== 'active'),
        eventsArb,
        (asOf, createdGap, stage, events) => {
          const inWindowEvents = events.map((e) => ({ ...e, at: inst(Math.min(e.at.utcMs, asOf)) }));
          const res = computeStaleFlow({
            item: workItem(asOf - createdGap, asOf - createdGap),
            events: inWindowEvents,
            asOf,
            asOfStage: known<Stage>(stage),
            historyState: 'full',
            calendar: ALWAYS_WORKING,
          });
          // R19.6: both stale counts are null (out of sample) for non-active items.
          expect(res.daysSinceLastUpdate).toBeNull();
          expect(res.daysSinceLastFlowEvent).toBeNull();
          // Status age is still reported.
          expect(res.statusAgeWorkingDays.known).toBe(true);
        },
      ),
      { numRuns: 300 },
    );
  });

  it('unknown as-of Stage also yields null stale values (R19.6)', () => {
    fc.assert(
      fc.property(instantArb, fc.integer({ min: 0, max: 60 * 24 * 60 }).map((m) => m * 60_000), (asOf, g) => {
        const res = computeStaleFlow({
          item: workItem(asOf - g, asOf - g),
          events: [],
          asOf,
          asOfStage: unknown<Stage>('PARTIAL_HISTORY'),
          historyState: 'full',
          calendar: ALWAYS_WORKING,
        });
        expect(res.daysSinceLastUpdate).toBeNull();
        expect(res.daysSinceLastFlowEvent).toBeNull();
      }),
      { numRuns: 200 },
    );
  });

  it('partial history → every value unknown, stale counts stay tri-state (not null) (R19.4)', () => {
    fc.assert(
      fc.property(instantArb, fc.integer({ min: 0, max: 60 * 24 * 60 }).map((m) => m * 60_000), (asOf, g) => {
        const res = computeStaleFlow({
          item: workItem(asOf - g, asOf - g),
          events: [],
          asOf,
          asOfStage: known<Stage>('active'),
          historyState: 'partial' as HistoryState,
          calendar: ALWAYS_WORKING,
        });
        expect(res.statusAgeWorkingDays.known).toBe(false);
        // Tri-state unknown, NOT null — so the Measure records them as excludedUnknown.
        expect(res.daysSinceLastUpdate).toEqual(unknown('PARTIAL_HISTORY'));
        expect(res.daysSinceLastFlowEvent).toEqual(unknown('PARTIAL_HISTORY'));
      }),
      { numRuns: 200 },
    );
  });
});

// ---------------------------------------------------------------------------
// Property 56: Stale ordering invariant (R19.7)
// ---------------------------------------------------------------------------

const EPS = 1e-9;

function knownNum(t: Tri<number> | null): number | null {
  if (t === null) return null;
  return t.known ? t.value : null;
}

describe('Property 56: Stale ordering invariant (R19.7)', () => {
  // R19.7 holds "by construction" under the domain assumption that any flow
  // movement (status/iteration/blocking change) also bumps the Work_Item's
  // updated time, so updatedAt ≥ last-flow-event instant. The arbitrary honours
  // that assumption: updatedAt is drawn at or after the latest in-window flow
  // event and at or before the As_Of_Time. (Were updatedAt allowed to precede a
  // flow event, the invariant would legitimately not apply.)
  it('when both known: 0 ≤ daysSinceLastUpdate ≤ daysSinceLastFlowEvent', () => {
    const FLOW_TYPES: ReadonlySet<FlowEvent['type']> = new Set([
      'status_change',
      'iteration_change',
      'blocking_change',
    ]);
    fc.assert(
      fc.property(
        instantArb,
        fc.integer({ min: 0, max: 90 * 24 * 60 }).map((m) => m * 60_000),
        eventsArb,
        // A non-negative gap used to place updatedAt between the last flow event and asOf.
        fc.double({ min: 0, max: 1, noNaN: true }),
        acceptedWorkingCalendarArb,
        (asOf, createdGap, events, frac, calendar) => {
          const createdAt = asOf - createdGap;
          // Clamp events to be ≤ asOf so flow-event ordering is exercised in-window.
          const inWindow = events.map((e) => ({ ...e, at: inst(Math.min(e.at.utcMs, asOf)) }));
          // Last flow movement instant at or before asOf, else creation.
          const lastFlow = inWindow
            .filter((e) => FLOW_TYPES.has(e.type) && e.at.utcMs <= asOf)
            .reduce<number>((m, e) => Math.max(m, e.at.utcMs), createdAt);
          // Domain assumption: updatedAt ≥ lastFlow, and ≤ asOf.
          const updatedAt = Math.round(lastFlow + frac * (asOf - lastFlow));
          const res = computeStaleFlow({
            item: workItem(createdAt, updatedAt),
            events: inWindow,
            asOf,
            asOfStage: known<Stage>('active'),
            historyState: 'full',
            calendar,
          });
          const upd = knownNum(res.daysSinceLastUpdate);
          const flow = knownNum(res.daysSinceLastFlowEvent);
          if (upd !== null && flow !== null) {
            // R19.7: update interval is never longer than flow-event interval,
            // both non-negative.
            expect(upd).toBeGreaterThanOrEqual(-EPS);
            expect(flow).toBeGreaterThanOrEqual(-EPS);
            expect(upd).toBeLessThanOrEqual(flow + EPS);
          }
        },
      ),
      { numRuns: 300 },
    );
  });
});
