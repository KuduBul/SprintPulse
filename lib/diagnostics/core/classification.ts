/**
 * Demand classification and mix (flow-experiment-support R9) — `core/classification.ts`.
 *
 * An ordered list of rules assigns each Work_Item a Demand_Class. A rule matches
 * when every non-empty match list contains at least one matching value (exact,
 * case-sensitive). The first matching rule wins; no match, or an empty rule list,
 * gives `UNCLASSIFIED` (R9.1). Classification reads the Work_Item and nothing
 * else, so it is deterministic and independent of the order of Work_Items; only
 * reordering the rules can change which rule wins (R9.6).
 *
 * Raw labels, components and priority are transient inputs: they are read here
 * and never copied into a result, a Measure or a stored row. Only the derived
 * class leaves this module (R9.2, design FX5).
 *
 * When some rule needs labels, components or priority and the job did not
 * retrieve them, the Measures are `unknown('FIELD_NOT_RETRIEVED')` rather than
 * a misleading all-UNCLASSIFIED result (R9.5).
 *
 * Purity contract for everything under `lib/diagnostics/core`:
 *   - no clock reads, no randomness;
 *   - no I/O, no framework or connector imports;
 *   - no source-system vocabulary.
 *
 * Example (synthetic data only):
 *   classifyItem(item, [{ demandClass: 'INCIDENT', match: { labels: ['urgent'] } }]);   // 'INCIDENT'
 */
import {
  type ConfidenceThresholds,
  type MeasureItem,
  MEASURE_IDS_V2,
  buildMeasure,
  unknownMeasure,
} from './measures';
import { buildQualityIssue } from './qualityState';
import type {
  DemandClass,
  DemandClassificationRule,
  Measure,
  QualityIssue,
  QualityState,
  Tri,
  WorkItem,
} from './types';
import { known, unknown } from './types';

/** The class of a Work_Item no rule matches. */
export const UNCLASSIFIED = 'UNCLASSIFIED' as const;
export type DemandClassOrUnclassified = DemandClass | typeof UNCLASSIFIED;

type ClassifiableItem = Pick<WorkItem, 'type' | 'classificationInputs'>;

const intersects = (list: readonly string[], values: readonly string[]): boolean =>
  list.some((entry) => values.includes(entry));

/** True when the rule has at least one non-empty list and each non-empty list matches. */
function ruleMatches(rule: DemandClassificationRule, item: ClassifiableItem): boolean {
  const { types = [], labels = [], components = [], priorities = [] } = rule.match;
  if (types.length + labels.length + components.length + priorities.length === 0) return false;
  const inputs = item.classificationInputs;
  if (types.length > 0 && !types.includes(item.type)) return false;
  if (labels.length > 0 && !(inputs && intersects(labels, inputs.labels))) return false;
  if (components.length > 0 && !(inputs && intersects(components, inputs.components))) return false;
  if (priorities.length > 0 && !(inputs?.priority != null && priorities.includes(inputs.priority))) {
    return false;
  }
  return true;
}

/** Assigns the Demand_Class of the first matching rule, else `UNCLASSIFIED` (R9.1). */
export function classifyItem(
  item: ClassifiableItem,
  rules: readonly DemandClassificationRule[] | undefined,
): DemandClassOrUnclassified {
  for (const rule of rules ?? []) {
    if (ruleMatches(rule, item)) return rule.demandClass;
  }
  return UNCLASSIFIED;
}

/** True when any rule reads labels, components or priority (R9.2, R9.5). */
export function rulesNeedClassificationFields(
  rules: readonly DemandClassificationRule[] | undefined,
): boolean {
  return (rules ?? []).some(
    (r) =>
      (r.match.labels?.length ?? 0) > 0 ||
      (r.match.components?.length ?? 0) > 0 ||
      (r.match.priorities?.length ?? 0) > 0,
  );
}

/** One Item_Population member for the classification Measures. */
export interface ClassificationMeasureItem {
  item: ClassifiableItem;
  /** Done_Item flag for `demand_mix_done`. */
  done: Tri<boolean>;
  qualityState?: QualityState;
}

export interface ClassificationResult {
  measures: Measure[];
  issues: QualityIssue[];
  /** Derived class per source ID; never the raw inputs. */
  classOf: Map<string, DemandClassOrUnclassified>;
}

/**
 * Computes `demand_mix_items`, `demand_mix_done` and `classification_coverage`
 * over the Item_Population (R9.3, R9.4). Breakdown keys are Demand_Class codes
 * and each breakdown sums to its value.
 */
export function computeClassificationMeasures(
  members: readonly (ClassificationMeasureItem & { sourceId: string })[],
  rules: readonly DemandClassificationRule[] | undefined,
  thresholds: ConfidenceThresholds,
  itemsTotal: number,
): ClassificationResult {
  const classOf = new Map<string, DemandClassOrUnclassified>();
  const ids = [
    MEASURE_IDS_V2.demandMixItems,
    MEASURE_IDS_V2.demandMixDone,
    MEASURE_IDS_V2.classificationCoverage,
  ] as const;

  // R9.5: the fields the rules need were not retrieved for any member.
  const needsFields = rulesNeedClassificationFields(rules);
  if (needsFields && members.length > 0 && members.every((m) => m.item.classificationInputs === undefined)) {
    const unknownFor = (id: string, kind: Measure['kind'], unit: string): Measure =>
      unknownMeasure({ id, kind, unit, reason: 'FIELD_NOT_RETRIEVED', samplePopulationSize: members.length });
    return {
      measures: [
        unknownFor(ids[0], 'count', 'Work_Items'),
        unknownFor(ids[1], 'count', 'Work_Items'),
        unknownFor(ids[2], 'proportion', 'ratio (0 to 1)'),
      ],
      issues: [
        buildQualityIssue(
          {
            code: 'FIELD_NOT_RETRIEVED',
            severity: 'warning',
            affectedCapabilities: ['ITEM_CLASSIFICATION'],
            affectedMeasures: [...ids],
            affectedItemCount: members.length,
            remediation:
              'Labels, components or priority were not retrieved for this Snapshot, so demand classes cannot be assigned. Re-pull the Iteration to retrieve them.',
          },
          itemsTotal,
        ),
      ],
      classOf,
    };
  }

  const rows = members.map((m) => {
    // A member without the fields stays unknown rather than UNCLASSIFIED (R9.5).
    const missing = needsFields && m.item.classificationInputs === undefined;
    const demandClass = classifyItem(m.item, rules);
    if (!missing) classOf.set(m.sourceId, demandClass);
    return { m, missing, demandClass };
  });

  const asNumber = (flag: boolean): Tri<number> => known(flag ? 1 : 0);
  const quality = (m: ClassificationMeasureItem): QualityState => m.qualityState ?? 'complete';

  const mixItems: MeasureItem[] = rows.map(({ m, missing, demandClass }) => ({
    value: missing ? unknown<number>('FIELD_NOT_RETRIEVED') : known(1),
    qualityState: quality(m),
    key: demandClass,
  }));
  const mixDone: MeasureItem[] = rows.map(({ m, missing, demandClass }) => ({
    value: missing
      ? unknown<number>('FIELD_NOT_RETRIEVED')
      : m.done.known
        ? asNumber(m.done.value)
        : unknown<number>(m.done.reason),
    qualityState: quality(m),
    key: demandClass,
  }));
  const coverage: MeasureItem[] = rows.map(({ m, missing, demandClass }) => ({
    value: missing ? unknown<number>('FIELD_NOT_RETRIEVED') : asNumber(demandClass !== UNCLASSIFIED),
    qualityState: quality(m),
  }));

  return {
    measures: [
      buildMeasure({
        id: ids[0],
        kind: 'count',
        unit: 'Work_Items',
        population: mixItems,
        thresholds,
        breakdown: true,
      }),
      buildMeasure({
        id: ids[1],
        kind: 'count',
        unit: 'Work_Items',
        population: mixDone,
        thresholds,
        breakdown: true,
      }),
      buildMeasure({
        id: ids[2],
        kind: 'proportion',
        unit: 'ratio (0 to 1)',
        population: coverage,
        thresholds,
        isNumerator: (v) => v === 1,
      }),
    ],
    issues: [],
    classOf,
  };
}
