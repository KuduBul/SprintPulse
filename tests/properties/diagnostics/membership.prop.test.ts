/**
 * Iteration-membership property tests (tasks 5.2, 5.3) for
 * `core/membership.ts`.
 *
 *  - Property 17: Model-based Iteration membership (numRuns 200)
 *      Validates R8.2, 8.3, 8.4, 8.5, 8.6, 8.11, 8.12
 *  - Property 18: Insufficient history yields unknown membership
 *      Validates R8.7
 *
 * The design.md statements and requirements.md criteria are authoritative; each
 * `it` encodes one of them. All data is synthetic. `reconstructMembership` is
 * pure, so these drive it directly with WorkItem / FlowEvent fixtures built from
 * the shared arbitraries.
 *
 * Reference model (independent of the implementation):
 *   Build half-open intervals `[start, end)` by replaying iteration_change
 *   events in time order — an addition that finds no open interval opens one at
 *   the event instant; a removal that finds an open interval closes it at the
 *   event instant. A leading removal (no prior addition) opens the first
 *   interval at the creation instant. A trailing open interval stays open
 *   (end = null). With no relevant events, membership follows the current
 *   iteration list: one open interval from creation iff the item currently
 *   carries the iteration, else none.
 */
import { describe, it, expect } from 'vitest';
import fc from 'fast-check';

import {
  reconstructMembership,
  type MembershipInput,
  type MembershipInterval,
} from '@/lib/diagnostics/core/membership';
import type { HistoryState, WorkItem } from '@/lib/diagnostics/core/types';
import {
  iterationChangeEvent,
  supportLevelArb,
} from './arbitraries';

const ITER = 'IT-1';

// ---------------------------------------------------------------------------
// Reference model
// ---------------------------------------------------------------------------

interface Toggle {
  atMs: number;
  kind: 'add' | 'remove';
}

/** Builds the reference half-open intervals from the toggle sequence. */
function referenceIntervals(
  createdAtMs: number,
  toggles: Toggle[],
  currentlyHasIteration: boolean,
): MembershipInterval[] {
  if (toggles.length === 0) {
    return currentlyHasIteration ? [{ start: createdAtMs, end: null }] : [];
  }
  const out: MembershipInterval[] = [];
  let open: number | null = null;
  // Leading removal => member from creation.
  if (toggles[0]!.kind === 'remove') open = createdAtMs;
  for (const t of toggles) {
    if (t.kind === 'add' && open === null) {
      open = t.atMs;
    } else if (t.kind === 'remove' && open !== null) {
      out.push({ start: open, end: t.atMs });
      open = null;
    }
  }
  if (open !== null) out.push({ start: open, end: null });
  return out;
}

/** Reference Iteration_Member test (R8.4, R8.11): an interval starts <= asOf and ends > iterStart or is open. */
function referenceIsMember(
  ivs: MembershipInterval[],
  iterStart: number,
  asOf: number,
): boolean {
  return ivs.some((iv) => iv.start <= asOf && (iv.end === null || iv.end > iterStart));
}

/** Reference added_after_start (R8.5). */
function referenceAddedAfterStart(
  ivs: MembershipInterval[],
  iterStart: number,
  asOf: number,
): number | null {
  const overlapping = ivs.find((iv) => iv.start <= asOf && (iv.end === null || iv.end > iterStart));
  if (!overlapping) return null;
  return overlapping.start > iterStart && overlapping.start <= asOf ? overlapping.start : null;
}

/** Reference removed_before_as_of (R8.6). */
function referenceRemovedBeforeAsOf(ivs: MembershipInterval[], asOf: number): number | null {
  const openAt = ivs.some((iv) => iv.start <= asOf && (iv.end === null || iv.end > asOf));
  if (openAt) return null;
  let last: number | null = null;
  for (const iv of ivs) {
    if (iv.end !== null && iv.end <= asOf && (last === null || iv.end > last)) last = iv.end;
  }
  return last;
}

// ---------------------------------------------------------------------------
// Scenario arbitrary: a creation instant, a sequence of add/remove toggles on
// a strictly ascending timeline, plus iterationStart and asOf chosen to land on
// and around event boundaries (R8.12 boundary equality).
// ---------------------------------------------------------------------------

interface Scenario {
  createdAtMs: number;
  toggles: Toggle[];
  iterationStart: number;
  asOf: number;
  currentlyHasIteration: boolean;
}

const scenarioArb: fc.Arbitrary<Scenario> = fc
  .record({
    createdAtMs: fc.integer({ min: 1_000, max: 5_000 }),
    // Strictly ascending, distinct event times after creation.
    eventTimes: fc
      .uniqueArray(fc.integer({ min: 6_000, max: 100_000 }), { minLength: 0, maxLength: 7 })
      .map((xs) => [...xs].sort((a, b) => a - b)),
    kinds: fc.array(fc.constantFrom<'add' | 'remove'>('add', 'remove'), { maxLength: 7 }),
    // iterationStart and asOf: picked from a pool that deliberately includes
    // event times and creation to exercise boundary equality (R8.12).
    boundarySeed: fc.record({
      startPick: fc.nat(),
      asOfPick: fc.nat(),
    }),
    currentlyHasIteration: fc.boolean(),
  })
  .map(({ createdAtMs, eventTimes, kinds, boundarySeed, currentlyHasIteration }) => {
    const toggles: Toggle[] = eventTimes.map((atMs, i) => ({
      atMs,
      kind: kinds[i] ?? (i % 2 === 0 ? 'add' : 'remove'),
    }));
    // Candidate boundary instants: creation, every event time, and a couple of
    // points beyond the last event.
    const lastEvent = eventTimes.length > 0 ? eventTimes[eventTimes.length - 1]! : createdAtMs;
    const candidates = [createdAtMs, ...eventTimes, lastEvent + 1, lastEvent + 50_000];
    const iterationStart = candidates[boundarySeed.startPick % candidates.length]!;
    const asOf = candidates[boundarySeed.asOfPick % candidates.length]!;
    return { createdAtMs, toggles, iterationStart, asOf, currentlyHasIteration };
  });

function buildInput(s: Scenario, historyState: HistoryState, iterationHistorySupported: boolean): MembershipInput {
  const item: WorkItem = {
    sourceId: 'W-1',
    key: 'TST-1',
    type: 'Task',
    title: 't',
    currentStatusId: '10',
    currentStage: 'active',
    createdAt: { utcMs: s.createdAtMs, sourceOffset: '+00:00' },
    updatedAt: null,
    resolvedAt: null,
    currentIterationIds: s.currentlyHasIteration ? [ITER] : [],
    currentBlocked: false,
    projectId: 'P1',
    sourceLink: null,
    assignee: null,
  };
  const events = s.toggles.map((t, i) => iterationChangeEvent(t.atMs, i, t.kind, ITER));
  return {
    item,
    events,
    iterationId: ITER,
    iterationStart: s.iterationStart,
    asOf: s.asOf,
    historyState,
    iterationHistorySupported,
  };
}

// ---------------------------------------------------------------------------
// Property 17: Model-based Iteration membership (numRuns 200)
// ---------------------------------------------------------------------------

describe('Property 17: Model-based Iteration membership', () => {
  it('membership, intervals and mid-iteration markers match an independent reference model', () => {
    fc.assert(
      fc.property(scenarioArb, (s) => {
        const input = buildInput(s, 'full', true);
        const res = reconstructMembership(input);

        const refIvs = referenceIntervals(s.createdAtMs, s.toggles, s.currentlyHasIteration);
        const refMember = referenceIsMember(refIvs, s.iterationStart, s.asOf);

        // Intervals are known and equal the reference (R8.2, R8.3).
        expect(res.intervals.known).toBe(true);
        if (res.intervals.known) expect(res.intervals.value).toEqual(refIvs);

        // isMember matches the reference (R8.4, R8.11, R8.12).
        expect(res.isMember.known).toBe(true);
        if (res.isMember.known) expect(res.isMember.value).toBe(refMember);

        // added_after_start / removed_before_as_of match the reference (R8.5, R8.6).
        const refAdded = refMember ? referenceAddedAfterStart(refIvs, s.iterationStart, s.asOf) : null;
        const refRemoved = refMember ? referenceRemovedBeforeAsOf(refIvs, s.asOf) : null;
        expect(res.addedAfterStart.known).toBe(true);
        if (res.addedAfterStart.known) expect(res.addedAfterStart.value).toBe(refAdded);
        expect(res.removedBeforeAsOf.known).toBe(true);
        if (res.removedBeforeAsOf.known) expect(res.removedBeforeAsOf.value).toBe(refRemoved);

        // Every item marked added_after_start or removed_before_as_of is a member
        // (design Property 17; R8.5, R8.6).
        if (res.addedAfterStart.known && res.addedAfterStart.value !== null) {
          expect(refMember).toBe(true);
        }
        if (res.removedBeforeAsOf.known && res.removedBeforeAsOf.value !== null) {
          expect(refMember).toBe(true);
        }
      }),
      { numRuns: 200 },
    );
  });

  it('non-members (intervals all end <= start or all start > asOf) are classified false', () => {
    fc.assert(
      fc.property(scenarioArb, (s) => {
        const input = buildInput(s, 'full', true);
        const res = reconstructMembership(input);
        if (!res.isMember.known || !res.intervals.known) return;

        const ivs = res.intervals.value;
        const allEndBeforeStart =
          ivs.length > 0 && ivs.every((iv) => iv.end !== null && iv.end <= s.iterationStart);
        const allStartAfterAsOf = ivs.length > 0 && ivs.every((iv) => iv.start > s.asOf);

        if (ivs.length === 0 || allEndBeforeStart || allStartAfterAsOf) {
          expect(res.isMember.value).toBe(false);
          // R8.11: non-members carry null mid-iteration markers.
          if (res.addedAfterStart.known) expect(res.addedAfterStart.value).toBeNull();
          if (res.removedBeforeAsOf.known) expect(res.removedBeforeAsOf.value).toBeNull();
        }
      }),
      { numRuns: 200 },
    );
  });

  it('boundary timestamps equal to iterationStart / asOf follow the half-open rule (R8.12)', () => {
    // A single interval [start, end). An interval ending exactly at iterationStart
    // does not count (needs end > iterStart); an interval starting exactly at asOf
    // does count (start <= asOf).
    const createdAt = 1_000;
    const iterStart = 10_000;
    const asOf = 20_000;

    // Added exactly at asOf, never removed => open interval [asOf, null): member.
    const addedAtAsOf = reconstructMembership({
      item: {
        sourceId: 'W-1', key: 'TST-1', type: 'Task', title: 't', currentStatusId: '10',
        currentStage: 'active', createdAt: { utcMs: createdAt, sourceOffset: '+00:00' },
        updatedAt: null, resolvedAt: null, currentIterationIds: [ITER], currentBlocked: false,
        projectId: 'P1', sourceLink: null, assignee: null,
      },
      events: [iterationChangeEvent(asOf, 0, 'add', ITER)],
      iterationId: ITER, iterationStart: iterStart, asOf, historyState: 'full',
      iterationHistorySupported: true,
    });
    expect(addedAtAsOf.isMember.known && addedAtAsOf.isMember.value).toBe(true);

    // Interval that ends exactly at iterationStart: [created, iterStart). end === iterStart
    // is not > iterStart, so not a member.
    const removedAtStart = reconstructMembership({
      item: {
        sourceId: 'W-1', key: 'TST-1', type: 'Task', title: 't', currentStatusId: '10',
        currentStage: 'active', createdAt: { utcMs: createdAt, sourceOffset: '+00:00' },
        updatedAt: null, resolvedAt: null, currentIterationIds: [], currentBlocked: false,
        projectId: 'P1', sourceLink: null, assignee: null,
      },
      // Leading removal opens at creation, closes at iterStart.
      events: [iterationChangeEvent(iterStart, 0, 'remove', ITER)],
      iterationId: ITER, iterationStart: iterStart, asOf, historyState: 'full',
      iterationHistorySupported: true,
    });
    expect(removedAtStart.intervals.known && removedAtStart.intervals.value).toEqual([
      { start: createdAt, end: iterStart },
    ]);
    expect(removedAtStart.isMember.known && removedAtStart.isMember.value).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// Property 18: Insufficient history yields unknown membership (R8.7)
// ---------------------------------------------------------------------------

describe('Property 18: Insufficient history yields unknown membership', () => {
  it('partial history or non-supported ITERATION_HISTORY => all four values unknown(ITERATION_HISTORY), never a guess', () => {
    fc.assert(
      fc.property(
        scenarioArb,
        fc.constantFrom<HistoryState>('full', 'partial'),
        supportLevelArb,
        (s, historyState, level) => {
          const supported = level === 'supported';
          const input = buildInput(s, historyState, supported);
          const res = reconstructMembership(input);

          const insufficient = historyState !== 'full' || !supported;

          if (insufficient) {
            // No true/false guess: every field is unknown with the ITERATION_HISTORY reason.
            expect(res.intervals.known).toBe(false);
            expect(res.isMember.known).toBe(false);
            expect(res.addedAfterStart.known).toBe(false);
            expect(res.removedBeforeAsOf.known).toBe(false);
            if (!res.intervals.known) expect(res.intervals.reason).toBe('ITERATION_HISTORY');
            if (!res.isMember.known) expect(res.isMember.reason).toBe('ITERATION_HISTORY');
            if (!res.addedAfterStart.known) expect(res.addedAfterStart.reason).toBe('ITERATION_HISTORY');
            if (!res.removedBeforeAsOf.known) expect(res.removedBeforeAsOf.reason).toBe('ITERATION_HISTORY');
          } else {
            // Full + supported: never unknown.
            expect(res.isMember.known).toBe(true);
          }
        },
      ),
    );
  });
});
