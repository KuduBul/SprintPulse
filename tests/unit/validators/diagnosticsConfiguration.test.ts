import { describe, expect, it } from 'vitest';
import { teamConfigurationSchema, withDefaults } from '@/lib/validators/diagnostics';

const base = { scopeId: 'scope-1' };

function parse(extra: Record<string, unknown>) {
  return teamConfigurationSchema.safeParse({ ...base, ...extra });
}
function messages(extra: Record<string, unknown>): string[] {
  const r = parse(extra);
  return r.success ? [] : r.error.issues.map((i) => i.message);
}
const strings = (n: number, len = 5) => Array.from({ length: n }, (_, i) => `${'v'.repeat(len - 1)}${i}`.slice(0, 100));

describe('legacy configuration', () => {
  const legacy = {
    schema: 1,
    scopeId: 'scope-1',
    iterationFieldId: 'field-1',
    blockingFieldId: null,
    statuses: { '1': { name: 'To Do' }, '2': { name: 'Done' } },
    sets: { not_started: ['1'], active: [], testing: [], blocked: [], terminal: ['2'], cancelled: [] },
    stageRanks: { not_started: 0, active: 10, testing: 20, blocked: 10, terminal: 30 },
    backwardOverrides: [],
    timezone: 'UTC',
    holidays: ['2025-01-01'],
    workingWeekdays: [1, 2, 3, 4, 5],
    thresholds: { AGEING_WIP: { source: 'fixed', fixed: 5, unit: 'working_days' } },
    blockingMergeToleranceMinutes: 60,
    minSampleSize: 5,
    minCompleteness: 0.9,
    percentileMinSampleSize: 20,
    asOfOffsetMinutes: 0,
    scopeOverloadEnabled: false,
  };

  it('parses unchanged, with no new field added by parsing', () => {
    const r = teamConfigurationSchema.safeParse(legacy);
    expect(r.success).toBe(true);
    expect(r.data).toEqual(legacy);
  });

  it('the minimal body still parses', () => {
    expect(parse({}).success).toBe(true);
  });
});

describe('defaults', () => {
  it('fills the four defaulted fields and omits the rest', () => {
    const cfg = withDefaults(parse({}).data!);
    expect(cfg.excludeClonedItems).toBe(false);
    expect(cfg.cloneWarning).toEqual({ minItems: 10, minShare: 0.2 });
    expect(cfg.qaRunway).toEqual({ lateWindowHours: 72 });
    expect(cfg.coverageTargets).toEqual({ blockerCategory: 0.95, classification: 0.95 });
    for (const k of ['deliveryItemTypes', 'excludedItemTypes', 'backlogStatusIds', 'blockingRecordedSince',
      'blockerCategory', 'demandClassification', 'readiness'] as const) {
      expect(k in cfg).toBe(false);
    }
  });

  it('keeps supplied values and defaults partial objects', () => {
    const cfg = withDefaults(
      parse({ cloneWarning: { minItems: 3 }, qaRunway: {}, coverageTargets: { classification: 0.5 }, excludeClonedItems: true }).data!,
    );
    expect(cfg.cloneWarning).toEqual({ minItems: 3, minShare: 0.2 });
    expect(cfg.qaRunway?.lateWindowHours).toBe(72);
    expect(cfg.coverageTargets).toEqual({ blockerCategory: 0.95, classification: 0.5 });
    expect(cfg.excludeClonedItems).toBe(true);
  });

  it('passes supplied optional fields through', () => {
    const cfg = withDefaults(
      parse({ backlogStatusIds: ['1'], blockingRecordedSince: '2025-03-01', deliveryItemTypes: ['Story'] }).data!,
    );
    expect(cfg.backlogStatusIds).toEqual(['1']);
    expect(cfg.blockingRecordedSince).toBe('2025-03-01');
    expect(cfg.deliveryItemTypes).toEqual(['Story']);
  });
});

describe('item type lists', () => {
  it.each(['deliveryItemTypes', 'excludedItemTypes'])('%s: 20 entries ok, 21 rejected', (key) => {
    expect(parse({ [key]: strings(20) }).success).toBe(true);
    expect(parse({ [key]: strings(21) }).success).toBe(false);
  });
  it.each(['deliveryItemTypes', 'excludedItemTypes'])('%s: 100 chars ok, 101 rejected, empty rejected', (key) => {
    expect(parse({ [key]: ['x'.repeat(100)] }).success).toBe(true);
    expect(parse({ [key]: ['x'.repeat(101)] }).success).toBe(false);
    expect(parse({ [key]: [''] }).success).toBe(false);
  });
});

describe('cloneWarning and coverageTargets ratios', () => {
  it('minShare and targets accept 0 and 1 only within range', () => {
    expect(parse({ cloneWarning: { minShare: 0 } }).success).toBe(true);
    expect(parse({ cloneWarning: { minShare: 1 } }).success).toBe(true);
    expect(parse({ cloneWarning: { minShare: 1.01 } }).success).toBe(false);
    expect(parse({ cloneWarning: { minShare: -0.1 } }).success).toBe(false);
    expect(parse({ cloneWarning: { minItems: 0 } }).success).toBe(false);
    expect(parse({ coverageTargets: { blockerCategory: 1.1 } }).success).toBe(false);
    expect(parse({ coverageTargets: { classification: -0.01 } }).success).toBe(false);
    expect(parse({ coverageTargets: { classification: 0, blockerCategory: 1 } }).success).toBe(true);
  });
});

describe('backlogStatusIds', () => {
  it('limit is 200', () => {
    expect(parse({ backlogStatusIds: strings(200) }).success).toBe(true);
    expect(parse({ backlogStatusIds: strings(201) }).success).toBe(false);
  });
  it('names the ID and the terminal set', () => {
    const msgs = messages({ sets: { terminal: ['9'] }, backlogStatusIds: ['1', '9'] });
    expect(msgs).toHaveLength(1);
    expect(msgs[0]).toContain('"9"');
    expect(msgs[0]).toContain('terminal');
  });
  it('names the ID and the cancelled set', () => {
    const msgs = messages({ sets: { cancelled: ['8'] }, backlogStatusIds: ['8'] });
    expect(msgs).toHaveLength(1);
    expect(msgs[0]).toContain('"8"');
    expect(msgs[0]).toContain('cancelled');
  });
  it('allows IDs in other sets', () => {
    expect(parse({ sets: { not_started: ['1'], active: ['2'] }, backlogStatusIds: ['1', '2'] }).success).toBe(true);
  });
});

describe('blockingRecordedSince', () => {
  it.each(['2025-03-01', '2024-02-29'])('accepts %s', (d) => {
    expect(parse({ blockingRecordedSince: d }).success).toBe(true);
  });
  it.each(['2025-02-30', '2025-13-01', '2023-02-29', '01/03/2025', '2025-3-1', '2025-03-01T00:00:00Z', ''])(
    'rejects %j',
    (d) => {
      expect(parse({ blockingRecordedSince: d }).success).toBe(false);
    },
  );
});

describe('blockerCategory', () => {
  const cat = (code: string, extra: Record<string, unknown> = {}) => ({ code, label: 'Label', match: ['a'], ...extra });
  const field = { kind: 'field', fieldName: 'Reason' };

  it('accepts both source kinds', () => {
    expect(parse({ blockerCategory: { source: field, categories: [cat('DEPENDENCY')] } }).success).toBe(true);
    expect(parse({ blockerCategory: { source: { kind: 'label_prefix', prefix: 'blk:' }, categories: [] } }).success).toBe(true);
  });
  it('source length limits', () => {
    const src = (s: unknown) => parse({ blockerCategory: { source: s, categories: [] } }).success;
    expect(src({ kind: 'field', fieldName: 'x'.repeat(100) })).toBe(true);
    expect(src({ kind: 'field', fieldName: 'x'.repeat(101) })).toBe(false);
    expect(src({ kind: 'label_prefix', prefix: 'x'.repeat(50) })).toBe(true);
    expect(src({ kind: 'label_prefix', prefix: 'x'.repeat(51) })).toBe(false);
    expect(src({ kind: 'other', prefix: 'x' })).toBe(false);
  });
  it('code pattern', () => {
    const ok = (code: string) => parse({ blockerCategory: { source: field, categories: [cat(code)] } }).success;
    expect(ok('AB')).toBe(true);
    expect(ok('A_'.repeat(15))).toBe(true);
    expect(ok('A')).toBe(false);
    expect(ok('A'.repeat(31))).toBe(false);
    expect(ok('lower')).toBe(false);
    expect(ok('HAS1')).toBe(false);
    expect(ok('HAS SPACE')).toBe(false);
  });
  it('category count, label and match limits', () => {
    const mk = (cats: unknown[]) => parse({ blockerCategory: { source: field, categories: cats } });
    const twelve = Array.from({ length: 12 }, (_, i) => cat(`CAT_${String.fromCharCode(65 + i)}`));
    expect(mk(twelve).success).toBe(true);
    expect(mk([...twelve, cat('CAT_Z')]).success).toBe(false);
    expect(mk([cat('AB', { label: 'x'.repeat(60) })]).success).toBe(true);
    expect(mk([cat('AB', { label: 'x'.repeat(61) })]).success).toBe(false);
    expect(mk([cat('AB', { match: strings(10) })]).success).toBe(true);
    expect(mk([cat('AB', { match: strings(11) })]).success).toBe(false);
    expect(mk([cat('AB', { match: ['x'.repeat(101)] })]).success).toBe(false);
  });
  it('repeated code names the code', () => {
    const msgs = messages({ blockerCategory: { source: field, categories: [cat('DUP'), cat('OTHER'), cat('DUP')] } });
    expect(msgs).toHaveLength(1);
    expect(msgs[0]).toContain('"DUP"');
  });
});

describe('demandClassification', () => {
  const rule = (match: Record<string, unknown>, demandClass = 'BAU') => ({ demandClass, match });

  it('accepts each class and ordered rules', () => {
    for (const c of ['PLANNED', 'BAU', 'INCIDENT', 'EXPEDITE']) {
      expect(parse({ demandClassification: [rule({ types: ['Bug'] }, c)] }).success).toBe(true);
    }
    expect(parse({ demandClassification: [rule({ types: ['Bug'] }, 'URGENT')] }).success).toBe(false);
  });
  it('limit is 30 rules', () => {
    expect(parse({ demandClassification: Array.from({ length: 30 }, () => rule({ labels: ['a'] })) }).success).toBe(true);
    expect(parse({ demandClassification: Array.from({ length: 31 }, () => rule({ labels: ['a'] })) }).success).toBe(false);
  });
  it.each(['types', 'labels', 'components', 'priorities'])('%s: 20 entries and 100 chars', (key) => {
    expect(parse({ demandClassification: [rule({ [key]: strings(20) })] }).success).toBe(true);
    expect(parse({ demandClassification: [rule({ [key]: strings(21) })] }).success).toBe(false);
    expect(parse({ demandClassification: [rule({ [key]: ['x'.repeat(101)] })] }).success).toBe(false);
  });
  it('rejects a rule with no non-empty match list, pointing at the rule', () => {
    const r = parse({ demandClassification: [rule({ labels: ['a'] }), rule({}), rule({ types: [], labels: [] })] });
    expect(r.success).toBe(false);
    const paths = r.error!.issues.map((i) => i.path.join('.'));
    expect(paths).toEqual(['demandClassification.1.match', 'demandClassification.2.match']);
  });
});

describe('readiness', () => {
  it('limits are 200 each', () => {
    expect(parse({ readiness: { readyStatusIds: strings(200), notReadyStatusIds: [] } }).success).toBe(true);
    expect(parse({ readiness: { readyStatusIds: strings(201), notReadyStatusIds: [] } }).success).toBe(false);
    expect(parse({ readiness: { readyStatusIds: [], notReadyStatusIds: strings(201) } }).success).toBe(false);
  });
  it('a status in both lists is rejected and named', () => {
    const msgs = messages({ readiness: { readyStatusIds: ['1', '2'], notReadyStatusIds: ['3', '2'] } });
    expect(msgs).toHaveLength(1);
    expect(msgs[0]).toContain('"2"');
  });
  it('disjoint lists pass', () => {
    expect(parse({ readiness: { readyStatusIds: ['1'], notReadyStatusIds: ['2'] } }).success).toBe(true);
  });
});

describe('qaRunway', () => {
  it('lateWindowHours is an integer 1..336', () => {
    for (const ok of [1, 72, 336]) expect(parse({ qaRunway: { lateWindowHours: ok } }).success).toBe(true);
    for (const bad of [0, 337, 1.5, -1]) expect(parse({ qaRunway: { lateWindowHours: bad } }).success).toBe(false);
  });
});
