/**
 * Observation ordering and ranking factors (R24.14, R24.15) — `core/ordering.ts`.
 *
 * Pure helpers that order a list of {@link Observation}s and expose each
 * Observation's ranking factors, with no single combined health score (R24.15).
 * The engine in `observationEngine.ts` builds every Observation and calls
 * {@link orderObservations} as the final step; this module owns the comparison
 * logic so the ordering rule lives in one place and can be property-tested on
 * its own (task 8.14, Property 75).
 *
 * Ordering key (design "Observation engine, ordering and normalized excess"):
 *   `[categoryRank(primary), -normalizedExcess, confidenceRank, tieBreak]`
 * applied in that priority:
 *   1. primary category rank, ascending — the rank of the Observation's
 *      highest-ranked rule (R24.14 step 1);
 *   2. normalized excess, descending (R24.14 step 2);
 *   3. Confidence, from `normal` to `low` to `unknown` (R24.14 step 3);
 *   4. tie-break key, ascending in code-point order (R24.14 step 4).
 *
 * Normalized excess (R24.14 step 2):
 *   `threshold > 0 ? (value - threshold) / threshold : primaryValue`
 * where `value` is the Observation's Measure value and `primaryValue` is the
 * rule's primary Measure value when the rule has no positive Threshold (ongoing
 * incident duration for CURRENTLY_BLOCKED, backward-transition count for REWORK,
 * earlier-Iteration count for CARRY_OVER, and so on). The engine supplies both
 * on the Observation's `measureValue` / `ranking.normalizedExcess`; this module
 * only compares them.
 *
 * Code-point comparison (design): string tie-breaks are compared with `<` / `>`
 * on the raw UTF-16 code units, never `localeCompare`, so the order is stable
 * across locales and reproducible (R24.16).
 *
 * Purity contract for everything under `lib/diagnostics/core` (R13.10, design D1):
 *   - no clock reads (`Date.now`, `new Date()` for "now"), no randomness;
 *   - no I/O (`fetch`, Prisma), no framework or connector imports;
 *   - no source-system vocabulary.
 *
 * Example (synthetic data only):
 *   const ordered = orderObservations(observations);
 *   ordered[0].ranking.primaryCategory; // the highest-ranked category present
 */
import type { Confidence, Observation, RuleId, Threshold, Tri } from './types';

// ---------------------------------------------------------------------------
// Category ranks (R24.14 step 1)
// ---------------------------------------------------------------------------

/**
 * Primary-category order (R24.14 step 1). Lower rank sorts first. CURRENTLY_BLOCKED
 * and REPEATEDLY_BLOCKED share the top band, then REWORK, TESTING_WAIT,
 * AGEING_WIP, STALE_FLOW, CARRY_OVER, NEVER_STARTED, SCOPE_OVERLOAD, and finally
 * DATA_QUALITY last.
 */
const CATEGORY_ORDER: readonly RuleId[] = [
  'CURRENTLY_BLOCKED',
  'REPEATEDLY_BLOCKED',
  'REWORK',
  'TESTING_WAIT',
  'AGEING_WIP',
  'STALE_FLOW',
  'CARRY_OVER',
  'NEVER_STARTED',
  'SCOPE_OVERLOAD',
  'DATA_QUALITY',
];

/**
 * The shared rank of the top "blocked" band. CURRENTLY_BLOCKED and
 * REPEATEDLY_BLOCKED both rank here so neither orders before the other purely
 * by category; their order is decided by normalized excess and the later keys
 * (R24.14 step 1: "CURRENTLY_BLOCKED and REPEATEDLY_BLOCKED" together).
 */
const BLOCKED_BAND_RANK = 0;

/**
 * Rank of a rule for primary-category ordering (R24.14 step 1). CURRENTLY_BLOCKED
 * and REPEATEDLY_BLOCKED collapse to the same {@link BLOCKED_BAND_RANK}; every
 * other rule keeps its position in {@link CATEGORY_ORDER}. An unknown rule sorts
 * last defensively (it never occurs for a valid {@link RuleId}).
 */
export function categoryRank(rule: RuleId): number {
  if (rule === 'CURRENTLY_BLOCKED' || rule === 'REPEATEDLY_BLOCKED') return BLOCKED_BAND_RANK;
  const index = CATEGORY_ORDER.indexOf(rule);
  return index === -1 ? CATEGORY_ORDER.length : index;
}

/**
 * The primary category of a (possibly merged) Observation: its highest-ranked
 * rule (R24.14 step 1, "a merged Observation's primary category is its
 * highest-ranked rule"). Ties on rank (CURRENTLY_BLOCKED vs REPEATEDLY_BLOCKED)
 * resolve by {@link CATEGORY_ORDER} position so the chosen category is
 * deterministic.
 */
export function primaryCategory(rules: readonly { id: RuleId }[]): RuleId {
  let best: RuleId | null = null;
  let bestRank = Number.POSITIVE_INFINITY;
  let bestOrder = Number.POSITIVE_INFINITY;
  for (const { id } of rules) {
    const rank = categoryRank(id);
    const order = CATEGORY_ORDER.indexOf(id);
    const orderValue = order === -1 ? CATEGORY_ORDER.length : order;
    // Prefer the lower category rank; break rank ties by the fixed list order
    // so CURRENTLY_BLOCKED beats REPEATEDLY_BLOCKED for the label.
    if (rank < bestRank || (rank === bestRank && orderValue < bestOrder)) {
      best = id;
      bestRank = rank;
      bestOrder = orderValue;
    }
  }
  // An Observation always lists at least one rule; fall back defensively.
  return best ?? 'DATA_QUALITY';
}

// ---------------------------------------------------------------------------
// Normalized excess (R24.14 step 2)
// ---------------------------------------------------------------------------

/**
 * Normalized excess for one Observation (R24.14 step 2):
 *   `threshold.value > 0 ? (measureValue - threshold.value) / threshold.value : primaryValue`.
 *
 * - When the primary rule has a positive Threshold and the Measure value is
 *   known, the excess is the fractional overshoot of the Threshold.
 * - When the rule has no Threshold (`'not_applicable'`) or a non-positive
 *   Threshold value, the excess is the rule's primary Measure value itself
 *   (ongoing incident duration for CURRENTLY_BLOCKED, backward-transition count
 *   for REWORK, earlier-Iteration count for CARRY_OVER, never-started count for
 *   the aggregate rule).
 * - An unknown Measure value contributes `0`, so a known overshoot always sorts
 *   ahead of an unknown one at the same category (the Confidence key then
 *   separates `low`/`unknown` Observations).
 */
export function normalizedExcess(
  measureValue: Tri<number> | null,
  threshold: Threshold | 'not_applicable',
  primaryValue: number,
): number {
  if (threshold !== 'not_applicable' && threshold.value > 0) {
    if (measureValue && measureValue.known) {
      return (measureValue.value - threshold.value) / threshold.value;
    }
    return 0;
  }
  // No positive Threshold: the rule's primary Measure value is the excess.
  return primaryValue;
}

// ---------------------------------------------------------------------------
// Confidence rank (R24.14 step 3)
// ---------------------------------------------------------------------------

/** Confidence order for ranking: `normal` (0) before `low` (1) before `unknown` (2). */
const CONFIDENCE_ORDER: readonly Confidence[] = ['normal', 'low', 'unknown'];

/** Rank of a Confidence for ordering (R24.14 step 3); lower sorts first. */
export function confidenceRank(confidence: Confidence): number {
  const index = CONFIDENCE_ORDER.indexOf(confidence);
  return index === -1 ? CONFIDENCE_ORDER.length : index;
}

// ---------------------------------------------------------------------------
// Code-point string comparison (design: never localeCompare)
// ---------------------------------------------------------------------------

/**
 * Compares two strings by UTF-16 code unit (design: "Comparison by code-point
 * (`a < b`), never `localeCompare`"). Returns a negative, zero or positive
 * number like `Array.prototype.sort`'s comparator. Deterministic across
 * locales, so the ordering is reproducible (R24.16).
 */
export function compareCodePoints(a: string, b: string): number {
  if (a < b) return -1;
  if (a > b) return 1;
  return 0;
}

// ---------------------------------------------------------------------------
// Full comparator and entry point (R24.14)
// ---------------------------------------------------------------------------

/**
 * Compares two Observations by the full ordering key
 * `[categoryRank(primary), -normalizedExcess, confidenceRank, tieBreak]`
 * (R24.14). Each Observation already carries its ranking factors on
 * `ranking` (set by the Observation_Engine), so this is a pure comparison of
 * precomputed values — the ordering never recomputes the excess.
 */
export function compareObservations(a: Observation, b: Observation): number {
  // 1. Primary category rank, ascending.
  const byCategory = categoryRank(a.ranking.primaryCategory) - categoryRank(b.ranking.primaryCategory);
  if (byCategory !== 0) return byCategory;

  // 2. Normalized excess, descending (higher overshoot first).
  const byExcess = b.ranking.normalizedExcess - a.ranking.normalizedExcess;
  if (byExcess !== 0) return byExcess;

  // 3. Confidence, from `normal` to `low` to `unknown`.
  const byConfidence = confidenceRank(a.ranking.confidence) - confidenceRank(b.ranking.confidence);
  if (byConfidence !== 0) return byConfidence;

  // 4. Tie-break key, ascending in code-point order.
  return compareCodePoints(a.ranking.tieBreak, b.ranking.tieBreak);
}

/**
 * Orders a list of Observations by the full R24.14 key, returning a new array
 * and leaving the input untouched. The sort is total and deterministic: every
 * step of the key is a pure comparison of precomputed ranking factors, and the
 * final tie-break (item source ID, or rule ID + Quality_Issue code for
 * aggregate / Iteration / Snapshot Observations) is compared by code point, so
 * permuting the input yields the same order (R24.16, R24.17).
 */
export function orderObservations(observations: readonly Observation[]): Observation[] {
  return [...observations].sort(compareObservations);
}
