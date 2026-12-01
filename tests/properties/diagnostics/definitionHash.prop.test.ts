/**
 * Property FX-P10: definition hash stability.
 *
 * Equal for any reordering of unordered lists; different for any change to a
 * definition-sensitive field; equal for a legacy configuration and one that
 * spells out the defaults (after `withDefaults`). Validates: Requirements 14.1, 14.5.
 */
import { describe, expect, it } from 'vitest';
import fc from 'fast-check';
import { definitionHash, type DefinitionConfig } from '@/lib/diagnostics/core/definitionHash';
import { withDefaults } from '@/lib/validators/diagnostics';

const ids = fc.uniqueArray(fc.constantFrom('1', '2', '3', '4', '5', '6', '7', '8'), { minLength: 0, maxLength: 5 });
const names = fc.uniqueArray(fc.constantFrom('Story', 'Bug', 'Task', 'Epic', 'Spike'), { maxLength: 4 });

const configArb: fc.Arbitrary<DefinitionConfig> = fc
  .record({
    not_started: ids,
    active: ids,
    testing: ids,
    blocked: ids,
    terminal: ids,
    cancelled: ids,
    delivery: names,
    excluded: names,
    backlog: ids,
    holidays: fc.uniqueArray(fc.constantFrom('2025-01-01', '2025-03-21', '2025-04-18'), { maxLength: 3 }),
    weekdays: fc.uniqueArray(fc.constantFrom(1, 2, 3, 4, 5, 6, 7) as fc.Arbitrary<1 | 2 | 3 | 4 | 5 | 6 | 7>, { minLength: 1, maxLength: 7 }),
    matchTypes: names,
  })
  .map((r) => ({
    sets: {
      not_started: r.not_started,
      active: r.active,
      testing: r.testing,
      blocked: r.blocked,
      terminal: r.terminal,
      cancelled: r.cancelled,
    },
    stageRanks: { not_started: 0, active: 1, testing: 2, terminal: 3 } as unknown as DefinitionConfig['stageRanks'],
    timezone: 'UTC',
    holidays: r.holidays,
    workingWeekdays: r.weekdays,
    deliveryItemTypes: r.delivery,
    excludedItemTypes: r.excluded,
    backlogStatusIds: r.backlog,
    demandClassification: [
      { demandClass: 'planned', match: { types: r.matchTypes } },
      { demandClass: 'unplanned', match: { labels: ['a', 'b'] } },
    ] as unknown as DefinitionConfig['demandClassification'],
  }));

const shuffled = <T,>(values: readonly T[], seed: number): T[] =>
  values
    .map((v, i) => ({ v, k: Math.sin(seed + i * 7.31) }))
    .sort((a, b) => a.k - b.k)
    .map((x) => x.v);

describe('FX-P10 definition hash', () => {
  it('ignores the order of unordered lists', () => {
    fc.assert(
      fc.property(configArb, fc.integer({ min: 1, max: 1000 }), (config, seed) => {
        const reordered: DefinitionConfig = {
          ...config,
          sets: {
            not_started: shuffled(config.sets.not_started, seed),
            active: shuffled(config.sets.active, seed + 1),
            testing: shuffled(config.sets.testing, seed + 2),
            blocked: shuffled(config.sets.blocked, seed + 3),
            terminal: shuffled(config.sets.terminal, seed + 4),
            cancelled: shuffled(config.sets.cancelled, seed + 5),
          },
          holidays: shuffled(config.holidays, seed),
          workingWeekdays: shuffled(config.workingWeekdays, seed),
          deliveryItemTypes: shuffled(config.deliveryItemTypes ?? [], seed),
          excludedItemTypes: shuffled(config.excludedItemTypes ?? [], seed),
          backlogStatusIds: shuffled(config.backlogStatusIds ?? [], seed),
        };
        expect(definitionHash(reordered, 2)).toBe(definitionHash(config, 2));
      }),
    );
  });

  it('keeps the order of demandClassification, because the first match wins', () => {
    fc.assert(
      fc.property(configArb, (config) => {
        const rules = config.demandClassification ?? [];
        const swapped = { ...config, demandClassification: [...rules].reverse() };
        expect(definitionHash(swapped, 2)).not.toBe(definitionHash(config, 2));
      }),
    );
  });

  it('changes with every definition-sensitive field and the version', () => {
    fc.assert(
      fc.property(configArb, (config) => {
        const base = definitionHash(config, 2);
        const variants: DefinitionConfig[] = [
          { ...config, excludeClonedItems: !(config.excludeClonedItems ?? false) },
          { ...config, timezone: 'Africa/Johannesburg' },
          { ...config, holidays: [...config.holidays, '2099-12-25'] },
          { ...config, backlogStatusIds: [...(config.backlogStatusIds ?? []), 'new-status'] },
          { ...config, deliveryItemTypes: [...(config.deliveryItemTypes ?? []), 'Unlisted'] },
          { ...config, qaRunway: { lateWindowHours: 1 } },
          { ...config, readiness: { readyStatusIds: ['r'], notReadyStatusIds: [] } },
        ];
        for (const variant of variants) expect(definitionHash(variant, 2)).not.toBe(base);
        expect(definitionHash(config, 1)).not.toBe(base);
      }),
    );
  });

  it('hashes a legacy configuration and one spelling out the defaults equal', () => {
    const legacy = {
      schema: 1 as const,
      scopeId: 'scope-1',
      statuses: { '1': { name: 'To Do' }, '2': { name: 'Done' } },
      sets: { not_started: ['1'], terminal: ['2'] },
    };
    const spelled = {
      ...legacy,
      deliveryItemTypes: [],
      excludedItemTypes: [],
      excludeClonedItems: false,
      backlogStatusIds: [],
      demandClassification: [],
      qaRunway: { lateWindowHours: 72 },
      cloneWarning: { minItems: 10, minShare: 0.2 },
      coverageTargets: { blockerCategory: 0.95, classification: 0.95 },
    };
    expect(definitionHash(withDefaults(legacy), 2)).toBe(definitionHash(withDefaults(spelled), 2));
    // Also equal without withDefaults: the hash normalises absent fields itself.
    const raw = withDefaults(legacy);
    const { qaRunway: _q, excludeClonedItems: _e, ...stripped } = raw;
    expect(definitionHash(stripped, 2)).toBe(definitionHash(raw, 2));
  });
});
