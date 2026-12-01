/**
 * Item_Population property test for `core/population.ts`.
 *
 *  - Property FX-P1: population partition (flow-experiment-support R2.6)
 *
 * Statement: the Item_Population is a subset of the Iteration_Members, and its
 * size plus the number excluded by type plus the number excluded as clones equals
 * the number of Iteration_Members. Each member is checked against an independent
 * per-item reference verdict.
 */
import { describe, expect, it } from 'vitest';
import fc from 'fast-check';
import { selectPopulation, type PopulationConfig } from '@/lib/diagnostics/core/population';
import type { WorkItem } from '@/lib/diagnostics/core/types';

const TYPES = ['Story', 'Bug', 'Task', 'Epic', 'Sub-task', '', '  '];

const memberArb = (index: number): fc.Arbitrary<WorkItem> =>
  fc
    .record({
      type: fc.constantFrom(...TYPES),
      isClone: fc.constantFrom<boolean | undefined>(true, false, undefined),
    })
    .map(({ type, isClone }) => ({
      sourceId: `W-${index}`,
      key: `TST-${index}`,
      type,
      title: 'Synthetic item',
      currentStatusId: 'ip',
      currentStage: 'active',
      createdAt: { utcMs: 0, sourceOffset: '+00:00' },
      updatedAt: null,
      resolvedAt: null,
      currentIterationIds: [],
      currentBlocked: false,
      projectId: 'P1',
      sourceLink: null,
      assignee: null,
      ...(isClone === undefined ? {} : { isClone }),
    }));

const membersArb = fc
  .integer({ min: 0, max: 25 })
  .chain((n) => fc.tuple(...Array.from({ length: n }, (_, i) => memberArb(i))));

const configArb: fc.Arbitrary<PopulationConfig> = fc.record(
  {
    deliveryItemTypes: fc.subarray(['Story', 'Bug', 'Task', 'Epic']),
    excludedItemTypes: fc.subarray(['Epic', 'Sub-task', 'Bug']),
    excludeClonedItems: fc.boolean(),
  },
  { requiredKeys: [] },
);

type Verdict = 'in' | 'type' | 'clone';

/** Independent per-item verdict following R2.2 literally. */
function verdict(item: WorkItem, config: PopulationConfig): Verdict {
  const delivery = config.deliveryItemTypes ?? [];
  const excluded = config.excludedItemTypes ?? [];
  const inExcluded = excluded.some((t) => t === item.type);
  const inDelivery = delivery.length === 0 || delivery.some((t) => t === item.type);
  if (inExcluded || !inDelivery) return 'type';
  if (config.excludeClonedItems === true && item.isClone === true) return 'clone';
  return 'in';
}

describe('Property FX-P1: population partition', () => {
  it('size + excluded by type + excluded as clone equals the member count, and the population is a subset', () => {
    fc.assert(
      fc.property(membersArb, configArb, (members, config) => {
        const res = selectPopulation(members, config);
        expect(res.size + res.excludedByType + res.excludedAsClone).toBe(members.length);
        expect(res.size).toBe(res.population.length);
        for (const p of res.population) expect(members).toContain(p);
        const verdicts = members.map((m) => verdict(m, config));
        expect(res.population).toEqual(members.filter((_, i) => verdicts[i] === 'in'));
        expect(res.excludedByType).toBe(verdicts.filter((v) => v === 'type').length);
        expect(res.excludedAsClone).toBe(verdicts.filter((v) => v === 'clone').length);
      }),
      { numRuns: 200 },
    );
  });

  it('counts a missing type only when delivery types restrict the population', () => {
    fc.assert(
      fc.property(membersArb, configArb, (members, config) => {
        const res = selectPopulation(members, config);
        const restricted = (config.deliveryItemTypes ?? []).length > 0;
        const missing = members.filter((m) => m.type.trim().length === 0).length;
        if (!restricted) expect(res.itemTypeMissing).toBe(0);
        else expect(res.itemTypeMissing).toBe(missing);
        expect(res.itemTypeMissing).toBeLessThanOrEqual(res.excludedByType);
      }),
      { numRuns: 100 },
    );
  });
});
