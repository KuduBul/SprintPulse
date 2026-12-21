/**
 * Retro point in the configuration (flow-experiment-support R23): validator, defaults,
 * Definition_Hash, Definitions group helpers and the Rovo prompt as-of line. Synthetic data only.
 */
import { describe, expect, it } from 'vitest';
import { teamConfigurationSchema, saveDefinitionsSchema, withDefaults } from '@/lib/validators/diagnostics';
import { canonicalDefinition, definitionHash } from '@/lib/diagnostics/core/definitionHash';
import { DEFINITION_GROUP_OF_KEY } from '@/lib/diagnostics/core/comparison';
import { extractDefinitions, mergeDefinitions } from '@/lib/diagnostics/definitions';
import { buildRovoPrompt } from '@/lib/diagnostics/signals/rovoPrompt';
import type { TeamConfiguration } from '@/lib/diagnostics/core/types';

const legacy = {
  schema: 1,
  scopeId: 'scope-1',
  iterationFieldId: 'field-1',
  blockingFieldId: null,
  statuses: { '1': { name: 'To Do' }, '2': { name: 'Done' } },
  sets: { not_started: ['1'], active: [], testing: [], blocked: [], terminal: ['2'], cancelled: [] },
  stageRanks: { not_started: 0, active: 10, testing: 20, blocked: 10, terminal: 30 },
  backwardOverrides: [],
  timezone: 'Africa/Johannesburg',
  holidays: ['2030-01-01'],
  workingWeekdays: [1, 2, 3, 4, 5],
  thresholds: {},
  blockingMergeToleranceMinutes: 60,
  minSampleSize: 5,
  minCompleteness: 0.9,
  percentileMinSampleSize: 20,
  asOfOffsetMinutes: 0,
  scopeOverloadEnabled: false,
};
const rule = { anchor: 'before_sprint_end', workingDay: 1, time: '11:00' } as const;
const filled = (extra: Record<string, unknown> = {}) =>
  withDefaults(teamConfigurationSchema.parse({ ...legacy, ...extra }));

describe('retroPoint validator', () => {
  const parse = (retroPoint: unknown) => teamConfigurationSchema.safeParse({ ...legacy, retroPoint });
  it('accepts the three example rules', () => {
    for (const r of [
      { anchor: 'before_sprint_end', workingDay: 1, time: '11:00' },
      { anchor: 'before_sprint_end', workingDay: 0, time: '11:30' },
      { anchor: 'after_sprint_end', workingDay: 0, time: '09:15' },
    ]) {
      expect(parse(r).success).toBe(true);
    }
  });
  it('rejects an unknown anchor, out-of-range or fractional days, and malformed times', () => {
    const bad = [
      { ...rule, anchor: 'during_sprint' },
      { ...rule, workingDay: -1 },
      { ...rule, workingDay: 10 },
      { ...rule, workingDay: 1.5 },
      { ...rule, time: '24:00' },
      { ...rule, time: '9:15' },
      { ...rule, time: '11:60' },
      { ...rule, time: '11:00:00' },
      { ...rule, extra: true },
      { anchor: 'before_sprint_end', time: '11:00' },
    ];
    for (const r of bad) expect(parse(r).success, JSON.stringify(r)).toBe(false);
  });
  it('names the failing field', () => {
    const r = parse({ ...rule, workingDay: 12 });
    expect(r.success).toBe(false);
    expect(r.error?.issues[0]?.path).toEqual(['retroPoint', 'workingDay']);
  });
  it('withDefaults does not add a retro point when absent and keeps it when present', () => {
    expect('retroPoint' in filled()).toBe(false);
    expect(filled({ retroPoint: rule }).retroPoint).toEqual(rule);
  });
});

describe('retroPoint in the Definition_Hash', () => {
  it('a configuration without a retro point has no retroPoint key in its canonical definition', () => {
    expect('retroPoint' in canonicalDefinition(filled(), 2)).toBe(false);
  });
  it('hashes of configurations without a retro point are unchanged (pinned value)', () => {
    // Pinned from the engine before retroPoint existed; a change here breaks every stored comparison.
    expect(definitionHash(filled(), 2)).toBe(PINNED_HASH_WITHOUT_RETRO_POINT);
  });
  it('an absent retro point and an undefined one hash the same', () => {
    expect(definitionHash({ ...filled(), retroPoint: undefined } as TeamConfiguration, 2)).toBe(definitionHash(filled(), 2));
  });
  it('configurations differing only in the retro point hash differently', () => {
    const none = definitionHash(filled(), 2);
    const a = definitionHash(filled({ retroPoint: rule }), 2);
    const b = definitionHash(filled({ retroPoint: { ...rule, workingDay: 0 } }), 2);
    const c = definitionHash(filled({ retroPoint: { ...rule, anchor: 'after_sprint_end' } }), 2);
    const d = definitionHash(filled({ retroPoint: { ...rule, time: '11:30' } }), 2);
    expect(new Set([none, a, b, c, d]).size).toBe(5);
    expect(definitionHash(filled({ retroPoint: { ...rule } }), 2)).toBe(a);
  });
  it('labels the retro point as its own configuration group', () => {
    expect(DEFINITION_GROUP_OF_KEY.retroPoint).toBe('Retro point');
  });
});

describe('retroPoint in the Definitions group', () => {
  it('extract, merge and the save schema carry the retro point', () => {
    const config = filled({ retroPoint: rule });
    expect(extractDefinitions(config).retroPoint).toEqual(rule);
    const merged = mergeDefinitions(config, {});
    expect('retroPoint' in merged).toBe(false);
    expect(mergeDefinitions(config, { retroPoint: { ...rule, workingDay: 2 } }).retroPoint).toEqual({ ...rule, workingDay: 2 });
    expect(saveDefinitionsSchema.safeParse({ baseVersion: 1, definitions: { retroPoint: rule } }).success).toBe(true);
    expect(saveDefinitionsSchema.safeParse({ baseVersion: 1, definitions: { retroPoint: { ...rule, time: '99:99' } } }).success).toBe(false);
  });
});

describe('Rovo prompt as-of line', () => {
  const sentence = (asOf: string) => `Use the state of the tickets as at ${asOf} (business time) and ignore later changes.`;
  const VARIANTS = ['mid_sprint', 'retrospective_summary'] as const;
  it('is absent when no as-of is known, in both variants', () => {
    for (const variant of VARIANTS) {
      expect(buildRovoPrompt({ sprintName: 'Sprint A', teamName: 'Team A' }, variant)).not.toContain('Use the state of the tickets');
    }
  });
  it('is added once: inside the scope section (mid-Sprint) and after the opening sentence (summary)', () => {
    const asOf = 'Thu 17 Jan 2030 11:00 (Africa/Johannesburg)';
    for (const variant of VARIANTS) {
      const text = buildRovoPrompt({ sprintName: 'Sprint A', teamName: 'Team A', asOf }, variant);
      expect(text.split(sentence(asOf))).toHaveLength(2);
      const at = text.indexOf(sentence(asOf));
      if (variant === 'mid_sprint') {
        expect(text).toContain(`- ${sentence(asOf)}`);
        expect(at).toBeGreaterThan(text.indexOf('Sources and scope'));
        expect(at).toBeLessThan(text.indexOf('Analysis instructions'));
      } else {
        expect(at).toBeGreaterThan(text.indexOf('for Sprint A.'));
        expect(at).toBeLessThan(text.indexOf('Analyse the sprint data'));
      }
    }
  });
  it('inserts a value with $ characters literally', () => {
    for (const variant of VARIANTS) {
      expect(buildRovoPrompt({ sprintName: 'S', teamName: 'T', asOf: '$& $1' }, variant)).toContain(sentence('$& $1'));
    }
  });
});

const PINNED_HASH_WITHOUT_RETRO_POINT = 'a3192c216b60ca9d52210e53339d1bb30e0c540fb1cf90fddaa6dd106f86bb14';
