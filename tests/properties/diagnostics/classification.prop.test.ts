/**
 * Demand classification property test for `core/classification.ts`.
 *
 *  - Property FX-P9: determinism and first-match precedence
 *    (flow-experiment-support R9.6)
 *
 * Statement: classification depends only on the Work_Item and the ordered rule
 * list. The class is the class of the first rule whose non-empty match lists each
 * contain a matching value, so permuting the Work_Items never changes any item's
 * class, and a rule that comes later never overrides an earlier match. The
 * reference verdict below is written independently of the implementation.
 */
import { describe, expect, it } from 'vitest';
import fc from 'fast-check';
import { UNCLASSIFIED, classifyItem } from '@/lib/diagnostics/core/classification';
import type { DemandClass, DemandClassificationRule, WorkItem } from '@/lib/diagnostics/core/types';

type Item = Pick<WorkItem, 'type' | 'classificationInputs'>;

const TYPES = ['Story', 'Bug', 'Task', ''];
const LABELS = ['alpha', 'beta', 'gamma'];
const COMPONENTS = ['web', 'api'];
const PRIORITIES = ['High', 'Low'];
const CLASSES: DemandClass[] = ['PLANNED', 'BAU', 'INCIDENT', 'EXPEDITE'];

const itemArb: fc.Arbitrary<Item> = fc.record({
  type: fc.constantFrom(...TYPES),
  classificationInputs: fc.record({
    labels: fc.subarray(LABELS),
    components: fc.subarray(COMPONENTS),
    priority: fc.constantFrom<string | null>(...PRIORITIES, null),
  }),
});

const ruleArb: fc.Arbitrary<DemandClassificationRule> = fc.record({
  demandClass: fc.constantFrom(...CLASSES),
  match: fc.record(
    {
      types: fc.subarray(TYPES.filter((t) => t !== '')),
      labels: fc.subarray(LABELS),
      components: fc.subarray(COMPONENTS),
      priorities: fc.subarray(PRIORITIES),
    },
    { requiredKeys: [] },
  ),
});

/** Independent reference: R9.1 read literally. */
function reference(item: Item, rules: readonly DemandClassificationRule[]): string {
  for (const rule of rules) {
    const lists: [readonly string[] | undefined, (v: string) => boolean][] = [
      [rule.match.types, (v) => item.type === v],
      [rule.match.labels, (v) => item.classificationInputs?.labels.includes(v) === true],
      [rule.match.components, (v) => item.classificationInputs?.components.includes(v) === true],
      [rule.match.priorities, (v) => item.classificationInputs?.priority === v],
    ];
    const nonEmpty = lists.filter(([list]) => (list?.length ?? 0) > 0);
    if (nonEmpty.length === 0) continue;
    if (nonEmpty.every(([list, has]) => (list ?? []).some(has))) return rule.demandClass;
  }
  return UNCLASSIFIED;
}

describe('Property FX-P9: classification determinism and first-match precedence', () => {
  it('equals the first matching rule and ignores Work_Item order', () => {
    fc.assert(
      fc.property(
        fc.array(itemArb, { maxLength: 12 }),
        fc.array(ruleArb, { maxLength: 8 }),
        fc.nat(),
        (items, rules, rotation) => {
          const forward = items.map((i) => classifyItem(i, rules));
          expect(forward).toEqual(items.map((i) => reference(i, rules)));

          // Permuting the items (a rotation and a reversal) never changes an item's class.
          const shift = items.length === 0 ? 0 : rotation % items.length;
          const permuted = [...items.slice(shift), ...items.slice(0, shift)].reverse();
          const byIndex = permuted.map((i) => classifyItem(i, rules));
          const expected = [...forward.slice(shift), ...forward.slice(0, shift)].reverse();
          expect(byIndex).toEqual(expected);
        },
      ),
      { numRuns: 200 },
    );
  });

  it('does not let a later rule override an earlier match', () => {
    fc.assert(
      fc.property(itemArb, fc.array(ruleArb, { minLength: 1, maxLength: 6 }), ruleArb, (item, rules, extra) => {
        const before = classifyItem(item, rules);
        if (before === UNCLASSIFIED) return;
        expect(classifyItem(item, [...rules, extra])).toBe(before);
      }),
      { numRuns: 200 },
    );
  });

  it('gives UNCLASSIFIED for an empty or missing rule list', () => {
    fc.assert(
      fc.property(itemArb, (item) => {
        expect(classifyItem(item, [])).toBe(UNCLASSIFIED);
        expect(classifyItem(item, undefined)).toBe(UNCLASSIFIED);
      }),
    );
  });
});
