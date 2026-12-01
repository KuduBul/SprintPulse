/**
 * Period assignment property test for `core/experimentPeriods.ts`.
 *
 *  - Property FX-P15: baseline starts before experiment; each Iteration once
 *    (flow-experiment-support R15.2, R15.3)
 *
 * Statement: an assignment set is accepted exactly when every Iteration is
 * assigned once, every baseline Iteration is closed and dated, and every
 * baseline Iteration starts strictly before every dated experiment Iteration.
 * When it is accepted the rows hold each Iteration once and number each period
 * 1..n in start order. The reference model below checks the rules pairwise,
 * independently of the implementation.
 */
import { describe, expect, it } from 'vitest';
import fc from 'fast-check';
import {
  validateAssignments,
  type ExperimentPeriod,
  type IterationTiming,
} from '@/lib/diagnostics/core/experimentPeriods';

const DAY = 86_400_000;
const T0 = Date.UTC(2030, 0, 1);

interface Case {
  iterations: IterationTiming[];
  assignments: { iterationId: string; period: ExperimentPeriod }[];
}

const iterationArb = (index: number): fc.Arbitrary<IterationTiming> =>
  fc
    .record({
      state: fc.constantFrom<'future' | 'active' | 'closed'>('future', 'active', 'closed', 'closed'),
      // Small day range so equal starts happen; `null` means undated.
      day: fc.option(fc.integer({ min: 0, max: 12 }), { nil: null }),
    })
    .map(({ state, day }) => ({
      id: `${9000 + index}`,
      state,
      ...(day === null ? {} : { startTime: new Date(T0 + day * DAY).toISOString() }),
    }));

const caseArb: fc.Arbitrary<Case> = fc
  .integer({ min: 1, max: 8 })
  .chain((n) => fc.tuple(...Array.from({ length: n }, (_, i) => iterationArb(i))))
  .chain((iterations) =>
    fc
      .array(
        fc.record({
          // Occasionally an ID that is not in the board, or a repeat.
          pick: fc.integer({ min: 0, max: iterations.length + 1 }),
          period: fc.constantFrom<ExperimentPeriod>('baseline', 'experiment'),
        }),
        { maxLength: 8 },
      )
      .map((picks) => ({
        iterations,
        assignments: picks.map((p) => ({
          iterationId: iterations[p.pick]?.id ?? '9999',
          period: p.period,
        })),
      })),
  );

function startMs(it: IterationTiming): number | null {
  return it.startTime === undefined ? null : Date.parse(it.startTime);
}

/** Reference verdict: true when the set satisfies every rule. */
function reference({ iterations, assignments }: Case): boolean {
  const ids = assignments.map((a) => a.iterationId);
  if (new Set(ids).size !== ids.length) return false;
  const byId = new Map(iterations.map((it) => [it.id, it] as const));
  const assigned = assignments.map((a) => ({ a, it: byId.get(a.iterationId) }));
  if (assigned.some((x) => x.it === undefined)) return false;
  const baselines = assigned.filter((x) => x.a.period === 'baseline');
  const experiments = assigned.filter((x) => x.a.period === 'experiment');
  for (const b of baselines) {
    if (b.it?.state !== 'closed') return false;
    if (b.it === undefined || startMs(b.it) === null) return false;
  }
  for (const b of baselines) {
    for (const e of experiments) {
      const bs = b.it ? startMs(b.it) : null;
      const es = e.it ? startMs(e.it) : null;
      if (bs !== null && es !== null && !(bs < es)) return false;
    }
  }
  return true;
}

describe('Property FX-P15: period assignment', () => {
  it('accepts exactly the sets that satisfy the rules', () => {
    fc.assert(
      fc.property(caseArb, (c) => {
        const result = validateAssignments(c.assignments, c.iterations);
        expect(result.ok).toBe(reference(c));
      }),
      { numRuns: 300 },
    );
  });

  it('stores each Iteration once, numbered 1..n in start order within its period', () => {
    fc.assert(
      fc.property(caseArb, (c) => {
        const result = validateAssignments(c.assignments, c.iterations);
        if (!result.ok) return;
        expect(result.rows).toHaveLength(c.assignments.length);
        expect(new Set(result.rows.map((r) => r.iterationId)).size).toBe(result.rows.length);
        const byId = new Map(c.iterations.map((it) => [it.id, it] as const));
        for (const period of ['baseline', 'experiment'] as const) {
          const rows = result.rows.filter((r) => r.period === period);
          expect(rows.map((r) => r.ordinal)).toEqual(rows.map((_, i) => i + 1));
          const starts = rows.map((r) => {
            const it = byId.get(r.iterationId);
            return it ? (startMs(it) ?? Number.POSITIVE_INFINITY) : Number.NaN;
          });
          expect(starts).toEqual([...starts].sort((a, b) => a - b));
        }
      }),
      { numRuns: 200 },
    );
  });

  it('names a rule and the Iteration when it rejects', () => {
    const result = validateAssignments(
      [{ iterationId: '9001', period: 'baseline' }],
      [{ id: '9001', state: 'active', startTime: new Date(T0).toISOString() }],
    );
    expect(result).toMatchObject({ ok: false, rule: 'BASELINE_MUST_BE_CLOSED', iterationId: '9001' });
  });

  it('rejects a baseline that starts on the same day as an experiment Iteration', () => {
    const start = new Date(T0).toISOString();
    const result = validateAssignments(
      [
        { iterationId: '9001', period: 'baseline' },
        { iterationId: '9002', period: 'experiment' },
      ],
      [
        { id: '9001', state: 'closed', startTime: start },
        { id: '9002', state: 'active', startTime: start },
      ],
    );
    expect(result).toMatchObject({ ok: false, rule: 'BASELINE_BEFORE_EXPERIMENT', iterationId: '9002' });
  });
});
