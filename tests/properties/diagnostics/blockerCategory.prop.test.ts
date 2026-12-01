/**
 * Blocker category replay property test for `core/calculator/blockerCategory.ts`.
 *
 *  - Property FX-P8: category equals the last value at or before the incident start
 *    (flow-experiment-support R8.3)
 *
 * Statement: the category of an incident is the configured category matching the
 * value of the latest category change at or before the incident start. Changes
 * after the start never alter it. The reference sorts the changes by instant and
 * takes the last one at or before the start.
 */
import { describe, expect, it } from 'vitest';
import fc from 'fast-check';
import { UNCATEGORISED, categoryAt } from '@/lib/diagnostics/core/calculator/blockerCategory';
import type { BlockerCategoryConfig, FlowEvent } from '@/lib/diagnostics/core/types';

const CONFIG: BlockerCategoryConfig = {
  source: { kind: 'field', fieldName: 'Synthetic blocker category' },
  categories: [
    { code: 'DEPENDENCY', label: 'Dependency', match: ['Waiting on another team', 'Dependency'] },
    { code: 'ENVIRONMENT', label: 'Environment', match: ['Environment'] },
    { code: 'DECISION', label: 'Decision', match: ['Awaiting decision'] },
  ],
};
const VALUES = ['Waiting on another team', 'Dependency', 'Environment', 'Awaiting decision', 'Something else', null];

function categoryEvent(index: number, at: number, to: string | null): FlowEvent {
  return {
    id: `ev-${index}`,
    workItemId: 'W-1',
    type: 'field_update',
    at: { utcMs: at, sourceOffset: '+00:00' },
    entryId: `${900 + index}`,
    position: 0,
    from: null,
    to,
    fieldKey: 'blocker_category',
    actor: null,
  };
}

/** Independent reference with distinct instants, so ordering is unambiguous. */
function reference(changes: readonly { at: number; to: string | null }[], start: number): string {
  const earlier = [...changes].filter((c) => c.at <= start).sort((a, b) => a.at - b.at);
  const last = earlier[earlier.length - 1];
  if (!last || last.to === null) return UNCATEGORISED;
  return CONFIG.categories.find((c) => c.match.includes(last.to as string))?.code ?? UNCATEGORISED;
}

const changesArb = fc
  .uniqueArray(fc.integer({ min: 0, max: 1_000 }), { maxLength: 10 })
  .chain((instants) =>
    fc.tuple(...instants.map((at) => fc.constantFrom(...VALUES).map((to) => ({ at, to })))).map((c) => c),
  );

describe('Property FX-P8: blocker category replay', () => {
  it('equals the last value at or before the incident start', () => {
    fc.assert(
      fc.property(changesArb, fc.integer({ min: -10, max: 1_010 }), (changes, start) => {
        const events = changes.map((c, i) => categoryEvent(i, c.at, c.to));
        // Input order does not matter for distinct instants once events are time ordered.
        const ordered = [...events].sort((a, b) => a.at.utcMs - b.at.utcMs);
        expect(categoryAt(ordered, start, CONFIG)).toBe(reference(changes, start));
      }),
      { numRuns: 300 },
    );
  });

  it('ignores any change after the incident start', () => {
    fc.assert(
      fc.property(
        changesArb,
        fc.integer({ min: 0, max: 1_000 }),
        fc.constantFrom(...VALUES),
        (changes, start, laterValue) => {
          const base = changes.map((c, i) => categoryEvent(i, c.at, c.to));
          const later = categoryEvent(99, 2_000, laterValue);
          const sort = (xs: FlowEvent[]) => [...xs].sort((a, b) => a.at.utcMs - b.at.utcMs);
          expect(categoryAt(sort([...base, later]), start, CONFIG)).toBe(categoryAt(sort(base), start, CONFIG));
        },
      ),
      { numRuns: 200 },
    );
  });

  it('ignores events of other fields', () => {
    const other: FlowEvent = { ...categoryEvent(1, 5, 'Environment'), fieldKey: undefined };
    expect(categoryAt([other], 10, CONFIG)).toBe(UNCATEGORISED);
  });
});
