/**
 * Unit tests for the flow-experiment instrumentation core (Milestone C, task 10):
 * demand classification, blocker category, readiness and testing runway, plus
 * their wiring in `evaluateEvidence`. Synthetic data only.
 */
import { describe, expect, it } from 'vitest';
import {
  UNCATEGORISED,
  computeBlockerCategoryMeasures,
  categoryFromLabels,
} from '@/lib/diagnostics/core/calculator/blockerCategory';
import {
  computeItemOutcome,
} from '@/lib/diagnostics/core/calculator/outcomes';
import {
  computeTestingRunwayMeasures,
  firstTestingEntry,
} from '@/lib/diagnostics/core/calculator/testingRunway';
import {
  UNCLASSIFIED,
  classifyItem,
  computeClassificationMeasures,
} from '@/lib/diagnostics/core/classification';
import { evaluateEvidence } from '@/lib/diagnostics/core/index';
import { measureInvariantViolations } from '@/lib/diagnostics/core/measures';
import {
  computeItemReadiness,
  computeReadinessMeasure,
  isReadinessConfigured,
} from '@/lib/diagnostics/core/readiness';
import type {
  BlockerCategoryConfig,
  DemandClassificationRule,
  EvidenceInput,
  Measure,
  WorkItem,
} from '@/lib/diagnostics/core/types';
import { known, unknown } from '@/lib/diagnostics/core/types';
import {
  ALL_DAYS_UTC,
  DAY_MS,
  HOUR_MS,
  SETS,
  makeFlowItem,
} from '../../properties/diagnostics/flowFixtures';
import { buildEvidenceInput, discoverScenarios } from '../../fixtures/diagnostics/harness';

const THRESHOLDS = { minSampleSize: 1, minCompleteness: 0 };
const START = 100 * DAY_MS;
const END = START + 14 * DAY_MS;
const WINDOW = { iterationStart: START, asOf: END };

const RULES: DemandClassificationRule[] = [
  { demandClass: 'INCIDENT', match: { labels: ['urgent'] } },
  { demandClass: 'BAU', match: { types: ['Task'], components: ['ops'] } },
  { demandClass: 'PLANNED', match: { types: ['Story'] } },
];

function item(
  type: string,
  inputs?: { labels?: string[]; components?: string[]; priority?: string | null },
): Pick<WorkItem, 'type' | 'classificationInputs'> {
  return {
    type,
    ...(inputs
      ? {
          classificationInputs: {
            labels: inputs.labels ?? [],
            components: inputs.components ?? [],
            priority: inputs.priority ?? null,
          },
        }
      : {}),
  };
}

function byId(measures: readonly Measure[], id: string): Measure {
  const m = measures.find((x) => x.id === id);
  if (!m) throw new Error(`missing ${id}`);
  return m;
}

describe('classifyItem (R9.1)', () => {
  it('uses the first matching rule, not the best one', () => {
    // Matches rules 1 and 3; rule 1 wins.
    expect(classifyItem(item('Story', { labels: ['urgent'] }), RULES)).toBe('INCIDENT');
    expect(classifyItem(item('Story', { labels: [] }), RULES)).toBe('PLANNED');
  });

  it('requires every non-empty list to match', () => {
    expect(classifyItem(item('Task', { components: ['ops'] }), RULES)).toBe('BAU');
    expect(classifyItem(item('Task', { components: ['web'] }), RULES)).toBe(UNCLASSIFIED);
    expect(classifyItem(item('Bug', { labels: ['x'] }), RULES)).toBe(UNCLASSIFIED);
  });

  it('matches case-sensitively and never matches a rule with empty lists', () => {
    expect(classifyItem(item('Story', { labels: ['Urgent'] }), [RULES[0] as DemandClassificationRule])).toBe(UNCLASSIFIED);
    expect(classifyItem(item('Story'), [{ demandClass: 'BAU', match: {} }])).toBe(UNCLASSIFIED);
  });
});

describe('computeClassificationMeasures (R9.3–R9.5)', () => {
  const members = [
    { sourceId: 'A', item: item('Story', { labels: [] }), done: known(true) },
    { sourceId: 'B', item: item('Story', { labels: ['urgent'] }), done: known(true) },
    { sourceId: 'C', item: item('Bug', { labels: [] }), done: known(false) },
  ];

  it('breaks the mix down by class and sums to the value', () => {
    const { measures, classOf } = computeClassificationMeasures(members, RULES, THRESHOLDS, 3);
    const mix = byId(measures, 'demand_mix_items');
    expect(mix.value).toEqual(known(3));
    expect(mix.breakdown).toEqual([
      { key: 'INCIDENT', value: 1 },
      { key: 'PLANNED', value: 1 },
      { key: UNCLASSIFIED, value: 1 },
    ]);
    const done = byId(measures, 'demand_mix_done');
    expect(done.value).toEqual(known(2));
    expect(done.breakdown).toEqual([
      { key: 'INCIDENT', value: 1 },
      { key: 'PLANNED', value: 1 },
    ]);
    const coverage = byId(measures, 'classification_coverage');
    expect(coverage.numerator).toEqual(known(2));
    expect(coverage.denominator).toEqual(known(3));
    for (const m of measures) expect(measureInvariantViolations(m)).toEqual([]);
    expect(classOf.get('B')).toBe('INCIDENT');
  });

  it('is unknown with FIELD_NOT_RETRIEVED when rules need fields that were not retrieved', () => {
    const noFields = members.map((m) => ({ ...m, item: item(m.item.type) }));
    const { measures, issues } = computeClassificationMeasures(noFields, RULES, THRESHOLDS, 3);
    for (const m of measures) {
      expect(m.value).toEqual(unknown('FIELD_NOT_RETRIEVED'));
      expect(measureInvariantViolations(m)).toEqual([]);
    }
    expect(issues.map((i) => i.code)).toEqual(['FIELD_NOT_RETRIEVED']);
  });

  it('does not need the fields when rules use only types', () => {
    const typeOnly: DemandClassificationRule[] = [{ demandClass: 'PLANNED', match: { types: ['Story'] } }];
    const noFields = members.map((m) => ({ ...m, item: item(m.item.type) }));
    const { measures } = computeClassificationMeasures(noFields, typeOnly, THRESHOLDS, 3);
    expect(byId(measures, 'demand_mix_items').value).toEqual(known(3));
  });
});

describe('blocker category measures (R8.4, R8.5)', () => {
  const config: BlockerCategoryConfig = {
    source: { kind: 'field', fieldName: 'Synthetic blocker category' },
    categories: [{ code: 'DEPENDENCY', label: 'Dependency', match: ['Waiting on another team'] }],
  };
  const incident = (start: number, end: number) => ({
    start,
    end,
    durationMs: end - start,
    sources: ['blocked_status' as const],
    ongoing: false,
    unclippedStart: start,
    startedBeforeWindow: false,
  });
  const categoryEvent = (at: number, to: string) => ({
    id: `e-${at}`,
    workItemId: 'A',
    type: 'field_update' as const,
    at: { utcMs: at, sourceOffset: '+00:00' },
    entryId: `${at}`,
    position: 0,
    from: null,
    to,
    fieldKey: 'blocker_category',
    actor: null,
  });

  it('splits time by the category in effect at the incident start, with an unmatched value uncategorised', () => {
    const measures = computeBlockerCategoryMeasures(
      [
        {
          events: [categoryEvent(START, 'Waiting on another team')],
          item: {},
          incidents: known([incident(START + DAY_MS, START + 3 * DAY_MS)]),
        },
        {
          events: [categoryEvent(START, 'Unmatched value')],
          item: {},
          incidents: known([incident(START + DAY_MS, START + 2 * DAY_MS)]),
        },
        { events: [], item: {}, incidents: known([]) },
      ],
      config,
      ALL_DAYS_UTC,
      THRESHOLDS,
    );
    const time = byId(measures, 'blocked_time_by_category');
    expect(time.value).toEqual(known(3));
    expect(time.breakdown).toEqual([
      { key: 'DEPENDENCY', value: 2 },
      { key: UNCATEGORISED, value: 1 },
    ]);
    const coverage = byId(measures, 'blocker_category_coverage');
    expect(coverage.numerator).toEqual(known(1));
    expect(coverage.denominator).toEqual(known(2));
    for (const m of measures) expect(measureInvariantViolations(m)).toEqual([]);
  });

  it('counts a member without usable blocking history as excluded unknown', () => {
    const measures = computeBlockerCategoryMeasures(
      [{ events: [], item: {}, incidents: unknown('PARTIAL_HISTORY') }],
      config,
      ALL_DAYS_UTC,
      THRESHOLDS,
    );
    expect(byId(measures, 'blocked_time_by_category').excludedUnknown).toBe(1);
  });

  it('reads a label-prefix source from the retrieved labels and keeps free text out', () => {
    const labelConfig: BlockerCategoryConfig = {
      source: { kind: 'label_prefix', prefix: 'blk-' },
      categories: [{ code: 'DEPENDENCY', label: 'Dependency', match: ['dep'] }],
    };
    expect(categoryFromLabels(['x', 'blk-dep'], labelConfig)).toBe('DEPENDENCY');
    expect(categoryFromLabels(['blk-other'], labelConfig)).toBe(UNCATEGORISED);
    expect(categoryFromLabels(undefined, labelConfig)).toBe(UNCATEGORISED);
  });
});

describe('readiness at commitment (R10)', () => {
  const readiness = { readyStatusIds: ['rd'], notReadyStatusIds: ['bk'] };
  const input = (spec: Parameters<typeof makeFlowItem>[0]) => {
    const flow = makeFlowItem(spec, WINDOW);
    const outcome = computeItemOutcome({ ...flow, sets: SETS, ...WINDOW });
    return computeItemReadiness({
      ...flow,
      sets: SETS,
      readiness,
      iterationStart: START,
      committed: outcome.committed,
    });
  };
  const base = { createdAt: START - 5 * DAY_MS, memberFromCreation: true };

  it('counts ready, not ready, stage-implied ready and unknown statuses', () => {
    expect(input({ id: 'A', ...base, initialStatus: 'rd' })).toEqual(known(1));
    expect(input({ id: 'B', ...base, initialStatus: 'bk' })).toEqual(known(0));
    expect(input({ id: 'C', ...base, initialStatus: 'ip' })).toEqual(known(1));
    expect(input({ id: 'D', ...base, initialStatus: 'bl' })).toEqual(unknown('UNMAPPED_STATUS'));
  });

  it('uses the status at the start, not the current one', () => {
    expect(
      input({ id: 'E', ...base, initialStatus: 'bk', changes: [{ at: START + DAY_MS, to: 'ip' }] }),
    ).toEqual(known(0));
  });

  it('leaves out items that were not committed and keeps partial history unknown', () => {
    expect(
      input({ id: 'F', createdAt: START - DAY_MS, initialStatus: 'rd', ops: [{ at: START + DAY_MS, kind: 'add' }] }),
    ).toBeNull();
    expect(input({ id: 'G', ...base, initialStatus: 'rd', historyState: 'partial' })).toMatchObject({ known: false });
  });

  it('is unknown with READINESS_NOT_CONFIGURED when both lists are empty', () => {
    expect(isReadinessConfigured({ readyStatusIds: [], notReadyStatusIds: [] })).toBe(false);
    const measure = computeReadinessMeasure([{ readiness: known(1) }], undefined, THRESHOLDS);
    expect(measure.value).toEqual(unknown('READINESS_NOT_CONFIGURED'));
    expect(measureInvariantViolations(measure)).toEqual([]);
  });

  it('computes the share over the Committed_Items', () => {
    const measure = computeReadinessMeasure(
      [{ readiness: known(1) }, { readiness: known(0) }, { readiness: null }, { readiness: known(1) }],
      readiness,
      THRESHOLDS,
    );
    expect(measure.numerator).toEqual(known(2));
    expect(measure.denominator).toEqual(known(3));
  });
});

describe('testing runway (R11)', () => {
  const calendar = ALL_DAYS_UTC;
  const entryOf = (changes: { at: number; to: string }[], initialStatus = 'ip') =>
    firstTestingEntry({
      ...makeFlowItem({ id: 'A', createdAt: START - DAY_MS, initialStatus, memberFromCreation: true, changes }, WINDOW),
      sets: SETS,
      iterationStart: START,
      asOf: END,
    });
  const options = {
    testingMapped: true,
    plannedEnd: END,
    lateWindowHours: 72,
    calendar,
    thresholds: THRESHOLDS,
  };

  it('finds the first entry after the start, and none when it never entered or was already there', () => {
    expect(entryOf([{ at: START + 2 * DAY_MS, to: 'qa' }])).toEqual(known(START + 2 * DAY_MS));
    expect(entryOf([{ at: START + 2 * DAY_MS, to: 'dn' }])).toEqual(known(null));
    expect(entryOf([], 'qa')).toEqual(known(null));
    // A return to testing counts only as the first entry.
    expect(
      entryOf([
        { at: START + DAY_MS, to: 'qa' },
        { at: START + 2 * DAY_MS, to: 'ip' },
        { at: START + 3 * DAY_MS, to: 'qa' },
      ]),
    ).toEqual(known(START + DAY_MS));
  });

  it('measures runway to the planned end and the late share, with a late entry', () => {
    const measures = computeTestingRunwayMeasures(
      [
        { entry: known(START + 2 * DAY_MS) }, // 12 days of runway
        { entry: known(END - 2 * DAY_MS) }, // 2 days, inside the 72h late window
        { entry: known(END + HOUR_MS) }, // after the planned end: runway 0, late
        { entry: known(null) }, // never entered testing: not in the sample
      ],
      options,
    );
    const runway = byId(measures, 'qa_runway');
    expect(runway.sampleSize).toBe(3);
    expect(runway.value).toMatchObject({ known: true, value: { q1: 1, median: 2, q3: 7 } });
    expect(runway.percentiles?.p85).toBeCloseTo(9.0, 5);
    const late = byId(measures, 'late_to_testing_share');
    expect(late.numerator).toEqual(known(2));
    expect(late.denominator).toEqual(known(3));
    for (const m of measures) expect(measureInvariantViolations(m)).toEqual([]);
  });

  it('is unknown when no testing Stage is mapped', () => {
    const measures = computeTestingRunwayMeasures([{ entry: known(START) }], { ...options, testingMapped: false });
    for (const m of measures) expect(m.value).toEqual(unknown('TESTING_STAGE_NOT_MAPPED'));
  });
});

describe('evaluateEvidence wiring', () => {
  function baseInput(): EvidenceInput {
    const scenario = discoverScenarios().find((s) => s.name === 'blocked-detour');
    if (!scenario) throw new Error('missing fixture blocked-detour');
    return { ...buildEvidenceInput(scenario), measureSetVersion: 2 };
  }
  const ids = (input: EvidenceInput) => evaluateEvidence(input).measures.map((m) => m.id);

  it('adds no instrumentation Measures when the configuration has none of the blocks', () => {
    const out = ids(baseInput());
    for (const id of ['ready_at_commitment_rate', 'qa_runway', 'demand_mix_items', 'blocked_time_by_category']) {
      expect(out).not.toContain(id);
    }
  });

  it('adds readiness and testing runway once qaRunway is present (as saved configurations are)', () => {
    const input = baseInput();
    input.config = { ...input.config, qaRunway: { lateWindowHours: 72 } };
    const out = evaluateEvidence(input);
    const readiness = out.measures.find((m) => m.id === 'ready_at_commitment_rate');
    expect(readiness?.value).toEqual(unknown('READINESS_NOT_CONFIGURED'));
    expect(out.measures.map((m) => m.id)).toContain('qa_runway');
    expect(out.measures.map((m) => m.id)).not.toContain('demand_mix_items');
    for (const m of out.measures) expect(measureInvariantViolations(m), m.id).toEqual([]);
  });

  it('gates blocker category Measures with the Blocking_Signal and leaves no raw labels in results', () => {
    const input = baseInput();
    input.config = {
      ...input.config,
      blockerCategory: {
        source: { kind: 'field', fieldName: 'Synthetic blocker category' },
        categories: [{ code: 'DEPENDENCY', label: 'Dependency', match: ['Dependency'] }],
      },
      demandClassification: [{ demandClass: 'PLANNED', match: { labels: ['secret-label-value'] } }],
    };
    input.items = input.items.map((i) => ({
      ...i,
      classificationInputs: { labels: ['secret-label-value'], components: [], priority: 'Synthetic priority' },
    }));
    const out = evaluateEvidence(input);
    expect(out.measures.map((m) => m.id)).toEqual(
      expect.arrayContaining(['demand_mix_items', 'classification_coverage', 'blocked_time_by_category']),
    );
    const serialised = JSON.stringify(out);
    expect(serialised).not.toContain('secret-label-value');
    expect(serialised).not.toContain('Synthetic priority');
    if (out.blockingSignal === 'absent') {
      expect(out.measures.find((m) => m.id === 'blocked_time_by_category')?.value).toEqual(
        unknown('BLOCKING_SIGNAL_ABSENT'),
      );
    }
  });
});
