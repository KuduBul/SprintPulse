/**
 * Period assignment rules for a Flow_Experiment (flow-experiment-support R15.2, R15.3).
 *
 * Pure: no I/O. The service passes the Iteration list it read from Discovery and
 * the assignments the Facilitator submitted; this returns either the rows to
 * store (with their order) or the single rule that was violated.
 *
 * Rules, checked in this order:
 *  1. DUPLICATE_ITERATION       an Iteration appears more than once
 *  2. UNKNOWN_ITERATION         an Iteration is not in the Connection_Scope
 *  3. BASELINE_MUST_BE_CLOSED   a baseline Iteration is not closed
 *  4. START_TIME_MISSING        a baseline Iteration has no start time
 *  5. BASELINE_BEFORE_EXPERIMENT every baseline Iteration must start strictly
 *                                before every experiment Iteration
 *
 * An experiment Iteration without a start time (a future Iteration that is not
 * scheduled yet) sorts after every dated one and cannot violate rule 5.
 */

export type ExperimentPeriod = 'baseline' | 'experiment';

export interface PeriodAssignmentInput {
  iterationId: string;
  period: ExperimentPeriod;
}

/** The facts about an Iteration the rules need. */
export interface IterationTiming {
  id: string;
  state: 'future' | 'active' | 'closed';
  /** UTC ISO string; absent when the source has no start. */
  startTime?: string;
}

export type AssignmentRule =
  | 'DUPLICATE_ITERATION'
  | 'UNKNOWN_ITERATION'
  | 'BASELINE_MUST_BE_CLOSED'
  | 'START_TIME_MISSING'
  | 'BASELINE_BEFORE_EXPERIMENT';

export interface AssignmentRow {
  iterationId: string;
  period: ExperimentPeriod;
  /** 1-based position within the period, in start order. */
  ordinal: number;
}

export type AssignmentResult =
  | { ok: true; rows: AssignmentRow[] }
  | { ok: false; rule: AssignmentRule; iterationId?: string; message: string };

function startMs(timing: IterationTiming): number {
  if (timing.startTime === undefined) return Number.POSITIVE_INFINITY;
  const ms = Date.parse(timing.startTime);
  return Number.isNaN(ms) ? Number.POSITIVE_INFINITY : ms;
}

function hasStart(timing: IterationTiming): boolean {
  return Number.isFinite(startMs(timing));
}

function fail(rule: AssignmentRule, message: string, iterationId?: string): AssignmentResult {
  return iterationId === undefined
    ? { ok: false, rule, message }
    : { ok: false, rule, iterationId, message };
}

/** Validates a full replacement set of assignments and assigns the order. */
export function validateAssignments(
  assignments: readonly PeriodAssignmentInput[],
  iterations: readonly IterationTiming[],
): AssignmentResult {
  const known = new Map(iterations.map((it) => [it.id, it] as const));

  const seen = new Set<string>();
  for (const a of assignments) {
    if (seen.has(a.iterationId)) {
      return fail(
        'DUPLICATE_ITERATION',
        `Iteration ${a.iterationId} is assigned more than once. Each Iteration belongs to one period.`,
        a.iterationId,
      );
    }
    seen.add(a.iterationId);
  }

  const resolved: { input: PeriodAssignmentInput; timing: IterationTiming }[] = [];
  for (const a of assignments) {
    const timing = known.get(a.iterationId);
    if (!timing) {
      return fail(
        'UNKNOWN_ITERATION',
        `Iteration ${a.iterationId} does not belong to this board.`,
        a.iterationId,
      );
    }
    resolved.push({ input: a, timing });
  }

  for (const { input, timing } of resolved) {
    if (input.period !== 'baseline') continue;
    if (timing.state !== 'closed') {
      return fail(
        'BASELINE_MUST_BE_CLOSED',
        `Iteration ${input.iterationId} is not closed. A baseline Iteration must be closed.`,
        input.iterationId,
      );
    }
    if (!hasStart(timing)) {
      return fail(
        'START_TIME_MISSING',
        `Iteration ${input.iterationId} has no start time, so its order cannot be checked.`,
        input.iterationId,
      );
    }
  }

  const baselines = resolved.filter((r) => r.input.period === 'baseline');
  const experiments = resolved.filter((r) => r.input.period === 'experiment');
  const latestBaselineStart = Math.max(...baselines.map((r) => startMs(r.timing)));
  for (const e of experiments) {
    // An undated experiment Iteration is later than everything dated.
    if (hasStart(e.timing) && startMs(e.timing) <= latestBaselineStart) {
      return fail(
        'BASELINE_BEFORE_EXPERIMENT',
        `Iteration ${e.input.iterationId} starts on or before a baseline Iteration. Every baseline Iteration must start before every experiment Iteration.`,
        e.input.iterationId,
      );
    }
  }

  const rows: AssignmentRow[] = [];
  for (const period of ['baseline', 'experiment'] as const) {
    resolved
      .filter((r) => r.input.period === period)
      .sort((a, b) => {
        const aMs = startMs(a.timing);
        const bMs = startMs(b.timing);
        // Undated Iterations (Infinity) sort last; equal starts break on id.
        if (aMs < bMs) return -1;
        if (aMs > bMs) return 1;
        return a.input.iterationId.localeCompare(b.input.iterationId);
      })
      .forEach((r, index) => {
        rows.push({ iterationId: r.input.iterationId, period, ordinal: index + 1 });
      });
  }
  return { ok: true, rows };
}
