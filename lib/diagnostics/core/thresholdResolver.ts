/**
 * Threshold_Resolver — `core/thresholdResolver.ts` (R23.1–R23.7, R23.9, R23.10).
 *
 * Resolves the effective {@link ResolvedThreshold} for every threshold-based
 * rule of a Team_Configuration, frozen alongside the Evidence_Snapshot. Each
 * record carries the applied `value`, `unit` and `source`, the originally
 * configured source, the configured parameters (P, N, fraction, minimum sample
 * size), the sample size, the IDs of the Iterations and Evidence_Snapshots
 * used, and any fallback reason (R23.9). A published Snapshot never needs
 * recomputation (R23.10): callers freeze the returned list verbatim.
 *
 * Sources:
 *   - `fixed`: `definition.fixed`.
 *   - `team_percentile` (Stage-age rules only): nearest-rank percentile P of the
 *     completed Stage visits of the baseline Iterations' published Snapshots.
 *     Falls back to `fixed` with `no_qualifying_iterations` or
 *     `insufficient_samples` (R23.7), recording the sample count found and the
 *     minimum required.
 *   - `iteration_relative` (Stage-age rules only): fraction × Working_Days
 *     between the Iteration's start and end, rounded to 2 decimals (R23.6).
 *
 * The Stage-age rules are AGEING_WIP (active Stage) and TESTING_WAIT (testing
 * Stage). Any other rule configured with an advanced source falls back to
 * `fixed` with `source_not_applicable` (the Configuration_Service rejects this
 * on save, R23.8; the resolver stays total for stored legacy versions).
 *
 * The baseline data is passed IN through {@link ThresholdContext}; this module
 * performs no database read. Without a context, advanced sources fall back to
 * `fixed` (`no_qualifying_iterations` / `iteration_relative_unavailable`).
 *
 * Purity contract for everything under `lib/diagnostics/core` (R13.10, design D1):
 * no clock reads, no randomness, no I/O, no connector/database/framework
 * imports. This module is a pure function of its inputs.
 */

import { nearestRankPercentile, collectStageVisitSamples, type StageVisitEvent } from './percentile';
import { selectBaselineIterations } from './thresholdBaseline';
import { workingCalendarFrom, workingDays } from './workingDays';
import type {
  IterationSummary,
  ResolvedThreshold,
  RuleId,
  Stage,
  TeamConfiguration,
  ThresholdDefinition,
  ThresholdFallbackReason,
} from '@/lib/diagnostics/core/types';

/** Stage-age rules and the Stage each one measures (R23.1). */
export const STAGE_AGE_RULE_STAGE = {
  AGEING_WIP: 'active',
  TESTING_WAIT: 'testing',
} as const satisfies Partial<Record<RuleId, Stage>>;

/** Default percentile and Iteration count when the definition omits them. */
const DEFAULT_PERCENTILE = 85;
const DEFAULT_ITERATIONS = 6;

/** One baseline Iteration's published Snapshot data (read by the service layer). */
export interface BaselineSnapshotInput {
  iterationId: string;
  snapshotId: string;
  /** `status_change` Flow_Events of the Snapshot (other types are ignored). */
  events: StageVisitEvent[];
  /** Work_Items whose history in that Snapshot is Full_History (R23.2). */
  fullHistoryItemIds: string[];
}

/** Everything advanced Threshold_Sources need beyond the Team_Configuration. */
export interface ThresholdContext {
  /** The selected Iteration (start/end drive `iteration_relative`). */
  iteration: Pick<IterationSummary, 'id' | 'startTime' | 'endTime'>;
  /** Iterations of the SAME Connection_Scope (any state; the resolver filters). */
  candidateIterations: IterationSummary[];
  /** Published Snapshot data, at most one (the highest revision) per Iteration. */
  baselines: BaselineSnapshotInput[];
}

/** Echo the configured, source-specific parameters onto the resolved record (R23.9). */
function configuredParams(
  definition: ThresholdDefinition,
  minSampleSize: number,
): ResolvedThreshold['params'] {
  const params: ResolvedThreshold['params'] = {};
  if (definition.percentile !== undefined) params.percentile = definition.percentile;
  if (definition.iterations !== undefined) params.iterations = definition.iterations;
  if (definition.fraction !== undefined) params.fraction = definition.fraction;
  if (definition.source === 'team_percentile') params.minSampleSize = minSampleSize;
  return params;
}

function fallback(base: ResolvedThreshold, reason: ThresholdFallbackReason): ResolvedThreshold {
  return { ...base, fallbackReason: reason };
}

function parseMs(iso: string | undefined): number | null {
  if (iso === undefined) return null;
  const ms = Date.parse(iso);
  return Number.isNaN(ms) ? null : ms;
}

function round2(value: number): number {
  return Math.round(value * 100) / 100;
}

function resolveIterationRelative(
  base: ResolvedThreshold,
  definition: ThresholdDefinition,
  config: TeamConfiguration | Pick<TeamConfiguration, 'timezone' | 'workingWeekdays' | 'holidays'>,
  context: ThresholdContext | undefined,
): ResolvedThreshold {
  const start = parseMs(context?.iteration.startTime);
  const end = parseMs(context?.iteration.endTime);
  if (definition.fraction === undefined || start === null || end === null || end < start) {
    return fallback(base, 'iteration_relative_unavailable');
  }
  const days = workingDays(start, end, workingCalendarFrom(config));
  if (!days.known) return fallback(base, 'iteration_relative_unavailable');
  return {
    ...base,
    value: round2(definition.fraction * days.value),
    source: 'iteration_relative',
    iterationIds: context ? [context.iteration.id] : [],
  };
}

function resolveTeamPercentile(
  base: ResolvedThreshold,
  definition: ThresholdDefinition,
  stage: Stage,
  config: TeamConfiguration,
  context: ThresholdContext | undefined,
): ResolvedThreshold {
  const percentile = definition.percentile ?? DEFAULT_PERCENTILE;
  const count = definition.iterations ?? DEFAULT_ITERATIONS;
  const minimum = config.percentileMinSampleSize;

  if (!context) return fallback({ ...base, sampleSize: 0 }, 'no_qualifying_iterations');

  const baselineByIteration = new Map<string, BaselineSnapshotInput>();
  for (const b of context.baselines) {
    if (!baselineByIteration.has(b.iterationId)) baselineByIteration.set(b.iterationId, b);
  }
  const { used } = selectBaselineIterations(
    context.iteration,
    context.candidateIterations,
    count,
    new Set(baselineByIteration.keys()),
  );
  if (used.length === 0) return fallback({ ...base, sampleSize: 0 }, 'no_qualifying_iterations');

  const calendar = workingCalendarFrom(config);
  const samples: number[] = [];
  const snapshotIds: string[] = [];
  for (const iteration of used) {
    const baseline = baselineByIteration.get(iteration.id);
    if (!baseline) continue;
    snapshotIds.push(baseline.snapshotId);
    samples.push(
      ...collectStageVisitSamples(baseline.events, stage, calendar, new Set(baseline.fullHistoryItemIds)),
    );
  }

  const withSources: ResolvedThreshold = {
    ...base,
    sampleSize: samples.length,
    iterationIds: used.map((it) => it.id),
    snapshotIds,
  };
  const value = nearestRankPercentile(samples, percentile);
  if (value === null || samples.length < minimum) return fallback(withSources, 'insufficient_samples');
  return { ...withSources, value, source: 'team_percentile' };
}

/**
 * Resolve the Threshold for a single rule.
 *
 * The result always has a value: when an advanced source cannot be computed the
 * rule's `fixed` value is applied with the applied `source` set to `'fixed'`,
 * `configuredSource` preserving the Facilitator's choice and `fallbackReason`
 * naming why (R23.7).
 */
export function resolveThreshold(
  ruleId: RuleId,
  definition: ThresholdDefinition,
  config: TeamConfiguration | Pick<TeamConfiguration, 'percentileMinSampleSize'>,
  context?: ThresholdContext,
): ResolvedThreshold {
  const configuredSource = definition.source;
  const base: ResolvedThreshold = {
    ruleId,
    value: definition.fixed,
    unit: definition.unit,
    source: 'fixed',
    configuredSource,
    params: configuredParams(definition, config.percentileMinSampleSize),
    sampleSize: null,
    iterationIds: [],
    snapshotIds: [],
  };
  if (configuredSource === 'fixed') return base;

  const stage = (STAGE_AGE_RULE_STAGE as Partial<Record<RuleId, Stage>>)[ruleId];
  if (stage === undefined) return fallback(base, 'source_not_applicable');

  // The full configuration is needed for calendar and minimum sample size; a
  // bare `Pick` (legacy callers) cannot compute an advanced source.
  if (!('timezone' in config)) return fallback(base, 'source_not_yet_supported');

  return configuredSource === 'iteration_relative'
    ? resolveIterationRelative(base, definition, config, context)
    : resolveTeamPercentile(base, definition, stage, config, context);
}

/**
 * Resolve every configured rule Threshold in the Team_Configuration into a
 * frozen {@link ResolvedThreshold} list (R23.9). Rules are emitted in the
 * Team_Configuration's own key order; a Snapshot caller freezes the returned
 * array verbatim. Deterministic for a given configuration and context.
 */
export function resolveThresholds(
  config: TeamConfiguration,
  context?: ThresholdContext,
): ResolvedThreshold[] {
  const resolved: ResolvedThreshold[] = [];
  for (const [ruleId, definition] of Object.entries(config.thresholds) as [
    RuleId,
    ThresholdDefinition | undefined,
  ][]) {
    if (definition === undefined) continue;
    resolved.push(resolveThreshold(ruleId, definition, config, context));
  }
  return resolved;
}
