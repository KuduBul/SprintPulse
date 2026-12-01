/**
 * Backfill resumability property test for `core/backfillPlan.ts`.
 *
 *  - Property FX-P16: no second job for the same Iteration after interruption
 *    (flow-experiment-support R16.3)
 *
 * In-memory model of one Backfill_Run. The model's `runStep` mirrors
 * `backfillService.step`: it asks the real planner what to do and performs the
 * same operations in the same order, with an interruption possible between any
 * operation and the write that records its result. The model's refresh
 * operation behaves like `snapshotService.requestRefresh`: a repeat request
 * while a job is open returns that job, and a request for an Iteration that has
 * a finished job returns its published Snapshot.
 *
 * Property: however the run is interrupted and resumed, at most one job is ever
 * created per Iteration, every Iteration ends terminal, and a run that finishes
 * is resumable to the same result.
 */
import { describe, expect, it } from 'vitest';
import fc from 'fast-check';
import {
  entryFromJobOutcome,
  firstOpenIndex,
  nextBackfillAction,
  type BackfillEntry,
} from '@/lib/diagnostics/core/backfillPlan';

interface ModelJob {
  id: string;
  iterationId: string;
  /** Steps left before the job is terminal. */
  remaining: number;
  outcome: 'completed' | 'failed';
}

class Model {
  /** The persisted run: only this survives an interruption. */
  entries: BackfillEntry[];
  readonly jobs: ModelJob[] = [];
  readonly createdPerIteration = new Map<string, number>();
  constructor(
    iterationIds: string[],
    private readonly stepsPerJob: Map<string, number>,
    private readonly failing: Set<string>,
  ) {
    this.entries = iterationIds.map((iterationId) => ({ iterationId, state: 'pending' }));
  }

  /** Like requestRefresh: collapses to the open job, or returns the finished Snapshot. */
  private requestRefresh(iterationId: string): { jobId: string } | { snapshotId: string } {
    const existing = this.jobs.find((j) => j.iterationId === iterationId);
    if (existing) {
      return existing.remaining > 0 || existing.outcome === 'failed'
        ? { jobId: existing.id }
        : { snapshotId: `snap-${existing.id}` };
    }
    const job: ModelJob = {
      id: `job-${this.jobs.length + 1}`,
      iterationId,
      remaining: this.stepsPerJob.get(iterationId) ?? 1,
      outcome: this.failing.has(iterationId) ? 'failed' : 'completed',
    };
    this.jobs.push(job);
    this.createdPerIteration.set(iterationId, (this.createdPerIteration.get(iterationId) ?? 0) + 1);
    return { jobId: job.id };
  }

  /**
   * One service step. `interruptAt` is the operation after which the process
   * dies before persisting: 0 = right after the source call, never persisted.
   */
  runStep(interrupt: boolean): 'interrupted' | 'ok' | 'finished' {
    const action = nextBackfillAction(this.entries);
    if (action.kind === 'finish') return 'finished';
    const entry = this.entries[action.index];
    if (!entry) throw new Error('missing entry');

    if (action.kind === 'start') {
      const result = this.requestRefresh(entry.iterationId);
      if (interrupt) return 'interrupted';
      const next: BackfillEntry =
        'snapshotId' in result
          ? { ...entry, state: 'completed', snapshotId: result.snapshotId, requests: 0 }
          : { ...entry, state: 'running', jobId: result.jobId };
      this.entries = this.entries.map((e, i) => (i === action.index ? next : e));
      return 'ok';
    }

    const job = this.jobs.find((j) => j.id === action.jobId);
    if (!job) throw new Error('drive pointed at an unknown job');
    if (job.remaining > 0) job.remaining -= 1;
    if (interrupt) return 'interrupted';
    if (job.remaining === 0) {
      const done = entryFromJobOutcome(entry, {
        state: job.outcome,
        snapshotId: job.outcome === 'completed' ? `snap-${job.id}` : null,
        failureReason: job.outcome === 'failed' ? 'JOB_FAILED' : null,
        requests: 3,
      });
      this.entries = this.entries.map((e, i) => (i === action.index ? done : e));
    }
    return 'ok';
  }
}

const planArb = fc.record({
  count: fc.integer({ min: 1, max: 12 }),
  steps: fc.array(fc.integer({ min: 1, max: 4 }), { minLength: 12, maxLength: 12 }),
  failing: fc.array(fc.boolean(), { minLength: 12, maxLength: 12 }),
  // For each step: whether the process is interrupted during it.
  interrupts: fc.array(fc.boolean(), { minLength: 0, maxLength: 80 }),
});

describe('Property FX-P16: backfill resumability', () => {
  it('never creates a second job for an Iteration, whatever the interruptions', () => {
    fc.assert(
      fc.property(planArb, (plan) => {
        const ids = Array.from({ length: plan.count }, (_, i) => `${9000 + i}`);
        const model = new Model(
          ids,
          new Map(ids.map((id, i) => [id, plan.steps[i] ?? 1] as const)),
          new Set(ids.filter((_, i) => plan.failing[i])),
        );

        let guard = 0;
        let cursor = 0;
        for (;;) {
          // Interruptions come from the plan; once it runs out the run proceeds cleanly.
          const interrupt = plan.interrupts[cursor++] ?? false;
          const outcome = model.runStep(interrupt);
          if (outcome === 'finished') break;
          if (++guard > 2000) throw new Error('run did not finish');
        }

        for (const id of ids) expect(model.createdPerIteration.get(id) ?? 0).toBeLessThanOrEqual(1);
        expect(model.entries.every((e) => e.state === 'completed' || e.state === 'failed')).toBe(true);
        expect(firstOpenIndex(model.entries)).toBe(model.entries.length);
        // Failed Iterations did not stop the run: later ones still finished.
        expect(model.entries).toHaveLength(plan.count);
      }),
      { numRuns: 300 },
    );
  });

  it('resumes at the first Iteration that is not finished, driving a recorded job rather than starting one', () => {
    const entries: BackfillEntry[] = [
      { iterationId: '1', state: 'completed', snapshotId: 's1' },
      { iterationId: '2', state: 'failed', reasonCode: 'JOB_FAILED' },
      { iterationId: '3', state: 'running', jobId: 'job-3' },
      { iterationId: '4', state: 'pending' },
    ];
    expect(nextBackfillAction(entries)).toEqual({ kind: 'drive', index: 2, jobId: 'job-3' });
    expect(nextBackfillAction(entries.map((e, i) => (i === 2 ? { ...e, state: 'completed' } : e)))).toEqual({
      kind: 'start',
      index: 3,
    });
  });
});
