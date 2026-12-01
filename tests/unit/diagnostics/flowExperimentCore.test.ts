/**
 * Unit tests for the flow-experiment core (Milestone B, tasks 4 to 6):
 * population, outcomes, churn, WIP, flow times, Blocking_Signal, clone detection
 * and the Measure_Set_Version 2 extensions to `measures.ts`.
 *
 * Synthetic data only.
 */
import { describe, expect, it } from 'vitest';
import {
  computeItemFlowTimes,
  computeFlowTimeMeasures,
  startedInstant,
  type ItemFlowTimes,
} from '@/lib/diagnostics/core/calculator/flowTimes';
import {
  computeItemOutcome,
  computeOutcomeMeasures,
} from '@/lib/diagnostics/core/calculator/outcomes';
import { computeChurnMeasures, computeItemChurn } from '@/lib/diagnostics/core/calculator/churn';
import { computeWip, wipSeriesInstants } from '@/lib/diagnostics/core/calculator/wip';
import {
  blockingSignalAbsentIssue,
  computeBlockingSignal,
} from '@/lib/diagnostics/core/calculator/blockingSignal';
import { detectClones } from '@/lib/diagnostics/core/cloneDetection';
import {
  BREAKDOWN_OTHER_KEY,
  MEASURE_IDS,
  MEASURE_IDS_V2,
  MEASURE_SET_VERSION_1,
  MEASURE_SET_VERSION_2,
  buildMeasure,
  buildSeriesMeasure,
  composeMeasureSetV2,
  computeMeasures,
  measureInvariantViolations,
  percentile,
  quartiles,
  unknownMeasure,
  type MeasureInputs,
} from '@/lib/diagnostics/core/measures';
import {
  describePopulationRule,
  itemTypeMissingIssue,
  selectPopulation,
} from '@/lib/diagnostics/core/population';
import { isClean } from '@/lib/diagnostics/core/prohibitedTerms';
import type { Measure, WorkItem } from '@/lib/diagnostics/core/types';
import { known, unknown } from '@/lib/diagnostics/core/types';
import type { WorkingCalendar } from '@/lib/diagnostics/core/workingDays';
import {
  ALL_DAYS_UTC,
  BACKLOG,
  DAY_MS,
  HOUR_MS,
  SETS,
  makeFlowItem,
  type FlowItemSpec,
} from '../../properties/diagnostics/flowFixtures';

const THRESHOLDS = { minSampleSize: 1, minCompleteness: 0 };
// Monday 2025-01-06 00:00 UTC; the Iteration runs 2025-01-13 to 2025-01-20.
const T0 = Date.UTC(2025, 0, 6);
const START = T0 + 7 * DAY_MS;
const ASOF = START + 7 * DAY_MS;
const WINDOW = { iterationStart: START, asOf: ASOF };

function evaluate(spec: FlowItemSpec, calendar: WorkingCalendar = ALL_DAYS_UTC, backlog: readonly string[] = BACKLOG) {
  const flow = makeFlowItem(spec, WINDOW);
  const outcome = computeItemOutcome({ ...flow, sets: SETS, ...WINDOW });
  const times = computeItemFlowTimes({
    ...flow,
    sets: SETS,
    backlogStatusIds: backlog,
    calendar,
    asOf: ASOF,
    outcome,
  });
  return { flow, outcome, times };
}

const valueOf = (m: Measure | undefined): unknown => (m?.value.known ? m.value.value : m?.value);

// ---------------------------------------------------------------------------
// measures.ts extensions
// ---------------------------------------------------------------------------

describe('measures.ts: Measure_Set_Version 2 support', () => {
  it('keeps the quartile method and adds percentiles by the same interpolation', () => {
    expect(quartiles([1, 2, 3, 4, 10])).toEqual({ q1: 2, median: 3, q3: 4 });
    expect(quartiles([7])).toEqual({ q1: 7, median: 7, q3: 7 });
    // h = (5 - 1) * 0.85 = 3.4 → 4 + 0.4 * (10 - 4)
    expect(percentile([10, 1, 4, 3, 2], 0.85)).toBeCloseTo(6.4, 12);
    expect(percentile([5], 0.85)).toBe(5);
  });

  it('adds p85 to a distribution only when asked, and null for an empty sample', () => {
    const base = {
      id: 'x',
      kind: 'distribution' as const,
      unit: 'Working_Days',
      thresholds: THRESHOLDS,
    };
    const items = [1, 2, 3, 4, 10].map((n) => ({ value: known(n), qualityState: 'complete' as const }));
    expect(buildMeasure({ ...base, population: items }).percentiles).toBeUndefined();
    expect(buildMeasure({ ...base, population: items, includeP85: true }).percentiles?.p85).toBeCloseTo(6.4, 12);
    const empty = buildMeasure({ ...base, population: [], includeP85: true });
    expect(empty.percentiles).toEqual({ p85: null });
    expect(empty.value).toEqual(unknown('NO_SAMPLE'));
    expect(empty.confidence).toBe('unknown');
  });

  it('folds a breakdown over 30 keys into one other key and keeps the sum', () => {
    const population = Array.from({ length: 40 }, (_, i) => ({
      value: known(1),
      qualityState: 'complete' as const,
      key: `K${String(i).padStart(2, '0')}`,
    }));
    const m = buildMeasure({ id: 'x', kind: 'count', unit: 'Work_Items', population, thresholds: THRESHOLDS, breakdown: true });
    expect(m.breakdown).toHaveLength(30);
    expect(m.breakdown?.find((e) => e.key === BREAKDOWN_OTHER_KEY)?.value).toBe(11);
    expect(measureInvariantViolations(m)).toEqual([]);
  });

  it('builds a series whose value is the last point and caps it at 62 points', () => {
    const points = Array.from({ length: 70 }, (_, i) => ({
      at: { utcMs: i, sourceOffset: '+00:00' },
      value: i,
    }));
    const m = buildSeriesMeasure({
      id: 'wip_series',
      unit: 'Work_Items',
      points,
      samplePopulationSize: 4,
      excludedUnknown: 1,
      thresholds: THRESHOLDS,
    });
    expect(m.series).toHaveLength(62);
    expect(m.series?.[0]?.value).toBe(8);
    expect(valueOf(m)).toBe(69);
    expect(m.sampleSize).toBe(3);
    expect(measureInvariantViolations(m)).toEqual([]);
  });

  it('builds an unknown Measure that still satisfies the population partition', () => {
    const m = unknownMeasure({
      id: 'x',
      kind: 'count',
      unit: 'Work_Items',
      reason: 'BACKLOG_NOT_CONFIGURED',
      samplePopulationSize: 5,
    });
    expect(m.value).toEqual({ known: false, reason: 'BACKLOG_NOT_CONFIGURED' });
    expect(m.confidence).toBe('unknown');
    expect(m.sampleSize + m.excludedUnknown).toBe(5);
    expect(measureInvariantViolations(m)).toEqual([]);
  });

  it('reports violated invariants', () => {
    const good = buildMeasure({
      id: 'x',
      kind: 'count',
      unit: 'Work_Items',
      population: [{ value: known(2), qualityState: 'complete', key: 'A' }],
      thresholds: THRESHOLDS,
      breakdown: true,
    });
    expect(measureInvariantViolations(good)).toEqual([]);
    expect(measureInvariantViolations({ ...good, breakdown: [{ key: 'A', value: 5 }] })).toContain('breakdown-sum');
    expect(measureInvariantViolations({ ...good, sampleSize: 0 })).toEqual(
      expect.arrayContaining(['population-partition', 'zero-sample']),
    );
  });

  it('leaves Version 1 as is and drops completion_count from Version 2', () => {
    const empty = new Map();
    const inputs: MeasureInputs = {
      population: [],
      minSampleSize: 5,
      minCompleteness: 0.9,
      carryOver: empty,
      rework: empty,
      neverStarted: empty,
      blocking: empty,
      ageingWip: empty,
      testingWait: empty,
      completion: empty,
      statusAge: empty,
      statusAgePopulation: [],
      timeInTesting: empty,
      timeInTestingPopulation: [],
    };
    const v1 = computeMeasures(inputs);
    const v1Explicit = computeMeasures(inputs, MEASURE_SET_VERSION_1);
    const v2 = computeMeasures(inputs, MEASURE_SET_VERSION_2);
    expect(v1Explicit).toEqual(v1);
    expect(v1.map((m) => m.id)).toContain(MEASURE_IDS.completionCount);
    expect(v1).toHaveLength(10);
    expect(v2.map((m) => m.id)).not.toContain(MEASURE_IDS.completionCount);
    expect(v2).toHaveLength(9);
  });

  it('composes the Version 2 set in a fixed order', () => {
    const mk = (id: string): Measure =>
      unknownMeasure({ id, kind: 'count', unit: 'Work_Items', reason: 'NO_SAMPLE', samplePopulationSize: 0 });
    const composed = composeMeasureSetV2(
      [mk(MEASURE_IDS.carryOverRate), mk(MEASURE_IDS.completionCount)],
      [mk(MEASURE_IDS_V2.leadTime), mk(MEASURE_IDS_V2.doneCount), mk('some_later_measure')],
    );
    expect(composed.map((m) => m.id)).toEqual([
      MEASURE_IDS.carryOverRate,
      MEASURE_IDS_V2.doneCount,
      MEASURE_IDS_V2.leadTime,
      'some_later_measure',
    ]);
  });
});

// ---------------------------------------------------------------------------
// population.ts
// ---------------------------------------------------------------------------

const workItem = (id: string, type: string, isClone?: boolean): WorkItem => ({
  sourceId: id,
  key: `TST-${id}`,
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
});

describe('population.ts', () => {
  const members = [
    workItem('1', 'Story'),
    workItem('2', 'Bug'),
    workItem('3', 'Epic'),
    workItem('4', ''),
    workItem('5', 'Story', true),
  ];

  it('includes every member when no type rule is set', () => {
    const res = selectPopulation(members, {});
    expect(res.size).toBe(5);
    expect(res.itemTypeMissing).toBe(0);
  });

  it('restricts to delivery types, excludes listed types and counts missing types', () => {
    const res = selectPopulation(members, { deliveryItemTypes: ['Story', 'Bug'], excludedItemTypes: ['Bug'] });
    expect(res.population.map((m) => m.sourceId)).toEqual(['1', '5']);
    expect(res).toMatchObject({ size: 2, excludedByType: 3, excludedAsClone: 0, itemTypeMissing: 1 });
  });

  it('leaves clones in unless excludeClonedItems is set', () => {
    expect(selectPopulation(members, { deliveryItemTypes: ['Story'] }).size).toBe(2);
    const res = selectPopulation(members, { deliveryItemTypes: ['Story'], excludeClonedItems: true });
    expect(res).toMatchObject({ size: 1, excludedAsClone: 1, excludedByType: 3 });
  });

  it('matches type names case-sensitively', () => {
    expect(selectPopulation([workItem('1', 'story')], { deliveryItemTypes: ['Story'] }).size).toBe(0);
  });

  it('reports ITEM_TYPE_MISSING only when there are such items', () => {
    expect(itemTypeMissingIssue(0, 5)).toBeNull();
    expect(itemTypeMissingIssue(2, 5)).toMatchObject({
      code: 'ITEM_TYPE_MISSING',
      severity: 'warning',
      affectedItemCount: 2,
    });
  });

  it('describes the rule in words', () => {
    expect(describePopulationRule({})).toBe('Counts items of every type.');
    expect(
      describePopulationRule({ deliveryItemTypes: ['Story'], excludedItemTypes: ['Epic'], excludeClonedItems: true }),
    ).toBe('Counts items of type Story except type Epic and leaves out cloned items.');
  });
});

// ---------------------------------------------------------------------------
// outcomes.ts and churn.ts
// ---------------------------------------------------------------------------

describe('outcomes.ts', () => {
  it('separates Done from Cancelled and ignores items already terminal at the start', () => {
    const doneLater = evaluate({
      id: 'A',
      createdAt: START - 5 * DAY_MS,
      initialStatus: 'ip',
      memberFromCreation: true,
      changes: [{ at: START + DAY_MS, to: 'dn' }],
    });
    const cancelledLater = evaluate({
      id: 'B',
      createdAt: START - 5 * DAY_MS,
      initialStatus: 'ip',
      memberFromCreation: true,
      changes: [{ at: START + DAY_MS, to: 'cx' }],
    });
    const doneAtStart = evaluate({
      id: 'C',
      createdAt: START - 5 * DAY_MS,
      initialStatus: 'ip',
      memberFromCreation: true,
      changes: [{ at: START - DAY_MS, to: 'dn' }],
    });
    const doneThenClosed = evaluate({
      id: 'D',
      createdAt: START - 5 * DAY_MS,
      initialStatus: 'ip',
      memberFromCreation: true,
      changes: [
        { at: START - DAY_MS, to: 'dn' },
        { at: START + DAY_MS, to: 'cl' },
      ],
    });
    expect(doneLater.outcome).toMatchObject({ done: known(true), cancelled: known(false), committed: known(true) });
    expect(doneLater.outcome.doneAt).toBe(START + DAY_MS);
    expect(cancelledLater.outcome).toMatchObject({ done: known(false), cancelled: known(true) });
    expect(doneAtStart.outcome).toMatchObject({ done: known(false), cancelled: known(false) });
    // Done to Closed is a move within terminal statuses, not a new entry.
    expect(doneThenClosed.outcome).toMatchObject({ done: known(false), cancelled: known(false) });
  });

  it('treats an item created already Done after the start as Done', () => {
    const { outcome } = evaluate({
      id: 'A',
      createdAt: START + DAY_MS,
      initialStatus: 'dn',
      memberFromCreation: true,
    });
    expect(outcome.done).toEqual(known(true));
    expect(outcome.committed).toEqual(known(false));
    expect(outcome.doneAt).toBe(START + DAY_MS);
  });

  it('counts a removed commitment in the denominator only, and an added item as done but not committed', () => {
    const rows = [
      // committed and done
      {
        id: 'A',
        spec: { id: 'A', type: 'Story', createdAt: START - 3 * DAY_MS, initialStatus: 'ip', memberFromCreation: true, changes: [{ at: START + 2 * DAY_MS, to: 'dn' }] },
      },
      // committed, removed mid-Iteration, then done elsewhere: not Done in this Iteration
      {
        id: 'B',
        spec: {
          id: 'B',
          type: 'Bug',
          createdAt: START - 3 * DAY_MS,
          initialStatus: 'ip',
          memberFromCreation: true,
          ops: [{ at: START + DAY_MS, kind: 'remove' as const }],
          changes: [{ at: START + 2 * DAY_MS, to: 'dn' }],
        },
      },
      // added after the start, done
      {
        id: 'C',
        spec: {
          id: 'C',
          type: 'Story',
          createdAt: START - 3 * DAY_MS,
          initialStatus: 'ip',
          ops: [{ at: START + DAY_MS, kind: 'add' as const }],
          changes: [{ at: START + 3 * DAY_MS, to: 'dn' }],
        },
      },
      // committed, cancelled
      {
        id: 'D',
        spec: { id: 'D', type: 'Story', createdAt: START - 3 * DAY_MS, initialStatus: 'ip', memberFromCreation: true, changes: [{ at: START + 3 * DAY_MS, to: 'cx' }] },
      },
    ];
    const items = rows.map((r) => {
      const flow = makeFlowItem(r.spec, WINDOW);
      return {
        sourceId: r.id,
        type: r.spec.type,
        outcome: computeItemOutcome({ ...flow, sets: SETS, ...WINDOW }),
        churn: computeItemChurn(flow.membership),
      };
    });
    const byId = new Map(computeOutcomeMeasures(items, THRESHOLDS).map((m) => [m.id, m]));
    expect(valueOf(byId.get(MEASURE_IDS_V2.committedCount))).toBe(3); // A, B, D
    expect(valueOf(byId.get(MEASURE_IDS_V2.doneCount))).toBe(2); // A, C
    expect(valueOf(byId.get(MEASURE_IDS_V2.cancelledCount))).toBe(1); // D
    const rate = byId.get(MEASURE_IDS_V2.commitmentCompletionRate);
    expect(rate?.numerator).toEqual(known(1));
    expect(rate?.denominator).toEqual(known(3));
    expect(byId.get(MEASURE_IDS_V2.doneCount)?.breakdown).toEqual([{ key: 'Story', value: 2 }]);

    const churn = new Map(
      computeChurnMeasures(items.map((i) => ({ sourceId: i.sourceId, churn: i.churn })), THRESHOLDS).map((m) => [m.id, m]),
    );
    expect(valueOf(churn.get(MEASURE_IDS_V2.scopeAddedCount))).toBe(1); // C
    expect(valueOf(churn.get(MEASURE_IDS_V2.scopeRemovedCount))).toBe(1); // B
    expect(churn.get(MEASURE_IDS_V2.scopeAddedShare)?.denominator).toEqual(known(4));
    // Cancelled item D is not a removal (R4.4).
    expect(items[3]?.churn.removedBeforeAsOf).toEqual(known(false));
  });

  it('is unknown without Full_History', () => {
    const { outcome } = evaluate({
      id: 'A',
      createdAt: START - DAY_MS,
      initialStatus: 'ip',
      memberFromCreation: true,
      historyState: 'partial',
    });
    expect(outcome.done.known).toBe(false);
    expect(outcome.committed.known).toBe(false);
    expect(outcome.cancelled.known).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// flowTimes.ts: the started clock
// ---------------------------------------------------------------------------

describe('flowTimes.ts: the started clock', () => {
  it('starts at creation when the item is created outside the Backlog', () => {
    const created = START - 2 * DAY_MS;
    const { times } = evaluate({ id: 'A', createdAt: created, initialStatus: 'ip', memberFromCreation: true });
    expect(times.startedAt).toEqual(known(created));
    expect(times.age).toEqual(known(9)); // created Sat 2025-01-11 to asOf Mon 2025-01-20, all days counted
  });

  it('keeps the first start after a return to the Backlog and a restart', () => {
    const t1 = START + DAY_MS;
    const { times, outcome } = evaluate({
      id: 'A',
      createdAt: START - 2 * DAY_MS,
      initialStatus: 'bk',
      memberFromCreation: true,
      changes: [
        { at: t1, to: 'ip' },
        { at: START + 2 * DAY_MS, to: 'bk' },
        { at: START + 3 * DAY_MS, to: 'ip' },
        { at: START + 5 * DAY_MS, to: 'dn' },
      ],
    });
    expect(times.startedAt).toEqual(known(t1));
    expect(outcome.done).toEqual(known(true));
    expect(times.cycleTime).toEqual(known(4)); // t1 to the Done entry, including the time back in the Backlog
    expect(times.leadTime).toEqual(known(7));
    expect(times.age).toBeNull();
  });

  it('leaves an item that is back in the Backlog at the As_Of_Time out of the age sample and WIP', () => {
    const spec: FlowItemSpec = {
      id: 'A',
      createdAt: START - 2 * DAY_MS,
      initialStatus: 'bk',
      memberFromCreation: true,
      changes: [
        { at: START + DAY_MS, to: 'ip' },
        { at: START + 2 * DAY_MS, to: 'bk' },
      ],
    };
    const { times, flow } = evaluate(spec);
    expect(times.startedAt).toEqual(known(START + DAY_MS));
    expect(times.age).toBeNull();
    const { wipCount } = computeWip({
      items: [flow],
      sets: SETS,
      backlogStatusIds: BACKLOG,
      calendar: ALL_DAYS_UTC,
      ...WINDOW,
      thresholds: THRESHOLDS,
    });
    expect(valueOf(wipCount)).toBe(0);
  });

  it('counts an item waiting in a ready or dependency status as started and in WIP', () => {
    const spec: FlowItemSpec = {
      id: 'A',
      createdAt: START - 2 * DAY_MS,
      initialStatus: 'bk',
      memberFromCreation: true,
      changes: [{ at: START + DAY_MS, to: 'rd' }],
    };
    const { times, flow } = evaluate(spec);
    expect(times.age).toEqual(known(6));
    const { wipCount } = computeWip({
      items: [flow],
      sets: SETS,
      backlogStatusIds: BACKLOG,
      calendar: ALL_DAYS_UTC,
      ...WINDOW,
      thresholds: THRESHOLDS,
    });
    expect(valueOf(wipCount)).toBe(1);
    expect(wipCount.breakdown).toEqual([{ key: 'not_started', value: 1 }]);
  });

  it('includes blocked time in the cycle time', () => {
    const { times } = evaluate({
      id: 'A',
      createdAt: START - DAY_MS,
      initialStatus: 'bk',
      memberFromCreation: true,
      changes: [
        { at: START, to: 'ip' },
        { at: START + DAY_MS, to: 'bl' },
        { at: START + 4 * DAY_MS, to: 'ip' },
        { at: START + 5 * DAY_MS, to: 'dn' },
      ],
    });
    expect(times.cycleTime).toEqual(known(5));
  });

  it('counts a reopened item in the age sample and not in cycle time', () => {
    const { times, outcome } = evaluate({
      id: 'A',
      createdAt: START - DAY_MS,
      initialStatus: 'ip',
      memberFromCreation: true,
      changes: [
        { at: START + DAY_MS, to: 'dn' },
        { at: START + 2 * DAY_MS, to: 'ip' },
      ],
    });
    expect(outcome.done).toEqual(known(false));
    expect(times.cycleTime).toBeNull();
    expect(times.age?.known).toBe(true);
  });

  it('never lets cycle time exceed lead time when a change is stamped before creation', () => {
    const created = START;
    const { times } = evaluate({
      id: 'A',
      createdAt: created,
      initialStatus: 'bk',
      memberFromCreation: true,
      changes: [
        { at: created - DAY_MS, to: 'ip' },
        { at: created + 2 * DAY_MS, to: 'dn' },
      ],
    });
    expect(times.startedAt).toEqual(known(created));
    const cycle = times.cycleTime?.known ? times.cycleTime.value : NaN;
    const lead = times.leadTime?.known ? times.leadTime.value : NaN;
    expect(cycle).toBeLessThanOrEqual(lead);
  });

  it('computes started instants with a pure helper', () => {
    const tl = { initialStatus: 'bk', changes: [{ at: 10, to: 'ip' }, { at: 20, to: 'dn' }] };
    expect(startedInstant(tl, new Set(['bk']), 5, 100)).toBe(10);
    expect(startedInstant(tl, new Set(['bk']), 5, 9)).toBeNull();
    expect(startedInstant({ initialStatus: 'ip', changes: [] }, new Set(['bk']), 5, 100)).toBe(5);
  });

  it('gives unknown age and cycle time, but a real lead time, when backlogStatusIds is empty', () => {
    const spec: FlowItemSpec = {
      id: 'A',
      createdAt: START - DAY_MS,
      initialStatus: 'ip',
      memberFromCreation: true,
      changes: [{ at: START + 2 * DAY_MS, to: 'dn' }],
    };
    const { times } = evaluate(spec, ALL_DAYS_UTC, []);
    expect(times.startedAt).toEqual(unknown('BACKLOG_NOT_CONFIGURED'));
    expect(times.age).toEqual(unknown('BACKLOG_NOT_CONFIGURED'));
    expect(times.cycleTime).toEqual(unknown('BACKLOG_NOT_CONFIGURED'));
    expect(times.leadTime).toEqual(known(3));

    const measures = computeFlowTimeMeasures([{ sourceId: 'A', times }], {
      backlogConfigured: false,
      thresholds: THRESHOLDS,
    });
    const byId = new Map(measures.map((m) => [m.id, m]));
    expect(byId.get(MEASURE_IDS_V2.itemAge)?.value).toEqual(unknown('BACKLOG_NOT_CONFIGURED'));
    expect(byId.get(MEASURE_IDS_V2.cycleTime)?.value).toEqual(unknown('BACKLOG_NOT_CONFIGURED'));
    expect(byId.get(MEASURE_IDS_V2.leadTime)?.value.known).toBe(true);
    expect(byId.get(MEASURE_IDS_V2.leadTime)?.percentiles?.p85).toBe(3);
  });

  it('reports quartiles and p85 on the distributions', () => {
    const mk = (n: number): ItemFlowTimes => ({
      startedAt: known(0),
      age: null,
      cycleTime: known(n),
      leadTime: known(n + 1),
    });
    const [, cycle] = computeFlowTimeMeasures(
      [1, 2, 3, 4, 10].map((n, i) => ({ sourceId: `W-${i}`, times: mk(n) })),
      { backlogConfigured: true, thresholds: THRESHOLDS },
    );
    expect(cycle?.value).toEqual(known({ q1: 2, median: 3, q3: 4 }));
    expect(cycle?.percentiles?.p85).toBeCloseTo(6.4, 12);
    expect(cycle?.sampleSize).toBe(5);
  });
});

// ---------------------------------------------------------------------------
// wip.ts
// ---------------------------------------------------------------------------

describe('wip.ts', () => {
  const LONDON: WorkingCalendar = { tz: 'Europe/London', workingWeekdays: [1, 2, 3, 4, 5, 6, 7], holidays: [] };

  it('records unknown BACKLOG_NOT_CONFIGURED, with no Stage-based fallback, when the set is empty', () => {
    const flow = makeFlowItem(
      { id: 'A', createdAt: START - DAY_MS, initialStatus: 'ip', memberFromCreation: true },
      WINDOW,
    );
    for (const backlogStatusIds of [[], undefined]) {
      const res = computeWip({
        items: [flow],
        sets: SETS,
        backlogStatusIds,
        calendar: ALL_DAYS_UTC,
        ...WINDOW,
        thresholds: THRESHOLDS,
      });
      expect(res.wipCount.value).toEqual(unknown('BACKLOG_NOT_CONFIGURED'));
      expect(res.wipSeries.value).toEqual(unknown('BACKLOG_NOT_CONFIGURED'));
      expect(res.wipCount.confidence).toBe('unknown');
      expect(res.wipSeries.series).toBeUndefined();
      expect(res.issues).toEqual([]);
    }
  });

  it('builds one point per Working_Day boundary across a DST change', () => {
    const start = Date.UTC(2025, 2, 28, 9, 0); // Fri 28 March, London on GMT
    const asOf = Date.UTC(2025, 3, 1, 12, 0); // Tue 1 April, London on BST
    const instants = wipSeriesInstants(start, asOf, LONDON);
    expect(instants?.map((i) => new Date(i).toISOString())).toEqual([
      '2025-03-29T00:00:00.000Z',
      '2025-03-30T00:00:00.000Z',
      '2025-03-30T23:00:00.000Z',
      '2025-03-31T23:00:00.000Z',
      '2025-04-01T12:00:00.000Z',
    ]);

    const flow = makeFlowItem(
      {
        id: 'A',
        createdAt: start - DAY_MS,
        initialStatus: 'bk',
        memberFromCreation: true,
        changes: [{ at: Date.UTC(2025, 2, 30, 12, 0), to: 'ip' }],
      },
      { iterationStart: start, asOf },
    );
    const { wipCount, wipSeries } = computeWip({
      items: [flow],
      sets: SETS,
      backlogStatusIds: BACKLOG,
      calendar: LONDON,
      iterationStart: start,
      asOf,
      thresholds: THRESHOLDS,
    });
    expect(wipSeries.series?.map((p) => p.value)).toEqual([0, 0, 1, 1, 1]);
    expect(wipSeries.series?.map((p) => p.at.sourceOffset)).toEqual([
      '+00:00',
      '+00:00',
      '+01:00',
      '+01:00',
      '+01:00',
    ]);
    expect(valueOf(wipSeries)).toBe(valueOf(wipCount));
  });

  it('skips non-working days but always ends at the As_Of_Time', () => {
    // Iteration Mon 13 Jan to Mon 20 Jan 00:00 UTC, Monday to Friday only.
    const calendar: WorkingCalendar = { tz: 'UTC', workingWeekdays: [1, 2, 3, 4, 5], holidays: [] };
    const instants = wipSeriesInstants(START, ASOF, calendar) ?? [];
    expect(instants).toHaveLength(6); // ends of Mon..Fri (Tue..Sat midnight) are 5, plus the As_Of_Time
    expect(instants[instants.length - 1]).toBe(ASOF);
  });

  it('returns unknown for the series when the working calendar is unusable', () => {
    const flow = makeFlowItem({ id: 'A', createdAt: START - DAY_MS, initialStatus: 'ip', memberFromCreation: true }, WINDOW);
    const res = computeWip({
      items: [flow],
      sets: SETS,
      backlogStatusIds: BACKLOG,
      calendar: { tz: 'UTC', workingWeekdays: [], holidays: [] },
      ...WINDOW,
      thresholds: THRESHOLDS,
    });
    expect(res.wipSeries.value).toEqual(unknown('WORKING_CALENDAR_INVALID'));
    expect(valueOf(res.wipCount)).toBe(1);
  });

  it('excludes items without Full_History from every point and counts them as unknown', () => {
    const flows = [
      makeFlowItem({ id: 'A', createdAt: START - DAY_MS, initialStatus: 'ip', memberFromCreation: true }, WINDOW),
      makeFlowItem(
        { id: 'B', createdAt: START - DAY_MS, initialStatus: 'ip', memberFromCreation: true, historyState: 'partial' },
        WINDOW,
      ),
    ];
    const { wipCount, wipSeries } = computeWip({
      items: flows,
      sets: SETS,
      backlogStatusIds: BACKLOG,
      calendar: ALL_DAYS_UTC,
      ...WINDOW,
      thresholds: THRESHOLDS,
    });
    expect(valueOf(wipCount)).toBe(1);
    expect(wipCount.excludedUnknown).toBe(1);
    expect(wipSeries.excludedUnknown).toBe(1);
    expect(wipSeries.series?.every((p) => p.value <= 1)).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// blockingSignal.ts
// ---------------------------------------------------------------------------

describe('blockingSignal.ts', () => {
  const base = { blockedStatusIds: ['bl'], iterationStart: START, asOf: ASOF, timezone: 'UTC' } as const;
  const blockingEvent = (at: number) => ({
    id: `b-${at}`,
    workItemId: 'W-1',
    type: 'blocking_change' as const,
    at: { utcMs: at, sourceOffset: '+00:00' },
    entryId: '901',
    position: 0,
    from: null,
    to: null,
    blocked: true,
    actor: null,
  });

  it('is absent with no blocking evidence, recorded with a flag change in the window', () => {
    expect(computeBlockingSignal({ ...base, events: [] })).toBe('absent');
    expect(computeBlockingSignal({ ...base, events: [blockingEvent(START + HOUR_MS)] })).toBe('recorded');
    // Window edges are inclusive; outside the window is not evidence.
    expect(computeBlockingSignal({ ...base, events: [blockingEvent(START)] })).toBe('recorded');
    expect(computeBlockingSignal({ ...base, events: [blockingEvent(ASOF)] })).toBe('recorded');
    expect(computeBlockingSignal({ ...base, events: [blockingEvent(START - 1)] })).toBe('absent');
    expect(computeBlockingSignal({ ...base, events: [blockingEvent(ASOF + 1)] })).toBe('absent');
  });

  it('honours blockingRecordedSince in the business timezone', () => {
    expect(computeBlockingSignal({ ...base, events: [], blockingRecordedSince: '2025-01-13' })).toBe('recorded');
    expect(computeBlockingSignal({ ...base, events: [], blockingRecordedSince: '2025-01-14' })).toBe('absent');
    // 2025-01-13 23:30 UTC is already 2025-01-14 in Johannesburg.
    expect(
      computeBlockingSignal({
        ...base,
        timezone: 'Africa/Johannesburg',
        iterationStart: Date.UTC(2025, 0, 13, 23, 30),
        events: [],
        blockingRecordedSince: '2025-01-14',
      }),
    ).toBe('recorded');
  });

  it('builds the absent Quality_Issue with the approved remediation content', () => {
    const issue = blockingSignalAbsentIssue(8);
    expect(issue).toMatchObject({
      code: 'BLOCKING_SIGNAL_ABSENT',
      severity: 'warning',
      affectedCapabilities: ['BLOCKING_HISTORY'],
      affectedItemCount: 8,
    });
    expect(issue.affectedMeasures).toContain(MEASURE_IDS.blockingIncidencePer10);
    expect(issue.remediation).toMatch(/flag the item or move it to a blocked status/);
    expect(issue.remediation).toMatch(/blockingRecordedSince/);
  });
});

// ---------------------------------------------------------------------------
// cloneDetection.ts
// ---------------------------------------------------------------------------

describe('cloneDetection.ts', () => {
  const members = (clones: number, others: number, flagged = true) => [
    ...Array.from({ length: clones }, () => ({ isClone: true as const })),
    ...Array.from({ length: others }, () => (flagged ? { isClone: false as const } : {})),
  ];

  it('warns at both thresholds and not below either', () => {
    const issues = (c: number, o: number) => detectClones(members(c, o), {}).issues.map((i) => i.code);
    expect(issues(10, 2)).toEqual(['BULK_CLONED_ITEMS']); // 10 items, 83%
    expect(issues(9, 1)).toEqual([]); // below minItems
    expect(issues(10, 90)).toEqual([]); // 10%, below minShare
    expect(issues(0, 20)).toEqual([]);
  });

  it('uses the configured thresholds', () => {
    const cfg = { cloneWarning: { minItems: 2, minShare: 0.5 } };
    expect(detectClones(members(2, 2), cfg).issues).toHaveLength(1);
    expect(detectClones(members(2, 3), cfg).issues).toHaveLength(0);
  });

  it('records detection as not run when links were not retrieved', () => {
    const res = detectClones(members(0, 5, false), {});
    expect(res.performed).toBe(false);
    expect(res.issues.map((i) => i.code)).toEqual(['CLONE_DETECTION_NOT_RUN']);
    expect(detectClones(members(0, 5), {}, { linksRetrieved: false }).performed).toBe(false);
  });

  it('does not change the population unless excludeClonedItems is set', () => {
    const items = [workItem('1', 'Story', true), workItem('2', 'Story', true), workItem('3', 'Story', false)];
    expect(selectPopulation(items, {}).size).toBe(3);
    expect(selectPopulation(items, { excludeClonedItems: true }).size).toBe(1);
  });
});

// ---------------------------------------------------------------------------
// Guardrails
// ---------------------------------------------------------------------------

describe('guardrails', () => {
  it('uses no prohibited term in any Quality_Issue text the new modules produce', () => {
    const texts = [
      blockingSignalAbsentIssue(3).remediation,
      itemTypeMissingIssue(1, 3)?.remediation ?? '',
      detectClones([{ isClone: true }], { cloneWarning: { minItems: 1, minShare: 0.1 } }).issues[0]?.remediation ?? '',
      detectClones([{}], {}).issues[0]?.remediation ?? '',
      describePopulationRule({ deliveryItemTypes: ['Story'], excludeClonedItems: true }),
    ];
    const words = ['improved', 'worsened', 'better', 'worse', 'significant', 'success', 'failure', 'winner', 'loser'];
    for (const text of texts) {
      expect(text.length).toBeGreaterThan(0);
      for (const w of words) expect(text.toLowerCase()).not.toContain(w);
      expect(isClean(text)).toBe(true);
    }
  });

  it('never carries raw labels, components or priority into any result', () => {
    const marker = 'synthetic-marker-zqx';
    const item: WorkItem = {
      ...workItem('1', 'Story'),
      classificationInputs: { labels: [marker], components: [marker], priority: marker },
    };
    const sel = selectPopulation([item], { deliveryItemTypes: ['Story'] });
    const flow = makeFlowItem(
      { id: '1', createdAt: START - DAY_MS, initialStatus: 'ip', memberFromCreation: true },
      WINDOW,
    );
    const outcome = computeItemOutcome({ ...flow, sets: SETS, ...WINDOW });
    const measures = [
      ...computeOutcomeMeasures([{ sourceId: '1', type: 'Story', outcome }], THRESHOLDS),
      ...computeChurnMeasures([{ sourceId: '1', churn: computeItemChurn(flow.membership) }], THRESHOLDS),
    ];
    const { population, ...counts } = sel;
    expect(JSON.stringify({ counts, measures })).not.toContain(marker);
  });
});
