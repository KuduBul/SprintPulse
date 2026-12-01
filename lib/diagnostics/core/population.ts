/**
 * Item_Population selection (flow-experiment-support R2) — `core/population.ts`.
 *
 * Decides which Iteration_Members count toward the Measure_Set_Version 2
 * Measures. Type rules and clone exclusion are applied to the members; members
 * outside the population stay in the Evidence_Snapshot and in every Version 1
 * Measure (R2.3), because this function only partitions its input.
 *
 * Rules (R2.2):
 *  - an entry in `excludedItemTypes` excludes a member (case-sensitive exact match);
 *  - when `deliveryItemTypes` is non-empty a member must match one of its entries;
 *  - when `excludeClonedItems` is true, members flagged `isClone` are excluded.
 *
 * Partition (R2.6): every member is in exactly one of `population`,
 * `excludedByType` or `excludedAsClone`. Type is checked first, so a member that
 * fails both rules counts once, as excluded by type.
 *
 * Missing type (R2.4): a member with an empty type name is outside the
 * population when `deliveryItemTypes` is non-empty and is counted in
 * `itemTypeMissing`; the caller reports the `ITEM_TYPE_MISSING` Quality_Issue
 * built by {@link itemTypeMissingIssue}.
 *
 * Purity contract for everything under `lib/diagnostics/core`:
 *   - no clock reads, no randomness;
 *   - no I/O, no framework or connector imports;
 *   - no source-system vocabulary.
 *
 * Example (synthetic data only):
 *   const sel = selectPopulation(items, { deliveryItemTypes: ['Story', 'Bug'] });
 *   sel.population.length + sel.excludedByType + sel.excludedAsClone === items.length;
 */
import { buildQualityIssue } from './qualityState';
import type { QualityIssue, TeamConfiguration, WorkItem } from './types';

/** The Team_Configuration fields population selection reads. */
export type PopulationConfig = Pick<
  TeamConfiguration,
  'deliveryItemTypes' | 'excludedItemTypes' | 'excludeClonedItems'
>;

/** Counts recorded on the Snapshot (`populationInfo`) and shown in the Evidence_View (R2.3, R2.5). */
export interface PopulationInfo {
  /** Item_Population size. */
  size: number;
  excludedByType: number;
  excludedAsClone: number;
  /** Members with no type name that were outside the population because of it (R2.4). */
  itemTypeMissing: number;
}

export interface PopulationSelection extends PopulationInfo {
  /** Selected members, in input order. */
  population: WorkItem[];
}

/** True when a type name is absent: empty or whitespace only. */
function isTypeMissing(type: string): boolean {
  return type.trim().length === 0;
}

/**
 * Splits the Iteration_Members into the Item_Population and the two exclusion
 * counts (R2.2, R2.3, R2.4). Pure and order-preserving.
 */
export function selectPopulation(
  members: readonly WorkItem[],
  config: PopulationConfig,
): PopulationSelection {
  const delivery = config.deliveryItemTypes ?? [];
  const excluded = new Set(config.excludedItemTypes ?? []);
  const allowed = new Set(delivery);
  const restrictToDelivery = delivery.length > 0;

  const population: WorkItem[] = [];
  let excludedByType = 0;
  let excludedAsClone = 0;
  let itemTypeMissing = 0;

  for (const item of members) {
    const missing = isTypeMissing(item.type);
    const typeAllowed =
      !excluded.has(item.type) && (!restrictToDelivery || (!missing && allowed.has(item.type)));
    if (!typeAllowed) {
      excludedByType += 1;
      if (restrictToDelivery && missing) itemTypeMissing += 1;
      continue;
    }
    if (config.excludeClonedItems === true && item.isClone === true) {
      excludedAsClone += 1;
      continue;
    }
    population.push(item);
  }

  return { population, size: population.length, excludedByType, excludedAsClone, itemTypeMissing };
}

/**
 * `ITEM_TYPE_MISSING` (R2.4): some members have no type name and were left out
 * of the Item_Population. `null` when none were. Severity `warning`.
 */
export function itemTypeMissingIssue(count: number, itemsTotal: number): QualityIssue | null {
  if (count <= 0) return null;
  return buildQualityIssue(
    {
      code: 'ITEM_TYPE_MISSING',
      severity: 'warning',
      affectedCapabilities: [],
      affectedMeasures: [],
      affectedItemCount: count,
      remediation:
        'Some Work_Items have no type name, so they are outside the delivery item types and not counted. Check the type of these items in the source or clear the delivery item types.',
    },
    itemsTotal,
  );
}

/** The Item_Population rule in words, for the Evidence_View (R2.5). */
export function describePopulationRule(config: PopulationConfig): string {
  const delivery = config.deliveryItemTypes ?? [];
  const excluded = config.excludedItemTypes ?? [];
  const parts: string[] = [
    delivery.length > 0
      ? `Counts items of type ${delivery.join(', ')}`
      : 'Counts items of every type',
  ];
  if (excluded.length > 0) parts.push(`except type ${excluded.join(', ')}`);
  if (config.excludeClonedItems === true) parts.push('and leaves out cloned items');
  return `${parts.join(' ')}.`;
}
