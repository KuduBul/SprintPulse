/**
 * Typed domain errors for the experiment and backfill services
 * (flow-experiment-support). Kept free of service and database imports so the
 * shared route error mapper can import them cheaply.
 */
import type { AssignmentRule } from '@/lib/diagnostics/core/experimentPeriods';

/** A period assignment broke a rule of R15.3. Routes return 400 with the rule. */
export class ExperimentRuleError extends Error {
  readonly code = 'EXPERIMENT_RULE_VIOLATED' as const;
  readonly rule: AssignmentRule;
  readonly iterationId: string | undefined;
  constructor(rule: AssignmentRule, message: string, iterationId?: string) {
    super(message);
    this.name = 'ExperimentRuleError';
    this.rule = rule;
    this.iterationId = iterationId;
  }
}

export type BackfillRule =
  | 'ITERATION_NOT_CLOSED'
  | 'ITERATION_NOT_FOUND'
  | 'DUPLICATE_ITERATION'
  | 'ACTIVE_RUN_EXISTS';

/**
 * A backfill request broke a rule of R16.1 or R16.3. `ACTIVE_RUN_EXISTS` is a
 * 409 carrying the existing run's ID; the others are 400 naming the Iteration.
 */
export class BackfillRuleError extends Error {
  readonly code = 'BACKFILL_RULE_VIOLATED' as const;
  readonly rule: BackfillRule;
  readonly iterationId: string | undefined;
  readonly activeRunId: string | undefined;
  constructor(rule: BackfillRule, message: string, extra: { iterationId?: string; activeRunId?: string } = {}) {
    super(message);
    this.name = 'BackfillRuleError';
    this.rule = rule;
    this.iterationId = extra.iterationId;
    this.activeRunId = extra.activeRunId;
  }
}
