/**
 * Blocker category and blocked time by category
 * (flow-experiment-support R8) — `core/calculator/blockerCategory.ts`.
 *
 * Each merged blocking incident gets the Blocker_Category that was in effect at
 * its start instant. For a `field` source the category is replayed from the
 * `blocker_category` `field_update` Flow_Events: the latest event at or before the
 * incident start wins, so a later change never rewrites an earlier incident
 * (R8.3, FX6). The event value is matched against the configured `match` lists
 * (exact, case-sensitive; first category in configuration order wins). No event,
 * or no matching value, gives `UNCATEGORISED`.
 *
 * For a `label_prefix` source the category comes from the Work_Item's labels as
 * retrieved (a label `<prefix><value>` with `<value>` in a `match` list). Labels
 * have no retrieved history, so the retrieved labels are applied to every
 * incident of the item; this is stated in the Measure description, not hidden.
 *
 * Measures:
 *  - `blocked_time_by_category` (`count`, "Working_Days"): the sum of each
 *    incident's Working_Days, with a breakdown by category code plus
 *    `UNCATEGORISED`; the breakdown sums to the value;
 *  - `blocker_category_coverage` (`proportion`): sample population the merged
 *    incidents, numerator those with a known category.
 *
 * Only the category code leaves this module. The source field's free text is
 * never copied into a Measure, Observation or label (R8.6).
 *
 * Purity contract for everything under `lib/diagnostics/core`:
 *   - no clock reads, no randomness;
 *   - no I/O, no framework or connector imports;
 *   - no source-system vocabulary.
 *
 * Example (synthetic data only):
 *   categoryAt(events, incidentStart, config.blockerCategory);   // 'DEPENDENCY' | 'UNCATEGORISED'
 */
import {
  type ConfidenceThresholds,
  type MeasureItem,
  MEASURE_IDS_V2,
  buildMeasure,
} from '../measures';
import type { BlockingIncident } from '../intervalMerge';
import type {
  BlockerCategoryConfig,
  FlowEvent,
  Measure,
  QualityState,
  Tri,
  WorkItem,
} from '../types';
import { known, unknown } from '../types';
import { type WorkingCalendar, workingDays } from '../workingDays';

/** Breakdown code for an incident with no known category. */
export const UNCATEGORISED = 'UNCATEGORISED' as const;

/** Neutral field key the adapter gives category changes. */
export const BLOCKER_CATEGORY_FIELD_KEY = 'blocker_category';

/** Maps a source value to a configured category code, or `null` (first match wins). */
function matchCategory(value: string | null, config: BlockerCategoryConfig): string | null {
  if (value === null) return null;
  for (const category of config.categories) {
    if (category.match.includes(value)) return category.code;
  }
  return null;
}

/**
 * Category in effect at `incidentStart`, replayed from the item's category
 * `field_update` events: the last event at or before the instant (ties keep
 * input order). `UNCATEGORISED` when none or when the value matches nothing.
 */
export function categoryAt(
  events: readonly FlowEvent[],
  incidentStart: number,
  config: BlockerCategoryConfig | undefined,
): string {
  if (!config || config.source.kind !== 'field') return UNCATEGORISED;
  let latest: FlowEvent | null = null;
  for (const e of events) {
    if (e.type !== 'field_update' || e.fieldKey !== BLOCKER_CATEGORY_FIELD_KEY) continue;
    if (e.at.utcMs > incidentStart) continue;
    if (latest === null || e.at.utcMs >= latest.at.utcMs) latest = e;
  }
  return latest === null ? UNCATEGORISED : (matchCategory(latest.to, config) ?? UNCATEGORISED);
}

/** Category from retrieved labels for a `label_prefix` source. */
export function categoryFromLabels(
  labels: readonly string[] | undefined,
  config: BlockerCategoryConfig | undefined,
): string {
  if (!config || config.source.kind !== 'label_prefix' || !labels) return UNCATEGORISED;
  const { prefix } = config.source;
  for (const label of labels) {
    if (!label.startsWith(prefix)) continue;
    const code = matchCategory(label.slice(prefix.length), config);
    if (code !== null) return code;
  }
  return UNCATEGORISED;
}

/** One Item_Population member's inputs. */
export interface BlockerCategoryMember {
  events: readonly FlowEvent[];
  item: Pick<WorkItem, 'classificationInputs'>;
  /** The member's merged blocking incidents, or `unknown` (history, signal). */
  incidents: Tri<readonly BlockingIncident[]>;
  qualityState?: QualityState;
}

/** Category of one incident for a member. */
export function incidentCategory(
  member: Pick<BlockerCategoryMember, 'events' | 'item'>,
  incident: Pick<BlockingIncident, 'unclippedStart'>,
  config: BlockerCategoryConfig,
): string {
  return config.source.kind === 'field'
    ? categoryAt(member.events, incident.unclippedStart, config)
    : categoryFromLabels(member.item.classificationInputs?.labels, config);
}

/**
 * Computes `blocked_time_by_category` and `blocker_category_coverage` (R8.4,
 * R8.5). A member with no usable blocking history is one unknown entry in both
 * Measures. A member with no incident contributes a known zero to the time
 * Measure (a real zero when blocking is recorded) and nothing to the coverage
 * population, which is the incidents.
 */
export function computeBlockerCategoryMeasures(
  members: readonly BlockerCategoryMember[],
  config: BlockerCategoryConfig,
  calendar: WorkingCalendar,
  thresholds: ConfidenceThresholds,
): Measure[] {
  const time: MeasureItem[] = [];
  const coverage: MeasureItem[] = [];
  for (const member of members) {
    const quality = member.qualityState ?? 'complete';
    if (!member.incidents.known) {
      const reason = unknown<number>(member.incidents.reason);
      time.push({ value: reason, qualityState: quality });
      coverage.push({ value: reason, qualityState: quality });
      continue;
    }
    if (member.incidents.value.length === 0) {
      time.push({ value: known(0), qualityState: quality, key: UNCATEGORISED });
      continue;
    }
    for (const incident of member.incidents.value) {
      const code = incidentCategory(member, incident, config);
      const days = workingDays(incident.start, incident.end, calendar);
      time.push({ value: days, qualityState: quality, key: code });
      coverage.push({ value: known(code === UNCATEGORISED ? 0 : 1), qualityState: quality });
    }
  }
  return [
    buildMeasure({
      id: MEASURE_IDS_V2.blockedTimeByCategory,
      kind: 'count',
      unit: 'Working_Days',
      population: time,
      thresholds,
      breakdown: true,
    }),
    buildMeasure({
      id: MEASURE_IDS_V2.blockerCategoryCoverage,
      kind: 'proportion',
      unit: 'ratio (0 to 1)',
      population: coverage,
      thresholds,
      isNumerator: (v) => v === 1,
    }),
  ];
}
