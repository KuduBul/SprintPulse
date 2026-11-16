/**
 * Threshold_Resolver — `core/thresholdResolver.ts` (R23.1, R23.9, R23.10).
 *
 * Resolves the effective {@link ResolvedThreshold} for every threshold-based
 * rule of a Team_Configuration, frozen alongside the Evidence_Snapshot. Each
 * record carries the applied `value`, `unit` and `source`, the originally
 * configured source, the configured parameters (P, N, fraction, minimum sample
 * size), the sample size, and the IDs of the Iterations and Evidence_Snapshots
 * used — exactly the fields R23.9 freezes with the Snapshot so that a published
 * Snapshot never needs recomputation (R23.10).
 *
 * Milestone scope (task 7.1):
 *   - `fixed` is fully resolved: `value = definition.fixed`, `unit` and applied
 *     `source: 'fixed'` copied from the definition. No samples, no Iterations,
 *     no Snapshots consulted.
 *   - `team_percentile` and `iteration_relative` are NOT yet computed (they
 *     arrive in Milestone 4). Rather than throw, the resolver returns a typed
 *     "not yet supported" result that FALLS BACK to the rule's always-present
 *     `fixed` value: the applied `source` becomes `'fixed'`, `configuredSource`
 *     preserves what the Facilitator chose, and `fallbackReason` is set to
 *     {@link ThresholdFallbackReason} `'source_not_yet_supported'` so the
 *     fallback is unambiguous on the record. The configured params (percentile,
 *     iterations, fraction) are still echoed into `params` for later drift
 *     comparison.
 *
 * Purity contract for everything under `lib/diagnostics/core` (R13.10, design D1):
 * no clock reads, no randomness, no I/O, no connector/database/framework
 * imports. This module is a pure function of its Team_Configuration input.
 */

import type {
  ResolvedThreshold,
  RuleId,
  TeamConfiguration,
  ThresholdDefinition,
  ThresholdFallbackReason,
  ThresholdSource,
} from '@/lib/diagnostics/core/types';

/**
 * Sources whose resolution logic does not land until Milestone 4. Until then
 * every one of them falls back to `fixed` with a `source_not_yet_supported`
 * note on the {@link ResolvedThreshold}.
 */
const NOT_YET_SUPPORTED_SOURCES: ReadonlySet<ThresholdSource> = new Set<ThresholdSource>([
  'team_percentile',
  'iteration_relative',
]);

/** Fallback reason recorded when a source is deferred to Milestone 4 (R23.7 shape). */
const SOURCE_NOT_YET_SUPPORTED: ThresholdFallbackReason = 'source_not_yet_supported';

/** True while a Threshold_Source is configured but not yet implemented (task 7.1). */
export function isSourceNotYetSupported(source: ThresholdSource): boolean {
  return NOT_YET_SUPPORTED_SOURCES.has(source);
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

/**
 * Resolve the Threshold for a single rule.
 *
 * `fixed` resolves directly to its configured value. `team_percentile` and
 * `iteration_relative` are not yet computed, so the result falls back to the
 * rule's `fixed` value with the applied `source` set to `'fixed'`,
 * `configuredSource` preserving the original choice, and
 * `fallbackReason: 'source_not_yet_supported'` (R23.1 fallback contract).
 *
 * No samples, Iterations or Snapshots are consulted in this milestone, so
 * `sampleSize` is `null` and `iterationIds` / `snapshotIds` are empty.
 */
export function resolveThreshold(
  ruleId: RuleId,
  definition: ThresholdDefinition,
  config: Pick<TeamConfiguration, 'percentileMinSampleSize'>,
): ResolvedThreshold {
  const configuredSource = definition.source;
  const notYetSupported = isSourceNotYetSupported(configuredSource);

  // Milestone 1: everything resolves to the always-present `fixed` value,
  // either because the configured source IS `fixed`, or because the advanced
  // source is deferred and falls back to `fixed`.
  const resolved: ResolvedThreshold = {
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

  if (notYetSupported) resolved.fallbackReason = SOURCE_NOT_YET_SUPPORTED;
  return resolved;
}

/**
 * Resolve every configured rule Threshold in the Team_Configuration into a
 * frozen {@link ResolvedThreshold} list (R23.9). Rules are emitted in the
 * Team_Configuration's own key order; a Snapshot caller freezes the returned
 * array verbatim.
 *
 * Entry point for task 7.1: pure, deterministic, and dependent only on the
 * configuration. `fixed` is resolved; `team_percentile` and
 * `iteration_relative` fall back to `fixed` with `source_not_yet_supported`.
 */
export function resolveThresholds(config: TeamConfiguration): ResolvedThreshold[] {
  const resolved: ResolvedThreshold[] = [];
  for (const [ruleId, definition] of Object.entries(config.thresholds) as [
    RuleId,
    ThresholdDefinition | undefined,
  ][]) {
    if (definition === undefined) continue;
    resolved.push(resolveThreshold(ruleId, definition, config));
  }
  return resolved;
}
