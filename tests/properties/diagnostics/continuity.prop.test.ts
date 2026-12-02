/**
 * Properties 86 and 88 (tasks 23.12, 23.13): Continuity_Flags and MANUAL flag
 * derivation. Validates R28.2–R28.6, R28.8, R28.9, R28.11, R28.12. Synthetic data only.
 */
import { describe, it, expect } from 'vitest';
import fc from 'fast-check';
import {
  computeContinuity,
  presentContinuityFlags,
  type ContinuityBasis,
} from '@/lib/diagnostics/core/continuity';
import type { QualityState, ResolvedThreshold } from '@/lib/diagnostics/core/types';

const resolved = (value: number, fallbackReason?: ResolvedThreshold['fallbackReason']): ResolvedThreshold => ({
  ruleId: 'AGEING_WIP',
  value,
  unit: 'working_days',
  source: fallbackReason ? 'fixed' : 'team_percentile',
  configuredSource: 'team_percentile',
  params: { percentile: 85, iterations: 6, minSampleSize: 20 },
  sampleSize: 30,
  iterationIds: [],
  snapshotIds: [],
  ...(fallbackReason ? { fallbackReason } : {}),
});

function baseBasis(): ContinuityBasis {
  return {
    configVersion: 3,
    config: {
      scopeId: 'scope-1',
      sets: { not_started: ['1'], active: ['2'], testing: ['3'], blocked: [], terminal: ['4'], cancelled: [] },
      stageRanks: { not_started: 0, active: 10, testing: 20, blocked: 10, terminal: 30 },
      thresholds: {
        AGEING_WIP: { source: 'team_percentile', fixed: 6, unit: 'working_days', percentile: 85, iterations: 6 },
      },
      percentileMinSampleSize: 20,
    },
    ruleVersions: { AGEING_WIP: '1.0.0', REWORK: '1.0.0' },
    columns: [{ name: 'To Do', statusIds: ['1'] }, { name: 'Doing', statusIds: ['2', '3'] }],
    statuses: [
      { id: '1', category: 'todo' },
      { id: '2', category: 'in_progress' },
      { id: '4', category: 'done' },
    ],
    scopeFilter: { id: 'filter-1', query: 'project = SYN' },
    qualityState: 'complete',
    thresholds: [resolved(5)],
  };
}

type Mutation =
  | 'configVersion'
  | 'mapping'
  | 'rank'
  | 'ruleVersion'
  | 'thresholdDefinition'
  | 'column'
  | 'statusCategory'
  | 'scopeId'
  | 'scopeFilter'
  | 'resolvedValue'
  | 'fallbackState'
  | 'quality';

const CONFIG_MUTATIONS: Mutation[] = [
  'configVersion',
  'mapping',
  'rank',
  'ruleVersion',
  'thresholdDefinition',
  'column',
  'statusCategory',
];
const SCOPE_MUTATIONS: Mutation[] = ['scopeId', 'scopeFilter'];
const DRIFT_MUTATIONS: Mutation[] = ['resolvedValue', 'fallbackState'];

const ALL: Mutation[] = [...CONFIG_MUTATIONS, ...SCOPE_MUTATIONS, ...DRIFT_MUTATIONS, 'quality'];

function mutate(basis: ContinuityBasis, m: Mutation): ContinuityBasis {
  const copy = structuredClone(basis);
  switch (m) {
    case 'configVersion':
      copy.configVersion += 1;
      break;
    case 'mapping':
      copy.config.sets.active = ['2', '9'];
      break;
    case 'rank':
      copy.config.stageRanks.testing = 25;
      break;
    case 'ruleVersion':
      copy.ruleVersions.REWORK = '1.1.0';
      break;
    case 'thresholdDefinition':
      copy.config.thresholds.AGEING_WIP = { source: 'team_percentile', fixed: 6, unit: 'working_days', percentile: 90, iterations: 6 };
      break;
    case 'column':
      copy.columns = [{ name: 'To Do', statusIds: ['1'] }, { name: 'Doing', statusIds: ['2'] }];
      break;
    case 'statusCategory':
      copy.statuses = [
        { id: '1', category: 'todo' },
        { id: '2', category: 'done' },
        { id: '4', category: 'done' },
      ];
      break;
    case 'scopeId':
      copy.config.scopeId = 'scope-2';
      break;
    case 'scopeFilter':
      copy.scopeFilter = { id: 'filter-1', query: 'project = OTHER' };
      break;
    case 'resolvedValue':
      copy.thresholds = [resolved(7)];
      break;
    case 'fallbackState':
      copy.thresholds = [resolved(6, 'insufficient_samples')];
      break;
    case 'quality':
      copy.qualityState = 'partial';
      break;
  }
  return copy;
}

const mutationsArb = fc.subarray(ALL, { minLength: 0, maxLength: ALL.length });
const qualityArb = fc.constantFrom<QualityState>('complete', 'degraded', 'partial', 'invalid');

// Feature: jira-evidence-engine, Property 86: Continuity flags
describe('Property 86: Continuity flags', () => {
  it('sets CONFIG_CHANGED, SCOPE_CHANGED and PARTIAL_EVIDENCE exactly per the differences, as a duplicate-free set', () => {
    fc.assert(
      fc.property(mutationsArb, qualityArb, (mutations, quality) => {
        const previous = baseBasis();
        const current = mutations.reduce(mutate, baseBasis());
        current.qualityState = quality;
        const { flags, detail } = computeContinuity(current, previous, 'prev-1');

        expect(new Set(flags).size).toBe(flags.length);
        expect(flags.includes('CONFIG_CHANGED')).toBe(mutations.some((m) => CONFIG_MUTATIONS.includes(m)));
        expect(flags.includes('SCOPE_CHANGED')).toBe(mutations.some((m) => SCOPE_MUTATIONS.includes(m)));
        expect(flags.includes('PARTIAL_EVIDENCE')).toBe(quality !== 'complete');

        // Resolved-value / fallback differences are drift, never CONFIG_CHANGED (R28.12, R28.9).
        const driftExpected = mutations.some((m) => DRIFT_MUTATIONS.includes(m)) && !mutations.includes('thresholdDefinition');
        expect(detail.thresholdDrift.length > 0).toBe(driftExpected);
        expect(detail.noBaseline).toBe(false);
        expect(detail.previousSnapshotId).toBe('prev-1');
        // Every flagged difference is recorded.
        if (flags.includes('CONFIG_CHANGED')) expect(detail.configDifferences.length).toBeGreaterThan(0);
        if (flags.includes('SCOPE_CHANGED')) expect(detail.scopeDifferences.length).toBeGreaterThan(0);
      }),
      { numRuns: 200 },
    );
  });

  it('omits CONFIG_CHANGED whatever the resolved Threshold values when everything else is identical', () => {
    fc.assert(
      fc.property(fc.integer({ min: 0, max: 60 }), fc.constantFrom(undefined, 'insufficient_samples' as const, 'no_qualifying_iterations' as const), (value, reason) => {
        const current = baseBasis();
        current.thresholds = [resolved(value, reason)];
        const { flags } = computeContinuity(current, baseBasis());
        expect(flags).not.toContain('CONFIG_CHANGED');
        expect(flags).not.toContain('SCOPE_CHANGED');
      }),
      { numRuns: 100 },
    );
  });

  it('omits CONFIG_CHANGED and SCOPE_CHANGED and records no baseline without a previous Snapshot', () => {
    fc.assert(
      fc.property(mutationsArb, qualityArb, (mutations, quality) => {
        const current = mutations.reduce(mutate, baseBasis());
        current.qualityState = quality;
        const { flags, detail } = computeContinuity(current, null);
        expect(flags).not.toContain('CONFIG_CHANGED');
        expect(flags).not.toContain('SCOPE_CHANGED');
        expect(flags.includes('PARTIAL_EVIDENCE')).toBe(quality !== 'complete');
        expect(detail.noBaseline).toBe(true);
      }),
      { numRuns: 100 },
    );
  });

  it('does not compare columns when either side has no column set, and records it', () => {
    const current = baseBasis();
    current.columns = null;
    const { flags, detail } = computeContinuity(current, baseBasis());
    expect(flags).not.toContain('CONFIG_CHANGED');
    expect(detail.columnsNotCompared).toBe(true);
  });

  it('records the previous and current value of each difference', () => {
    const { detail } = computeContinuity(mutate(baseBasis(), 'statusCategory'), baseBasis());
    expect(detail.configDifferences).toContainEqual({ item: 'status_category:2', previous: 'in_progress', current: 'done' });
  });
});

// Feature: jira-evidence-engine, Property 88: MANUAL flag derivation
describe('Property 88: MANUAL flag derivation', () => {
  const storedArb = fc.subarray(['CONFIG_CHANGED', 'PARTIAL_EVIDENCE', 'SCOPE_CHANGED'], { minLength: 0, maxLength: 3 });

  it('includes MANUAL iff at least one Annotation exists and never changes the stored flags', () => {
    fc.assert(
      fc.property(storedArb, fc.integer({ min: 0, max: 50 }), (stored, count) => {
        const before = [...stored];
        const presented = presentContinuityFlags(stored, count);
        expect(presented.includes('MANUAL')).toBe(count > 0);
        expect(presented.filter((f) => f !== 'MANUAL')).toEqual(before);
        expect(stored).toEqual(before);
        expect(new Set(presented).size).toBe(presented.length);
      }),
      { numRuns: 100 },
    );
  });

  it('adding Annotations only adds MANUAL, and a stored MANUAL is never trusted', () => {
    expect(presentContinuityFlags(['MANUAL', 'CONFIG_CHANGED'], 0)).toEqual(['CONFIG_CHANGED']);
    expect(presentContinuityFlags(['CONFIG_CHANGED'], 3)).toEqual(['CONFIG_CHANGED', 'MANUAL']);
  });
});
