/**
 * Blocking_Signal (flow-experiment-support R7) — `core/calculator/blockingSignal.ts`.
 *
 * A team that has not been recording blocking must not read as a team with no
 * blockers. The Blocking_Signal states whether the source holds any evidence that
 * blocking is recorded for the evidence window:
 *
 *  - `recorded` when at least one Iteration_Member has a blocking flag change
 *    inside the window, or entered a status in the configured blocked set inside
 *    the window, or the Iteration starts on or after the `blockingRecordedSince`
 *    date (a business-timezone date the Facilitator sets once the team records
 *    blocking, so that a genuine zero stays distinguishable);
 *  - `absent` otherwise.
 *
 * The window is `[iterationStart, asOf]`, both ends inclusive, matching the
 * as-of replay rule that an event at the As_Of_Time is included.
 *
 * When the signal is `absent`, every blocking-derived Measure is
 * `unknown('BLOCKING_SIGNAL_ABSENT')` with Confidence `unknown`, the rules
 * CURRENTLY_BLOCKED and REPEATEDLY_BLOCKED are `unknown` and emit no
 * Observation, and the `BLOCKING_SIGNAL_ABSENT` Quality_Issue is added (R7.2,
 * R7.3). The gate runs before any blocking incident value is consulted, so a
 * numeric blocking value can never leak through (R7.7).
 *
 * Only Measure_Set_Version 2 Snapshots use this (R7.6): Version 1 Snapshots keep
 * their stored blocking Measures.
 *
 * Purity contract for everything under `lib/diagnostics/core`:
 *   - no clock reads, no randomness;
 *   - no I/O, no framework or connector imports;
 *   - no source-system vocabulary.
 *
 * Example (synthetic data only):
 *   const signal = computeBlockingSignal({ events, blockedStatusIds: ['BLK'], iterationStart, asOf, timezone: 'UTC' });
 *   const gated = gateBlockingMeasures(measures, signal);
 */
import { buildQualityIssue } from '../qualityState';
import { MEASURE_IDS, unknownMeasure } from '../measures';
import type {
  BlockingSignal,
  FlowEvent,
  Measure,
  Observation,
  QualityIssue,
  RuleId,
  RuleResult,
} from '../types';
import { unknown } from '../types';
import { isValidTimeZone, localDateKey } from '../workingDays';

export interface BlockingSignalInput {
  /** Flow_Events of every Iteration_Member (all event types may be present). */
  events: readonly FlowEvent[];
  /** Configured blocked status IDs (`sets.blocked`). */
  blockedStatusIds: readonly string[];
  /** Iteration start, UTC ms. */
  iterationStart: number;
  /** As_Of_Time, UTC ms. */
  asOf: number;
  /** Business timezone, for the `blockingRecordedSince` date comparison. */
  timezone: string;
  /** ISO date (YYYY-MM-DD) in the business timezone. */
  blockingRecordedSince?: string;
}

/** Decides the Blocking_Signal for one Snapshot (R7.1). */
export function computeBlockingSignal(input: BlockingSignalInput): BlockingSignal {
  const { iterationStart, asOf } = input;
  const blocked = new Set(input.blockedStatusIds);

  const evidenceInWindow = input.events.some((e) => {
    if (e.at.utcMs < iterationStart || e.at.utcMs > asOf) return false;
    if (e.type === 'blocking_change') return true;
    return e.type === 'status_change' && e.to !== null && blocked.has(e.to);
  });
  if (evidenceInWindow) return 'recorded';

  const since = input.blockingRecordedSince;
  if (since !== undefined && isValidTimeZone(input.timezone)) {
    // ISO dates compare correctly as strings.
    if (localDateKey(iterationStart, input.timezone) >= since) return 'recorded';
  }
  return 'absent';
}

/** Measures that derive from blocking and so follow the signal (R7.2, R8.4, R8.5). */
export const BLOCKING_DERIVED_MEASURE_IDS: readonly string[] = [
  MEASURE_IDS.blockingIncidencePer10,
  'blocked_time_by_category',
  'blocker_category_coverage',
];

/** Observation rules that read blocking and so follow the signal (R7.2). */
export const BLOCKING_RULE_IDS: readonly RuleId[] = ['CURRENTLY_BLOCKED', 'REPEATEDLY_BLOCKED'];

/**
 * Replaces every blocking-derived Measure with an `unknown` Measure when the
 * signal is `absent` (R7.2). A `recorded` signal returns the Measures unchanged,
 * including a real zero.
 */
export function gateBlockingMeasures(
  measures: readonly Measure[],
  signal: BlockingSignal,
): Measure[] {
  if (signal === 'recorded') return [...measures];
  return measures.map((m) =>
    BLOCKING_DERIVED_MEASURE_IDS.includes(m.id)
      ? unknownMeasure({
          id: m.id,
          kind: m.kind,
          unit: m.unit,
          reason: 'BLOCKING_SIGNAL_ABSENT',
          samplePopulationSize: m.samplePopulationSize,
          qualityState: m.qualityState,
        })
      : m,
  );
}

/**
 * Records CURRENTLY_BLOCKED and REPEATEDLY_BLOCKED as `unknown` when the signal is
 * `absent` (R7.2). Other rule results are untouched.
 */
export function gateBlockingRuleResults(
  results: readonly RuleResult[],
  signal: BlockingSignal,
): RuleResult[] {
  if (signal === 'recorded') return [...results];
  return results.map((r) =>
    BLOCKING_RULE_IDS.includes(r.ruleId)
      ? { ...r, result: unknown<boolean>('BLOCKING_SIGNAL_ABSENT') }
      : r,
  );
}

/**
 * Removes blocking rules from Observations when the signal is `absent` (R7.2):
 * an Observation whose rules are all blocking rules is dropped; a merged one
 * keeps only its other rules. Callers should gate the rule results before the
 * Observation engine runs so no such match exists; this is the second line.
 */
export function dropBlockingObservations(
  observations: readonly Observation[],
  signal: BlockingSignal,
): Observation[] {
  if (signal === 'recorded') return [...observations];
  const out: Observation[] = [];
  for (const o of observations) {
    const rules = o.rules.filter((r) => !BLOCKING_RULE_IDS.includes(r.id));
    if (rules.length === 0) continue;
    out.push(rules.length === o.rules.length ? o : { ...o, rules });
  }
  return out;
}

/**
 * `BLOCKING_SIGNAL_ABSENT` (R7.3): severity `warning`, affected Capability
 * BLOCKING_HISTORY, with remediation naming how to record blocking.
 */
export function blockingSignalAbsentIssue(
  itemsTotal: number,
  affectedMeasures: readonly string[] = BLOCKING_DERIVED_MEASURE_IDS,
): QualityIssue {
  return buildQualityIssue(
    {
      code: 'BLOCKING_SIGNAL_ABSENT',
      severity: 'warning',
      affectedCapabilities: ['BLOCKING_HISTORY'],
      affectedMeasures: [...affectedMeasures],
      affectedItemCount: itemsTotal,
      remediation:
        'No blocking was recorded for this Iteration, so blocking Measures are not shown as numbers. To record blocking, flag the item or move it to a blocked status, or set the blockingRecordedSince date in the team definitions.',
    },
    itemsTotal,
  );
}
