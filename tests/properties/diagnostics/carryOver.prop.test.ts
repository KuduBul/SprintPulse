/**
 * Carry-over property test (task 6.2) for `core/calculator/carryOver.ts`.
 *
 *  - Property 49: Carry-over tri-state and monotonicity (R17.1–R17.8)
 *
 * Design statement (authoritative, design.md "Property 49"):
 *   "For any Iteration_Member history, set of Iterations from the same and
 *    other Scopes, Full_History state and ITERATION_HISTORY level, carry-over is
 *    exactly one of `true`, `false` or `unknown`; it is `true` with a count
 *    equal to the number of distinct same-Scope earlier Iterations with positive
 *    evidence (count Quality_State `partial` when history is partial or the
 *    capability partial); it is `false` with count 0 only for Full_History with
 *    supported ITERATION_HISTORY and no same-Scope evidence; otherwise it is
 *    `unknown` with no count; and adding same-Scope evidence never changes
 *    `true` to anything else."
 *
 * The calculator only ever reads the `earlierIterations` IDs the caller passes,
 * so the "same Scope only" (R17.1, R17.7) selection is the caller's job. These
 * properties pass BOTH same-Scope and other-Scope earlier Iterations and assert
 * that only the same-Scope ones (the ones the caller would actually pass) are
 * counted — i.e. they independently re-derive the expected evidence set rather
 * than echoing the implementation.
 */
import { describe, it, expect } from 'vitest';
import fc from 'fast-check';
import {
  computeCarryOver,
  type CarryOverInput,
} from '@/lib/diagnostics/core/calculator/carryOver';
import type {
  CapabilityReport,
  FlowEvent,
  HistoryState,
  Instant,
  IterationSummary,
  SupportLevel,
  WorkItem,
} from '@/lib/diagnostics/core/types';
import { ALL_CAPABILITIES } from '@/lib/diagnostics/core/types';
import { instantArb } from './arbitraries';

// ---------------------------------------------------------------------------
// Arbitraries local to carry-over (calculator-specific; not shared yet)
// ---------------------------------------------------------------------------

/** Earlier-Iteration IDs the caller would resolve as "same Scope, strictly earlier". */
const EARLIER_IDS = ['E-1', 'E-2', 'E-3', 'E-4'] as const;
/** Current-Iteration field IDs that are NOT earlier Iterations (the selected one, later ones). */
const CURRENT_IDS = ['CUR', 'LATER-1'] as const;

const inst = (utcMs: number): Instant => ({ utcMs, sourceOffset: '+00:00' });

const iterationHistoryLevelArb = fc.constantFrom<SupportLevel>(
  'supported',
  'partial',
  'unsupported',
);

function capabilityReport(iterationHistory: SupportLevel): CapabilityReport {
  return {
    entries: ALL_CAPABILITIES.map((capability) => ({
      capability,
      level: capability === 'ITERATION_HISTORY' ? iterationHistory : ('supported' as SupportLevel),
    })),
  };
}

/** A same-Scope earlier IterationSummary (only `id` is read by the calculator). */
const earlierIterationArb: fc.Arbitrary<IterationSummary> = fc
  .constantFrom(...EARLIER_IDS)
  .map((id) => ({ id, name: id, state: 'closed', scopeId: 'SCOPE-A' }));

/** An `iteration_change` Flow_Event referencing arbitrary earlier/other IDs. */
const iterationChangeArb: fc.Arbitrary<FlowEvent> = fc
  .record({
    at: instantArb,
    // Any mix of earlier IDs, other-Scope IDs and current IDs.
    added: fc.uniqueArray(fc.constantFrom(...EARLIER_IDS, 'OTHER-1', 'OTHER-2', ...CURRENT_IDS), {
      maxLength: 3,
    }),
    removed: fc.uniqueArray(fc.constantFrom(...EARLIER_IDS, 'OTHER-1', 'OTHER-2'), { maxLength: 3 }),
  })
  .map(({ at, added, removed }) => ({
    id: `fe-${at}-${added.join('')}-${removed.join('')}`,
    workItemId: 'W1',
    type: 'iteration_change' as const,
    at: inst(at),
    entryId: `${at}`,
    position: 0,
    from: null,
    to: null,
    added,
    removed,
    actor: null,
  }));

/** A non-iteration Flow_Event (status_change) that must never contribute evidence. */
const statusChangeArb: fc.Arbitrary<FlowEvent> = fc.record({ at: instantArb }).map(({ at }) => ({
  id: `sc-${at}`,
  workItemId: 'W1',
  type: 'status_change' as const,
  at: inst(at),
  entryId: `${at}`,
  position: 0,
  from: '1',
  to: '2',
  actor: null,
}));

const eventsArb: fc.Arbitrary<FlowEvent[]> = fc
  .array(fc.oneof(iterationChangeArb, statusChangeArb), { maxLength: 6 })
  .map((es) => [...es].sort((a, b) => a.at.utcMs - b.at.utcMs));

const workItemArb: fc.Arbitrary<WorkItem> = fc
  .record({ currentIterationIds: fc.uniqueArray(fc.constantFrom(...EARLIER_IDS, ...CURRENT_IDS), { maxLength: 3 }) })
  .map(({ currentIterationIds }) => ({
    sourceId: 'W1',
    key: 'TST-1',
    type: 'Task',
    title: 'x',
    currentStatusId: '2',
    currentStage: 'active',
    createdAt: inst(0),
    updatedAt: null,
    resolvedAt: null,
    currentIterationIds,
    currentBlocked: false,
    projectId: 'P1',
    sourceLink: null,
    assignee: null,
  }));

const historyArb = fc.constantFrom<HistoryState>('full', 'partial');

const inputArb: fc.Arbitrary<CarryOverInput> = fc.record({
  item: workItemArb,
  events: eventsArb,
  earlierIterations: fc.uniqueArray(earlierIterationArb, { selector: (it) => it.id, maxLength: 4 }),
  historyState: historyArb,
  capabilities: iterationHistoryLevelArb.map(capabilityReport),
});

// ---------------------------------------------------------------------------
// Independent reference for the expected evidence set (R17.2, R17.5, R17.7)
// ---------------------------------------------------------------------------

/**
 * The distinct same-Scope earlier Iteration IDs with positive evidence, derived
 * independently of the implementation: an earlier ID appearing in any
 * `iteration_change` added OR removed list, or in `currentIterationIds`.
 */
function expectedEvidence(input: CarryOverInput): Set<string> {
  const earlier = new Set(input.earlierIterations.map((it) => it.id));
  const evidence = new Set<string>();
  for (const e of input.events) {
    if (e.type !== 'iteration_change') continue;
    for (const id of e.added ?? []) if (earlier.has(id)) evidence.add(id);
    for (const id of e.removed ?? []) if (earlier.has(id)) evidence.add(id);
  }
  for (const id of input.item.currentIterationIds) if (earlier.has(id)) evidence.add(id);
  return evidence;
}

function iterationHistoryLevel(cap: CapabilityReport): SupportLevel {
  return cap.entries.find((e) => e.capability === 'ITERATION_HISTORY')?.level ?? 'unsupported';
}

// ---------------------------------------------------------------------------
// Property 49
// ---------------------------------------------------------------------------

describe('Property 49: Carry-over tri-state and monotonicity (R17.1–R17.8)', () => {
  it('is exactly one of true/false/unknown with the right count and quality', () => {
    fc.assert(
      fc.property(inputArb, (input) => {
        const res = computeCarryOver(input);
        const evidence = expectedEvidence(input);
        const fullHistory = input.historyState === 'full';
        const level = iterationHistoryLevel(input.capabilities);

        // R17.8: tri-state — the value is always one of the three shapes.
        if (res.value.known) {
          expect(typeof res.value.value).toBe('boolean');
        } else {
          expect(res.value.reason).toBe('INSUFFICIENT_ITERATION_HISTORY');
        }

        if (evidence.size > 0) {
          // R17.2: `true` regardless of history/capability; R17.5: count = distinct evidence.
          expect(res.value).toEqual({ known: true, value: true });
          expect(res.count).toBe(evidence.size);
          expect(res.count).toBeGreaterThanOrEqual(1);
          // R17.6: count quality is `partial` iff history not full OR capability partial.
          if (!fullHistory || level === 'partial') {
            expect(res.countQuality).toBe('partial');
          } else {
            expect(res.countQuality).toBeUndefined();
          }
        } else if (fullHistory && level === 'supported') {
          // R17.3: `false` with count 0 only here.
          expect(res.value).toEqual({ known: true, value: false });
          expect(res.count).toBe(0);
          expect(res.countQuality).toBeUndefined();
        } else {
          // R17.4: otherwise unknown with no count.
          expect(res.value.known).toBe(false);
          expect(res.count).toBeUndefined();
          expect(res.countQuality).toBeUndefined();
        }
      }),
      { numRuns: 300 },
    );
  });

  it('never records `false` when history is partial or ITERATION_HISTORY is not supported (R17.4)', () => {
    fc.assert(
      fc.property(inputArb, (input) => {
        const res = computeCarryOver(input);
        const fullHistory = input.historyState === 'full';
        const supported = iterationHistoryLevel(input.capabilities) === 'supported';
        if (res.value.known && res.value.value === false) {
          expect(fullHistory && supported).toBe(true);
          expect(expectedEvidence(input).size).toBe(0);
        }
      }),
      { numRuns: 300 },
    );
  });

  it('monotonicity: adding same-Scope evidence never downgrades a `true` (R17.8)', () => {
    // Build a base input, then add one more earlier-Iteration membership event.
    const baseArb = inputArb;
    const extraIdArb = fc.constantFrom(...EARLIER_IDS);
    fc.assert(
      fc.property(baseArb, extraIdArb, instantArb, (base, extraId, at) => {
        // Ensure the extra ID is a resolvable same-Scope earlier Iteration.
        const earlierIterations = base.earlierIterations.some((it) => it.id === extraId)
          ? base.earlierIterations
          : [...base.earlierIterations, { id: extraId, name: extraId, state: 'closed' as const, scopeId: 'SCOPE-A' }];
        const withExtraIteration: CarryOverInput = { ...base, earlierIterations };

        const before = computeCarryOver(withExtraIteration);

        // Add a new iteration_change event placing the item in `extraId`.
        const addEvent: FlowEvent = {
          id: `extra-${at}-${extraId}`,
          workItemId: 'W1',
          type: 'iteration_change',
          at: inst(at),
          entryId: `${at}`,
          position: 0,
          from: null,
          to: null,
          added: [extraId],
          removed: [],
          actor: null,
        };
        const after = computeCarryOver({
          ...withExtraIteration,
          events: [...withExtraIteration.events, addEvent].sort((a, b) => a.at.utcMs - b.at.utcMs),
        });

        // Adding evidence makes/keeps the result `true`.
        expect(after.value).toEqual({ known: true, value: true });
        // And a prior `true` is never downgraded.
        if (before.value.known && before.value.value === true) {
          expect(after.value).toEqual({ known: true, value: true });
          // Count never decreases when evidence is added.
          expect(after.count ?? 0).toBeGreaterThanOrEqual(before.count ?? 0);
        }
      }),
      { numRuns: 300 },
    );
  });
});
