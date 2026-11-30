/**
 * Properties 43-45: Snapshot precedence, Quality_Issue completeness, item and
 * Measure Quality_State (R15.6-R15.13). Expectations come from reference
 * models written from the requirements.
 */
import { describe, expect, it } from 'vitest';
import fc from 'fast-check';
import {
  boardConfigUnavailableIssue,
  buildQualityIssue,
  collectQualityIssues,
  computeSnapshotQualityState,
  itemQualityState,
  measureQualityState,
  type SnapshotValidation,
} from '@/lib/diagnostics/core/qualityState';
import {
  ALL_CAPABILITIES,
  type Capability,
  type CompletenessRecord,
  type QualityIssue,
  type QualityState,
  type SupportLevel,
} from '@/lib/diagnostics/core/types';
import { capabilityReportWith, reasonCodeArb, supportLevelArb } from './arbitraries';

const STATES: readonly QualityState[] = ['complete', 'degraded', 'partial', 'invalid'];
const stateArb = fc.constantFrom(...STATES);
/** Independent severity ordering: higher = worse. */
const SEVERITY: Record<QualityState, number> = { complete: 0, degraded: 1, partial: 2, invalid: 3 };
const byBadness = (xs: readonly QualityState[]): QualityState =>
  xs.reduce<QualityState>((w, s) => (SEVERITY[s] > SEVERITY[w] ? s : w), 'complete');

// ---------------------------------------------------------------------------
// Property 43
// ---------------------------------------------------------------------------

const issueArb: fc.Arbitrary<QualityIssue> = fc.record({
  code: fc.constantFrom('A', 'B', 'C'),
  severity: fc.constantFrom<'error' | 'warning'>('error', 'warning'),
  affectedCapabilities: fc.constant<Capability[]>([]),
  affectedMeasures: fc.constant<string[]>([]),
  affectedItemCount: fc.constant(0),
  remediation: fc.constant('fix it'),
});

const validationArb: fc.Arbitrary<SnapshotValidation> = fc.record({
  iterationMetadataOk: fc.boolean(),
  configValid: fc.boolean(),
  ledgerIntegrityOk: fc.boolean(),
});

const minArb = fc.constantFrom(0, 0.5, 0.9, 1);

const snapshotInputArb = fc
  .tuple(
    fc.integer({ min: 0, max: 30 }),
    minArb,
    fc.array(fc.tuple(fc.constantFrom(...ALL_CAPABILITIES), supportLevelArb), { maxLength: 7 }),
    fc.subarray([...ALL_CAPABILITIES]),
    fc.array(issueArb, { maxLength: 2 }),
    validationArb,
    fc.double({ min: 0, max: 1, noNaN: true }),
    fc.nat({ max: 3 }),
  )
  .map(([itemsTotal, minCompleteness, overrides, usedCapabilityIds, issues, validation, rnd, mode]) => {
    // Cover the boundaries: ratio exactly 1, exactly min, just under min, random.
    const ratio = [rnd, 1, minCompleteness, Math.max(0, minCompleteness - 1e-9)][mode]!;
    const completeness: CompletenessRecord = {
      itemsTotal,
      itemsWithFullHistory: 0,
      itemsWithPartialHistory: 0,
      itemsExcludedPermission: 0,
      itemsExcludedError: 0,
      itemsDeletedOrMoved: 0,
      completenessRatio: ratio,
      asOf: 0,
      frozen: false,
    };
    const levels: Partial<Record<Capability, SupportLevel>> = {};
    for (const [cap, level] of overrides) levels[cap] = level;
    return {
      completeness,
      minCompleteness,
      usedCapabilities: capabilityReportWith(levels),
      usedCapabilityIds,
      issues,
      validation,
      levels,
    };
  });

function referenceSnapshotState(i: {
  completeness: CompletenessRecord;
  minCompleteness: number;
  usedCapabilityIds: readonly Capability[];
  issues: readonly QualityIssue[];
  validation: SnapshotValidation;
  levels: Partial<Record<Capability, SupportLevel>>;
}): QualityState {
  const v = i.validation;
  if (!v.iterationMetadataOk || !v.configValid || !v.ledgerIntegrityOk) return 'invalid';
  const { itemsTotal, completenessRatio } = i.completeness;
  if (itemsTotal > 0 && completenessRatio < i.minCompleteness) return 'partial';
  const capGap = i.usedCapabilityIds.some((c) => (i.levels[c] ?? 'supported') !== 'supported');
  if (completenessRatio < 1 || capGap || i.issues.length > 0) return 'degraded';
  return 'complete';
}

describe('Property 43: Snapshot Quality_State is a total precedence function', () => {
  it('equals the reference model, is one of four states, and is repeatable', () => {
    fc.assert(
      fc.property(snapshotInputArb, (input) => {
        const { levels, ...args } = input;
        void levels;
        const first = computeSnapshotQualityState(args);
        expect(STATES).toContain(first);
        expect(computeSnapshotQualityState(args)).toBe(first);
        expect(first).toBe(referenceSnapshotState(input));
      }),
      { numRuns: 500 },
    );
  });

  it('invalid dominates every other condition', () => {
    fc.assert(
      fc.property(snapshotInputArb, (input) => {
        const { levels, ...args } = input;
        void levels;
        const invalid = { ...args, validation: { ...args.validation, configValid: false } };
        expect(computeSnapshotQualityState(invalid)).toBe('invalid');
      }),
    );
  });

  it('partial beats degraded: a low ratio with issues and capability gaps is partial', () => {
    const state = computeSnapshotQualityState({
      completeness: {
        itemsTotal: 10,
        itemsWithFullHistory: 5,
        itemsWithPartialHistory: 5,
        itemsExcludedPermission: 0,
        itemsExcludedError: 0,
        itemsDeletedOrMoved: 0,
        completenessRatio: 0.5,
        asOf: 0,
        frozen: false,
      },
      minCompleteness: 0.9,
      usedCapabilities: capabilityReportWith({ STAGE_HISTORY: 'unsupported' }),
      usedCapabilityIds: ['STAGE_HISTORY'],
      issues: [{ code: 'X', severity: 'error', affectedCapabilities: [], affectedMeasures: [], affectedItemCount: 0, remediation: 'r' }],
      validation: { iterationMetadataOk: true, configValid: true, ledgerIntegrityOk: true },
    });
    expect(state).toBe('partial');
  });

  it('an empty valid Iteration is degraded through EMPTY_ITERATION, never complete (R15.13)', () => {
    fc.assert(
      fc.property(minArb, (minCompleteness) => {
        const completeness: CompletenessRecord = {
          itemsTotal: 0, itemsWithFullHistory: 0, itemsWithPartialHistory: 0,
          itemsExcludedPermission: 0, itemsExcludedError: 0, itemsDeletedOrMoved: 0,
          completenessRatio: 1, asOf: 0, frozen: false,
        };
        const issues = collectQualityIssues([], {}, completeness);
        expect(
          computeSnapshotQualityState({
            completeness, minCompleteness, issues,
            usedCapabilities: capabilityReportWith(), usedCapabilityIds: [],
            validation: { iterationMetadataOk: true, configValid: true, ledgerIntegrityOk: true },
          }),
        ).toBe('degraded');
      }),
    );
  });
});

// ---------------------------------------------------------------------------
// Property 44
// ---------------------------------------------------------------------------

function expectIssueComplete(issue: QualityIssue, itemsTotal: number): void {
  expect(issue.code.length).toBeGreaterThan(0);
  expect(['error', 'warning']).toContain(issue.severity);
  expect(Array.isArray(issue.affectedCapabilities)).toBe(true);
  expect(Array.isArray(issue.affectedMeasures)).toBe(true);
  expect(Number.isInteger(issue.affectedItemCount)).toBe(true);
  expect(issue.affectedItemCount).toBeGreaterThanOrEqual(0);
  expect(issue.affectedItemCount).toBeLessThanOrEqual(itemsTotal);
  expect(issue.remediation.trim().length).toBeGreaterThan(0);
}

describe('Property 44: Quality_Issue completeness', () => {
  it('buildQualityIssue attaches every field and clamps the count to [0, items_total]', () => {
    fc.assert(
      fc.property(
        fc.string({ minLength: 1 }),
        fc.constantFrom<'error' | 'warning'>('error', 'warning'),
        fc.option(fc.subarray([...ALL_CAPABILITIES]), { nil: undefined }),
        fc.option(fc.array(fc.string({ minLength: 1 }), { maxLength: 3 }), { nil: undefined }),
        fc.option(fc.double({ noNaN: true, min: -1e6, max: 1e6 }), { nil: undefined }),
        fc.string({ minLength: 1 }).filter((s) => s.trim().length > 0),
        fc.integer({ min: 0, max: 1000 }),
        (code, severity, caps, measures, count, remediation, itemsTotal) => {
          const issue = buildQualityIssue(
            { code, severity, affectedCapabilities: caps, affectedMeasures: measures, affectedItemCount: count, remediation },
            itemsTotal,
          );
          expectIssueComplete(issue, itemsTotal);
          expect(issue.code).toBe(code);
          expect(issue.severity).toBe(severity);
          expect(issue.affectedCapabilities).toEqual(caps ?? []);
          expect(issue.affectedMeasures).toEqual(measures ?? []);
          expect(issue.remediation).toBe(remediation);
          const expectedCount = Math.max(0, Math.min(Math.trunc(count ?? 0), itemsTotal));
          expect(issue.affectedItemCount).toBe(expectedCount);
        },
      ),
    );
  });

  it('every Snapshot-scoped issue from collectQualityIssues is complete with the right code', () => {
    fc.assert(
      fc.property(
        fc.integer({ min: 0, max: 50 }),
        fc.record({
          supplementaryCapReached: fc.boolean(),
          supplementaryPassFailed: fc.boolean(),
          boardConfigMissingScopes: fc.array(fc.constantFrom('read:board', 'read:sprint', 'read:issue'), { maxLength: 3 }),
          asOfNote: fc.constantFrom<'PLANNED_END_USED_FOR_COMPLETION' | undefined>('PLANNED_END_USED_FOR_COMPLETION', undefined),
        }),
        (itemsTotal, signals) => {
          const completeness: CompletenessRecord = {
            itemsTotal, itemsWithFullHistory: 0, itemsWithPartialHistory: 0,
            itemsExcludedPermission: 0, itemsExcludedError: 0, itemsDeletedOrMoved: 0,
            completenessRatio: 1, asOf: 0, frozen: false,
          };
          const issues = collectQualityIssues([], signals, completeness);
          for (const issue of issues) expectIssueComplete(issue, itemsTotal);

          const expectedCodes = [
            signals.supplementaryCapReached ? 'SUPPLEMENTARY_CAP_REACHED' : null,
            signals.supplementaryPassFailed ? 'SUPPLEMENTARY_PASS_FAILED' : null,
            signals.boardConfigMissingScopes.length > 0 ? 'BOARD_CONFIG_UNAVAILABLE' : null,
            signals.asOfNote ? 'PLANNED_END_USED_FOR_COMPLETION' : null,
            itemsTotal === 0 ? 'EMPTY_ITERATION' : null,
          ].filter((c): c is string => c !== null);
          expect(issues.map((i) => i.code).sort()).toEqual([...expectedCodes].sort());

          for (const issue of issues) {
            if (issue.code.startsWith('SUPPLEMENTARY_')) {
              expect(issue.affectedCapabilities).toContain('ITERATION_HISTORY');
            }
            if (issue.code === 'EMPTY_ITERATION') expect(issue.affectedItemCount).toBe(0);
          }
        },
      ),
    );
  });

  it('BOARD_CONFIG_UNAVAILABLE remediation names the missing scopes', () => {
    fc.assert(
      fc.property(
        fc.uniqueArray(fc.constantFrom('read:board', 'read:sprint', 'read:issue'), { minLength: 1 }),
        fc.integer({ min: 0, max: 20 }),
        (scopes, itemsTotal) => {
          const issue = boardConfigUnavailableIssue(scopes, itemsTotal);
          for (const s of scopes) expect(issue.remediation).toContain(s);
        },
      ),
    );
  });

  it('upstream issues are passed through before Snapshot-scoped ones', () => {
    const upstream: QualityIssue = {
      code: 'UPSTREAM', severity: 'warning', affectedCapabilities: [], affectedMeasures: [],
      affectedItemCount: 0, remediation: 'r',
    };
    const completeness: CompletenessRecord = {
      itemsTotal: 0, itemsWithFullHistory: 0, itemsWithPartialHistory: 0,
      itemsExcludedPermission: 0, itemsExcludedError: 0, itemsDeletedOrMoved: 0,
      completenessRatio: 1, asOf: 0, frozen: false,
    };
    expect(collectQualityIssues([upstream], {}, completeness).map((i) => i.code)).toEqual([
      'UPSTREAM',
      'EMPTY_ITERATION',
    ]);
  });
});

// ---------------------------------------------------------------------------
// Property 45
// ---------------------------------------------------------------------------

describe('Property 45: item and Measure Quality_State', () => {
  it('itemQualityState follows R15.11 in precedence order', () => {
    fc.assert(
      fc.property(
        reasonCodeArb,
        fc.constantFrom<'full' | 'partial'>('full', 'partial'),
        fc.constantFrom<'member' | 'unknown'>('member', 'unknown'),
        (reasonCode, historyState, membership) => {
          let expected: QualityState;
          if (reasonCode === 'DELETED_OR_MOVED' || reasonCode === 'EXCLUDED_PERMISSION' || reasonCode === 'EXCLUDED_ERROR') {
            expected = 'invalid';
          } else if (historyState === 'partial') expected = 'partial';
          else if (membership === 'unknown' || reasonCode === 'MOVED_OUT_OF_SCOPE') expected = 'degraded';
          else expected = 'complete';
          expect(itemQualityState({ reasonCode, historyState, membership })).toBe(expected);
        },
      ),
    );
  });

  it('measureQualityState is the worst population state, raised to >= degraded by capability gaps', () => {
    fc.assert(
      fc.property(
        fc.array(stateArb, { maxLength: 12 }),
        fc.array(supportLevelArb, { maxLength: 5 }),
        (population, levels) => {
          const base = byBadness(population);
          const gap = levels.some((l) => l === 'partial' || l === 'unsupported');
          const expected = gap ? byBadness([base, 'degraded']) : base;
          const actual = measureQualityState(population, levels);
          expect(actual).toBe(expected);
          // Never better than the worst member of the population.
          expect(SEVERITY[actual]).toBeGreaterThanOrEqual(SEVERITY[base]);
        },
      ),
    );
  });

  it('a supported-only capability set leaves the population state untouched', () => {
    fc.assert(
      fc.property(fc.array(stateArb, { maxLength: 8 }), fc.nat({ max: 4 }), (population, n) => {
        const supported: SupportLevel[] = Array.from({ length: n }, () => 'supported');
        expect(measureQualityState(population, supported)).toBe(byBadness(population));
      }),
    );
  });
});
