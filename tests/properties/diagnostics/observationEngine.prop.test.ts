/**
 * Properties of the Observation_Engine (tasks 8.7-8.14), driven through
 * `evaluateObservations` with synthetic per-item calculator results.
 *
 *  - Property 68: Rule applicability (R24.3)
 *  - Property 69: One Observation per match, merged by item and interval (R24.4, R24.5)
 *  - Property 70: DATA_QUALITY mirrors Quality_Issues (R24.7)
 *  - Property 71: Capability gating (R24.8, R24.9)
 *  - Property 72: Unknown inputs produce no Observation (R24.10)
 *  - Property 73: Low completeness suppresses pattern rules (R24.11)
 *  - Property 74: Observation attributes and Confidence (R24.12, R24.13)
 *  - Property 75: Observation ordering (R24.14, R24.15)
 *
 * Expectations come from an independent oracle written from the R24 text (see
 * `evaluateRule`, `expectedMatches`), not from the engine's own helpers. The
 * oracle keeps its own capability table, rank table and Confidence order.
 * All data is synthetic; no database, no network.
 */
import fc from 'fast-check';
import { describe, expect, it } from 'vitest';

import type { BlockingResult } from '@/lib/diagnostics/core/calculator/blocking';
import type { BlockingIncident } from '@/lib/diagnostics/core/intervalMerge';
import {
  evaluateObservations,
  type ObservationContext,
  type ObservationItem,
  type RuleRenderInput,
} from '@/lib/diagnostics/core/observationEngine';
import {
  ALL_CAPABILITIES,
  known,
  unknown,
  type Capability,
  type CapabilityReport,
  type Confidence,
  type Observation,
  type QualityIssue,
  type QualityState,
  type ResolvedThreshold,
  type RuleId,
  type Stage,
  type SupportLevel,
  type Tri,
  type UnknownReason,
} from '@/lib/diagnostics/core/types';

const NUM_RUNS = 200;

// ---------------------------------------------------------------------------
// Independent oracle tables (from R24.1, R24.13, R24.14)
// ---------------------------------------------------------------------------

const ORACLE_CAPS: Readonly<Record<string, readonly Capability[]>> = {
  CURRENTLY_BLOCKED: ['BLOCKING_HISTORY'],
  REPEATEDLY_BLOCKED: ['BLOCKING_HISTORY'],
  REWORK: ['STAGE_HISTORY'],
  TESTING_WAIT: ['STAGE_HISTORY'],
  AGEING_WIP: ['STAGE_HISTORY'],
  STALE_FLOW: ['STAGE_HISTORY', 'UPDATED_TIMESTAMP'],
  CARRY_OVER: ['ITERATION_HISTORY'],
  NEVER_STARTED: ['STAGE_HISTORY'],
  SCOPE_OVERLOAD: ['STAGE_HISTORY'],
};

/** Per-item rules, in the R24.14 category order. */
const ITEM_RULES = [
  'CURRENTLY_BLOCKED',
  'REPEATEDLY_BLOCKED',
  'REWORK',
  'TESTING_WAIT',
  'AGEING_WIP',
  'STALE_FLOW',
  'CARRY_OVER',
] as const;
type ItemRule = (typeof ITEM_RULES)[number];

const OPEN_ONLY_RULES: readonly RuleId[] = [
  'CURRENTLY_BLOCKED',
  'TESTING_WAIT',
  'AGEING_WIP',
  'STALE_FLOW',
  'NEVER_STARTED',
];

/** Full R24.14 order (rank = index, except the blocked band shares rank 0). */
const RULE_ORDER: readonly RuleId[] = [
  'CURRENTLY_BLOCKED',
  'REPEATEDLY_BLOCKED',
  'REWORK',
  'TESTING_WAIT',
  'AGEING_WIP',
  'STALE_FLOW',
  'CARRY_OVER',
  'NEVER_STARTED',
  'SCOPE_OVERLOAD',
  'DATA_QUALITY',
];

function rankOf(rule: RuleId): number {
  if (rule === 'REPEATEDLY_BLOCKED') return 0;
  return RULE_ORDER.indexOf(rule);
}

const CONFIDENCE_RANK: Readonly<Record<Confidence, number>> = { normal: 0, low: 1, unknown: 2 };

function lowest(values: readonly Confidence[]): Confidence {
  let worst: Confidence = 'normal';
  for (const v of values) if (CONFIDENCE_RANK[v] > CONFIDENCE_RANK[worst]) worst = v;
  return worst;
}

const QUALITY_RANK: Readonly<Record<QualityState, number>> = {
  complete: 0,
  degraded: 1,
  partial: 2,
  invalid: 3,
};

function worstQuality(values: readonly QualityState[]): QualityState {
  let worst: QualityState = 'complete';
  for (const v of values) if (QUALITY_RANK[v] > QUALITY_RANK[worst]) worst = v;
  return worst;
}

function byCodePoint(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

// ---------------------------------------------------------------------------
// Arbitraries
// ---------------------------------------------------------------------------

const UNKNOWN_REASONS: readonly UnknownReason[] = [
  'PARTIAL_HISTORY',
  'UNMAPPED_STATUS',
  'UPDATED_AFTER_AS_OF',
];

function triArb<T>(value: fc.Arbitrary<T>, unknownWeight = 1): fc.Arbitrary<Tri<T>> {
  return fc.oneof(
    { weight: 4, arbitrary: value.map((v): Tri<T> => known(v)) },
    {
      weight: unknownWeight,
      arbitrary: fc.constantFrom(...UNKNOWN_REASONS).map((r): Tri<T> => unknown<T>(r)),
    },
  );
}

const STAGES: readonly Stage[] = [
  'active',
  'active',
  'testing',
  'testing',
  'not_started',
  'blocked',
  'terminal',
  'unmapped',
];

function blockingArb(start0: number, asOf: number): fc.Arbitrary<BlockingResult> {
  const incidentArb = fc
    .record({
      atStart: fc.boolean(),
      offset: fc.integer({ min: 0, max: asOf - start0 - 2 }),
      ongoing: fc.boolean(),
      len: fc.integer({ min: 1, max: 500 }),
    })
    .map((r): BlockingIncident => {
      const start = r.atStart ? start0 : start0 + r.offset;
      const end = r.ongoing ? asOf : Math.min(asOf, start + r.len);
      return {
        start,
        end,
        durationMs: end - start,
        sources: ['blocked_status'],
        ongoing: r.ongoing,
        unclippedStart: start,
        startedBeforeWindow: false,
      };
    });
  const knownArb = fc
    .record({
      incidents: fc.array(incidentArb, { maxLength: 3 }),
      confidence: fc.constantFrom<Confidence>('normal', 'normal', 'low', 'unknown'),
    })
    .map(
      ({ incidents, confidence }): BlockingResult => ({
        incidents: known(incidents),
        incidentCount: known(incidents.length),
        totalDurationMs: known(incidents.reduce((s, i) => s + i.durationMs, 0)),
        currentlyBlocked: known(incidents.some((i) => i.ongoing)),
        confidence,
        missingSource: null,
      }),
    );
  const unknownBlocking: BlockingResult = {
    incidents: unknown('PARTIAL_HISTORY'),
    incidentCount: unknown('PARTIAL_HISTORY'),
    totalDurationMs: unknown('PARTIAL_HISTORY'),
    currentlyBlocked: unknown('PARTIAL_HISTORY'),
    confidence: 'unknown',
    missingSource: null,
  };
  return fc.oneof(
    { weight: 5, arbitrary: knownArb },
    { weight: 1, arbitrary: fc.constant(unknownBlocking) },
  );
}

function reworkArb(sourceId: string): fc.Arbitrary<ObservationItem['rework']> {
  const transitions = (n: number): ObservationItem['rework']['transitions'] =>
    Array.from({ length: n }, (_, k) => ({ flowEventId: `${sourceId}-fe${k}`, kind: 'backward' as const }));
  return fc.oneof(
    fc.integer({ min: 0, max: 3 }).map((n) => ({
      count: known(n),
      lowerBound: n,
      hasRework: known(n > 0),
      transitions: transitions(n),
    })),
    fc.integer({ min: 0, max: 2 }).map((n) => ({
      count: unknown<number>('UNMAPPED_STATUS'),
      lowerBound: n,
      hasRework: n > 0 ? known(true) : unknown<boolean>('UNMAPPED_STATUS'),
      transitions: transitions(n),
    })),
  );
}

function staleFlowArb(): fc.Arbitrary<ObservationItem['staleFlow']> {
  const days = fc.integer({ min: 0, max: 10 });
  return fc
    .record({
      age: triArb(days),
      sampled: fc.boolean(),
      update: triArb(days),
      flow: triArb(days),
    })
    .map((r) => ({
      statusId: known('status-1'),
      statusAgeWorkingDays: r.age,
      daysSinceLastUpdate: r.sampled ? r.update : null,
      daysSinceLastFlowEvent: r.sampled ? r.flow : null,
    }));
}

function itemArb(sourceId: string, start0: number, asOf: number): fc.Arbitrary<ObservationItem> {
  return fc
    .record({
      historyState: fc.constantFrom<'full' | 'partial'>('full', 'full', 'partial'),
      qualityState: fc.constantFrom<QualityState>('complete', 'complete', 'degraded', 'partial', 'invalid'),
      hasLink: fc.boolean(),
      asOfStage: triArb(fc.constantFrom(...STAGES)),
      inIterationAtAsOf: fc.constantFrom(true, true, true, false),
      terminalOrCancelledAtAsOf: fc.constantFrom(false, false, true),
      blocking: blockingArb(start0, asOf),
      rework: reworkArb(sourceId),
      staleFlow: staleFlowArb(),
      carry: triArb(fc.boolean()),
      carryCount: fc.integer({ min: 1, max: 4 }),
      carryPartial: fc.boolean(),
      neverStarted: triArb(fc.boolean()),
    })
    .map(
      (r): ObservationItem => ({
        sourceId,
        key: `KEY-${sourceId}`,
        sourceLink: r.hasLink ? `https://source.example/${sourceId}` : null,
        historyState: r.historyState,
        qualityState: r.qualityState,
        asOfStage: r.asOfStage,
        inIterationAtAsOf: r.inIterationAtAsOf,
        terminalOrCancelledAtAsOf: r.terminalOrCancelledAtAsOf,
        blocking: r.blocking,
        rework: r.rework,
        staleFlow: r.staleFlow,
        carryOver: r.carry.known && r.carry.value
          ? { value: r.carry, count: r.carryCount, ...(r.carryPartial ? { countQuality: 'partial' as const } : {}) }
          : { value: r.carry },
        neverStarted: { neverStarted: r.neverStarted, evaluatedAt: asOf, removedBeforeAsOf: false },
      }),
    );
}

function thresholdsArb(): fc.Arbitrary<ResolvedThreshold[]> {
  const make = (
    ruleId: RuleId,
    value: number,
    unit: ResolvedThreshold['unit'],
  ): ResolvedThreshold => ({
    ruleId,
    value,
    unit,
    source: 'fixed',
    configuredSource: 'fixed',
    params: {},
    sampleSize: null,
    iterationIds: [],
    snapshotIds: [],
  });
  return fc
    .record({
      rb: fc.integer({ min: 0, max: 3 }),
      tw: fc.integer({ min: 0, max: 8 }),
      aw: fc.integer({ min: 0, max: 8 }),
      sf: fc.integer({ min: 0, max: 8 }),
      so: fc.constantFrom(0, 0.25, 0.5, 0.75),
    })
    .map((r) => [
      make('REPEATEDLY_BLOCKED', r.rb, 'incidents'),
      make('TESTING_WAIT', r.tw, 'working_days'),
      make('AGEING_WIP', r.aw, 'working_days'),
      make('STALE_FLOW', r.sf, 'working_days'),
      make('SCOPE_OVERLOAD', r.so, 'ratio'),
    ]);
}

const levelArb: fc.Arbitrary<SupportLevel> = fc.constantFrom(
  'supported',
  'supported',
  'supported',
  'supported',
  'partial',
  'unsupported',
);

const capabilityReportArb: fc.Arbitrary<CapabilityReport> = fc
  .tuple(...ALL_CAPABILITIES.map(() => levelArb))
  .map((levels) => ({
    entries: ALL_CAPABILITIES.map((capability, i) => ({
      capability,
      level: levels[i] ?? 'supported',
    })),
  }));

const allSupported: CapabilityReport = {
  entries: ALL_CAPABILITIES.map((capability) => ({ capability, level: 'supported' as const })),
};

const issuesArb: fc.Arbitrary<QualityIssue[]> = fc
  .array(
    fc.record({
      severity: fc.constantFrom<QualityIssue['severity']>('error', 'warning'),
      caps: fc.subarray([...ALL_CAPABILITIES]),
      count: fc.integer({ min: 0, max: 9 }),
    }),
    { maxLength: 3 },
  )
  .map((rows) =>
    rows.map((r, i): QualityIssue => ({
      code: `ISSUE_${i}`,
      severity: r.severity,
      affectedCapabilities: r.caps,
      affectedMeasures: [],
      affectedItemCount: r.count,
      remediation: `Remediation text ${i}`,
    })),
  );

const RULE_VERSIONS: Partial<Record<RuleId, string>> = Object.fromEntries(
  RULE_ORDER.map((r, i) => [r, `1.0.${i}`]),
);

/** Fixed, clean text per rule: the engine must carry it through untouched. */
function testRenderer(input: RuleRenderInput): string {
  return `Rendered ${input.rule}.`;
}

type CompletenessMode = 'ok' | 'low' | 'any' | 'boundary';

interface ContextOptions {
  capabilities?: fc.Arbitrary<CapabilityReport>;
  completeness?: CompletenessMode;
  maxItems?: number;
  /** Add one Quality_Issue naming each partial capability (R24.9 needs it to exist). */
  namePartialCapabilities?: boolean;
}

function completenessArb(mode: CompletenessMode): fc.Arbitrary<{ ratio: number; min: number }> {
  const min = fc.constantFrom(0, 0.5, 0.9);
  switch (mode) {
    case 'ok':
      return min.chain((m) =>
        fc.constantFrom(1, 0.95, 0.5, 0.9, 0).filter((r) => r >= m).map((ratio) => ({ ratio, min: m })),
      );
    case 'low':
      return fc.constantFrom(0.5, 0.9, 0.9999).chain((m) =>
        fc.double({ min: 0, max: m, noNaN: true }).filter((r) => r < m).map((ratio) => ({ ratio, min: m })),
      );
    case 'boundary':
      return min.map((m) => ({ ratio: m, min: m }));
    case 'any':
      return fc.oneof(completenessArb('ok'), completenessArb('low'), completenessArb('boundary'));
  }
}

function contextArb(options: ContextOptions = {}): fc.Arbitrary<ObservationContext> {
  const { capabilities = capabilityReportArb, completeness = 'ok', maxItems = 6, namePartialCapabilities = true } =
    options;
  return fc
    .record({
      iterationStart: fc.integer({ min: 0, max: 1000 }),
      span: fc.integer({ min: 200, max: 5000 }),
      ids: fc.uniqueArray(fc.integer({ min: 0, max: 120 }), { maxLength: maxItems }),
    })
    .chain(({ iterationStart, span, ids }) => {
      const asOf = iterationStart + span;
      // Numeric suffixes without padding make "S10" < "S2": code-point order matters.
      const itemsArb = fc.tuple(...ids.map((n) => itemArb(`S${n}`, iterationStart, asOf)));
      return fc
        .record({
          items: itemsArb,
          thresholds: thresholdsArb(),
          capabilities,
          completeness: completenessArb(completeness),
          issues: issuesArb,
          scopeOverloadEnabled: fc.boolean(),
        })
        .map((r): ObservationContext => {
          const named: QualityIssue[] = namePartialCapabilities
            ? r.capabilities.entries
                .filter((e) => e.level === 'partial')
                .map((e) => ({
                  code: `MISSING_${e.capability}`,
                  severity: 'warning' as const,
                  affectedCapabilities: [e.capability],
                  affectedMeasures: [],
                  affectedItemCount: 1,
                  remediation: `Enable ${e.capability}`,
                }))
            : [];
          return {
            items: r.items,
            asOf,
            iterationStart,
            thresholds: r.thresholds,
            capabilities: r.capabilities,
            completenessRatio: r.completeness.ratio,
            minCompleteness: r.completeness.min,
            qualityIssues: [...r.issues, ...named],
            scopeOverloadEnabled: r.scopeOverloadEnabled,
            ruleVersions: RULE_VERSIONS,
            renderText: testRenderer,
          };
        });
    });
}

// ---------------------------------------------------------------------------
// Oracle
// ---------------------------------------------------------------------------

function levelOf(ctx: ObservationContext, cap: Capability): SupportLevel {
  return ctx.capabilities.entries.find((e) => e.capability === cap)?.level ?? 'supported';
}

/** Worst support across a rule's capabilities. */
function supportOf(ctx: ObservationContext, rule: RuleId): SupportLevel {
  const caps = ORACLE_CAPS[rule] ?? [];
  const levels = caps.map((c) => levelOf(ctx, c));
  if (levels.includes('unsupported')) return 'unsupported';
  if (levels.includes('partial')) return 'partial';
  return 'supported';
}

function thresholdOf(ctx: ObservationContext, rule: RuleId): ResolvedThreshold | undefined {
  return ctx.thresholds.find((t) => t.ruleId === rule);
}

function isOpen(item: ObservationItem): boolean {
  return item.inIterationAtAsOf && !item.terminalOrCancelledAtAsOf;
}

function isLowCompleteness(ctx: ObservationContext): boolean {
  return ctx.completenessRatio < ctx.minCompleteness;
}

type Outcome =
  | { kind: 'na' }
  | { kind: 'gated' }
  | { kind: 'nomatch' }
  | { kind: 'unknown' }
  | { kind: 'match'; start: number; end: number };

/** What R24.1/R24.3/R24.8/R24.10 say a per-item rule does for one item. */
function evaluateRule(ctx: ObservationContext, item: ObservationItem, rule: ItemRule): Outcome {
  if (OPEN_ONLY_RULES.includes(rule) && !isOpen(item)) return { kind: 'na' };
  if (supportOf(ctx, rule) === 'unsupported') return { kind: 'gated' };
  const thr = thresholdOf(ctx, rule)?.value;
  const window = { start: ctx.iterationStart, end: ctx.asOf };

  switch (rule) {
    case 'CURRENTLY_BLOCKED': {
      const blocked = item.blocking.currentlyBlocked;
      if (!blocked.known) return { kind: 'unknown' };
      if (!blocked.value) return { kind: 'nomatch' };
      const incidents = item.blocking.incidents.known ? item.blocking.incidents.value : [];
      const starts = incidents.filter((i) => i.ongoing).map((i) => i.start);
      return { kind: 'match', start: Math.min(...starts), end: ctx.asOf };
    }
    case 'REPEATEDLY_BLOCKED': {
      const count = item.blocking.incidentCount;
      if (!count.known) return { kind: 'unknown' };
      if (thr === undefined || !(count.value > thr)) return { kind: 'nomatch' };
      const incidents = item.blocking.incidents.known ? item.blocking.incidents.value : [];
      return {
        kind: 'match',
        start: Math.min(...incidents.map((i) => i.start)),
        end: Math.max(...incidents.map((i) => i.end)),
      };
    }
    case 'REWORK':
      // R24.10 exception: one classified backward transition is enough.
      if (item.rework.lowerBound > 0) return { kind: 'match', ...window };
      return item.rework.count.known ? { kind: 'nomatch' } : { kind: 'unknown' };
    case 'TESTING_WAIT':
    case 'AGEING_WIP': {
      const want: Stage = rule === 'TESTING_WAIT' ? 'testing' : 'active';
      const stage = item.asOfStage;
      if (!stage.known) return { kind: 'unknown' };
      if (stage.value !== want) return { kind: 'nomatch' };
      const age = item.staleFlow.statusAgeWorkingDays;
      if (!age.known) return { kind: 'unknown' };
      return thr !== undefined && age.value > thr ? { kind: 'match', ...window } : { kind: 'nomatch' };
    }
    case 'STALE_FLOW': {
      const stage = item.asOfStage;
      if (!stage.known) return { kind: 'unknown' };
      const update = item.staleFlow.daysSinceLastUpdate;
      const flow = item.staleFlow.daysSinceLastFlowEvent;
      if (stage.value !== 'active' || update === null || flow === null) return { kind: 'nomatch' };
      if (!update.known || !flow.known) return { kind: 'unknown' };
      return thr !== undefined && update.value > thr && flow.value > thr
        ? { kind: 'match', ...window }
        : { kind: 'nomatch' };
    }
    case 'CARRY_OVER': {
      const carry = item.carryOver.value;
      if (!carry.known) return { kind: 'unknown' };
      return carry.value ? { kind: 'match', ...window } : { kind: 'nomatch' };
    }
  }
}

interface ExpectedMatch {
  rule: ItemRule;
  itemId: string;
  start: number;
  end: number;
}

/** Every per-item match the rules table yields (empty under low completeness). */
function expectedMatches(ctx: ObservationContext): ExpectedMatch[] {
  if (isLowCompleteness(ctx)) return [];
  const out: ExpectedMatch[] = [];
  for (const item of ctx.items) {
    for (const rule of ITEM_RULES) {
      const o = evaluateRule(ctx, item, rule);
      if (o.kind === 'match') out.push({ rule, itemId: item.sourceId, start: o.start, end: o.end });
    }
  }
  return out;
}

/** Item-level Observations: those tied to one Work_Item. */
function itemObservations(observations: readonly Observation[]): Observation[] {
  return observations.filter((o) => o.workItemSourceId !== null);
}

function pairsOf(observations: readonly Observation[]): string[] {
  return itemObservations(observations)
    .flatMap((o) => o.rules.map((r) => `${r.id}|${o.workItemSourceId}`))
    .sort(byCodePoint);
}

function expectedPairs(ctx: ObservationContext): string[] {
  return expectedMatches(ctx)
    .map((m) => `${m.rule}|${m.itemId}`)
    .sort(byCodePoint);
}

/** Expected never-started aggregate members (ascending source ID), or null when none. */
function expectedNeverStarted(ctx: ObservationContext): ObservationItem[] {
  if (isLowCompleteness(ctx) || supportOf(ctx, 'NEVER_STARTED') === 'unsupported') return [];
  return ctx.items
    .filter((i) => isOpen(i) && i.neverStarted.neverStarted.known && i.neverStarted.neverStarted.value)
    .sort((a, b) => byCodePoint(a.sourceId, b.sourceId));
}

function expectedScopeOverload(ctx: ObservationContext): boolean {
  if (!ctx.scopeOverloadEnabled || isLowCompleteness(ctx)) return false;
  if (supportOf(ctx, 'SCOPE_OVERLOAD') === 'unsupported') return false;
  const unfinished = ctx.items.filter(isOpen);
  if (unfinished.length === 0) return false;
  let never = 0;
  for (const item of unfinished) {
    const ns = item.neverStarted.neverStarted;
    if (!ns.known) return false;
    if (ns.value) never += 1;
  }
  const thr = thresholdOf(ctx, 'SCOPE_OVERLOAD')?.value;
  return thr !== undefined && never / unfinished.length > thr;
}

function run(ctx: ObservationContext): ReturnType<typeof evaluateObservations> {
  return evaluateObservations(ctx);
}

function resultFor(
  ctx: ObservationContext,
  rule: RuleId,
  itemId: string | null,
): Tri<boolean> | undefined {
  return run(ctx).ruleResults.find((r) => r.ruleId === rule && r.workItemSourceId === itemId)?.result;
}

// ---------------------------------------------------------------------------
// Generator sanity
// ---------------------------------------------------------------------------

describe('generator sanity', () => {
  it('exercises every per-item rule, the aggregate, SCOPE_OVERLOAD and merges', () => {
    const samples = fc.sample(contextArb({ capabilities: fc.constant(allSupported) }), {
      numRuns: 400,
      seed: 11,
    });
    const seen = new Set<string>();
    let merged = 0;
    let scopeOverload = 0;
    for (const ctx of samples) {
      const { observations } = run(ctx);
      for (const o of observations) {
        for (const r of o.rules) seen.add(r.id);
        if (o.rules.length > 1) merged += 1;
        if (o.rules.some((r) => r.id === 'SCOPE_OVERLOAD')) scopeOverload += 1;
      }
    }
    for (const rule of RULE_ORDER) expect(seen.has(rule), rule).toBe(true);
    expect(merged).toBeGreaterThan(20);
    expect(scopeOverload).toBeGreaterThan(5);
  });
});

// ---------------------------------------------------------------------------
// Property 68
// ---------------------------------------------------------------------------

describe('Property 68: Rule applicability (R24.3)', () => {
  it('open-only rules reference only in-Iteration, non-terminal items; the other rules reach every member', () => {
    fc.assert(
      fc.property(contextArb({ capabilities: fc.constant(allSupported) }), (ctx) => {
        const { observations } = run(ctx);
        const byId = new Map(ctx.items.map((i) => [i.sourceId, i]));

        for (const o of itemObservations(observations)) {
          const item = byId.get(o.workItemSourceId ?? '');
          expect(item).toBeDefined();
          if (o.rules.some((r) => OPEN_ONLY_RULES.includes(r.id))) {
            expect(item?.inIterationAtAsOf).toBe(true);
            expect(item?.terminalOrCancelledAtAsOf).toBe(false);
          }
        }
        for (const o of observations) {
          for (const id of o.workItemSourceIds ?? []) {
            const item = byId.get(id);
            expect(item?.inIterationAtAsOf).toBe(true);
            expect(item?.terminalOrCancelledAtAsOf).toBe(false);
          }
        }
        // Both directions: nothing extra for out-of-scope items, nothing missing for members.
        expect(pairsOf(observations)).toEqual(expectedPairs(ctx));
      }),
      { numRuns: NUM_RUNS },
    );
  });

  it('a Work_Item that is out of scope still gets REPEATEDLY_BLOCKED, REWORK and CARRY_OVER', () => {
    fc.assert(
      fc.property(
        contextArb({ capabilities: fc.constant(allSupported) }),
        (base) => {
          const ctx: ObservationContext = {
            ...base,
            items: base.items.map((i) => ({ ...i, terminalOrCancelledAtAsOf: true })),
          };
          const { observations } = run(ctx);
          for (const o of observations) {
            expect(o.rules.every((r) => !OPEN_ONLY_RULES.includes(r.id))).toBe(true);
          }
          expect(pairsOf(observations)).toEqual(expectedPairs(ctx));
          expect(expectedMatches(ctx).every((m) => !OPEN_ONLY_RULES.includes(m.rule))).toBe(true);
        },
      ),
      { numRuns: NUM_RUNS },
    );
  });

  it('an item outside the Iteration at the As_Of_Time gets no open-only rule results', () => {
    fc.assert(
      fc.property(contextArb({ capabilities: fc.constant(allSupported) }), (base) => {
        const ctx: ObservationContext = {
          ...base,
          items: base.items.map((i) => ({ ...i, inIterationAtAsOf: false })),
        };
        const { observations, ruleResults } = run(ctx);
        expect(observations.some((o) => o.rules.some((r) => OPEN_ONLY_RULES.includes(r.id)))).toBe(false);
        expect(
          ruleResults.some((r) => r.workItemSourceId !== null && OPEN_ONLY_RULES.includes(r.ruleId)),
        ).toBe(false);
      }),
      { numRuns: NUM_RUNS },
    );
  });
});

// ---------------------------------------------------------------------------
// Property 69
// ---------------------------------------------------------------------------

describe('Property 69: One Observation per match, merged by item and interval (R24.4, R24.5)', () => {
  it('matches share an Observation iff they share the item and the millisecond interval', () => {
    fc.assert(
      fc.property(contextArb({ capabilities: fc.constant(allSupported) }), (ctx) => {
        const { observations } = run(ctx);

        const expectedGroups = new Map<string, ItemRule[]>();
        for (const m of expectedMatches(ctx)) {
          const key = `${m.itemId}|${m.start}|${m.end}`;
          expectedGroups.set(key, [...(expectedGroups.get(key) ?? []), m.rule]);
        }

        const actual = itemObservations(observations);
        expect(actual.length).toBe(expectedGroups.size);

        const seenKeys = new Set<string>();
        for (const o of actual) {
          expect(o.interval).not.toBeNull();
          const key = `${o.workItemSourceId}|${o.interval?.start}|${o.interval?.end}`;
          // Same item + same interval must never be split across Observations.
          expect(seenKeys.has(key), `split group ${key}`).toBe(false);
          seenKeys.add(key);
          const expectedRules = expectedGroups.get(key);
          expect(expectedRules, `unexpected Observation ${key}`).toBeDefined();
          // Merged rule list: every matching rule exactly once, in category order.
          const sorted = [...(expectedRules ?? [])].sort((a, b) => rankOf(a) - rankOf(b) || RULE_ORDER.indexOf(a) - RULE_ORDER.indexOf(b));
          expect(o.rules.map((r) => r.id)).toEqual(sorted);
          for (const r of o.rules) expect(r.version).toBe(RULE_VERSIONS[r.id]);
        }
      }),
      { numRuns: NUM_RUNS },
    );
  });

  it('merges happen in practice and never reduce matches to one per item', () => {
    // CURRENTLY_BLOCKED from the iteration start shares its interval with REWORK.
    const item = (over: Partial<ObservationItem>): ObservationItem => ({
      sourceId: 'S1',
      key: 'K',
      sourceLink: null,
      historyState: 'full',
      qualityState: 'complete',
      asOfStage: known<Stage>('blocked'),
      inIterationAtAsOf: true,
      terminalOrCancelledAtAsOf: false,
      blocking: {
        incidents: known([
          { start: 100, end: 900, durationMs: 800, sources: ['blocked_status'], ongoing: true, unclippedStart: 100, startedBeforeWindow: false },
        ]),
        incidentCount: known(1),
        totalDurationMs: known(800),
        currentlyBlocked: known(true),
        confidence: 'normal',
        missingSource: null,
      },
      rework: {
        count: known(2),
        lowerBound: 2,
        hasRework: known(true),
        transitions: [
          { flowEventId: 'e1', kind: 'backward' },
          { flowEventId: 'e2', kind: 'backward' },
        ],
      },
      staleFlow: {
        statusId: known('s'),
        statusAgeWorkingDays: known(1),
        daysSinceLastUpdate: null,
        daysSinceLastFlowEvent: null,
      },
      carryOver: { value: known(true), count: 1 },
      neverStarted: { neverStarted: known(false), evaluatedAt: 900, removedBeforeAsOf: false },
      ...over,
    });
    const ctx = (items: ObservationItem[]): ObservationContext => ({
      items,
      asOf: 900,
      iterationStart: 100,
      thresholds: [],
      capabilities: allSupported,
      completenessRatio: 1,
      minCompleteness: 0.9,
      qualityIssues: [],
      scopeOverloadEnabled: false,
      ruleVersions: RULE_VERSIONS,
      renderText: testRenderer,
    });
    const { observations } = run(ctx([item({})]));
    // CB [100,900], REWORK [100,900], CARRY_OVER [100,900]: one merged Observation.
    expect(observations).toHaveLength(1);
    expect(observations[0]?.rules.map((r) => r.id)).toEqual(['CURRENTLY_BLOCKED', 'REWORK', 'CARRY_OVER']);

    // Shift the incident start by 1 ms: the CB match no longer shares the interval.
    const shifted = item({
      blocking: {
        incidents: known([
          { start: 101, end: 900, durationMs: 799, sources: ['blocked_status'], ongoing: true, unclippedStart: 101, startedBeforeWindow: false },
        ]),
        incidentCount: known(1),
        totalDurationMs: known(799),
        currentlyBlocked: known(true),
        confidence: 'normal',
        missingSource: null,
      },
    });
    const split = run(ctx([shifted])).observations;
    expect(split).toHaveLength(2);
    expect(split.map((o) => o.rules.map((r) => r.id)).sort()).toEqual([
      ['CURRENTLY_BLOCKED'],
      ['REWORK', 'CARRY_OVER'],
    ]);
  });

  it('emits exactly one aggregate NEVER_STARTED Observation listing the members in ascending order', () => {
    fc.assert(
      fc.property(contextArb({ capabilities: fc.constant(allSupported) }), (ctx) => {
        const { observations } = run(ctx);
        const aggregates = observations.filter((o) => o.rules.some((r) => r.id === 'NEVER_STARTED'));
        const members = expectedNeverStarted(ctx);
        if (members.length === 0) {
          expect(aggregates).toHaveLength(0);
          return;
        }
        expect(aggregates).toHaveLength(1);
        const [agg] = aggregates;
        expect(agg?.rules.map((r) => r.id)).toEqual(['NEVER_STARTED']);
        expect(agg?.workItemSourceId).toBeNull();
        expect(agg?.workItemSourceIds).toEqual(members.map((m) => m.sourceId));
        expect(agg?.measureValue).toEqual(known(members.length));
      }),
      { numRuns: NUM_RUNS },
    );
  });

  it('SCOPE_OVERLOAD appears once per Iteration only when enabled and its ratio exceeds the Threshold', () => {
    fc.assert(
      fc.property(contextArb({ capabilities: fc.constant(allSupported) }), (ctx) => {
        const { observations } = run(ctx);
        const so = observations.filter((o) => o.rules.some((r) => r.id === 'SCOPE_OVERLOAD'));
        expect(so.length).toBe(expectedScopeOverload(ctx) ? 1 : 0);
        for (const o of so) expect(o.workItemSourceId).toBeNull();
      }),
      { numRuns: NUM_RUNS },
    );
  });
});

// ---------------------------------------------------------------------------
// Property 70
// ---------------------------------------------------------------------------

describe('Property 70: DATA_QUALITY mirrors Quality_Issues (R24.7)', () => {
  it('has one DATA_QUALITY Observation per issue, carrying its remediation', () => {
    fc.assert(
      fc.property(contextArb({ completeness: 'any' }), (ctx) => {
        const dq = run(ctx).observations.filter((o) => o.rules.some((r) => r.id === 'DATA_QUALITY'));
        expect(dq).toHaveLength(ctx.qualityIssues.length);
        for (const o of dq) {
          expect(o.rules.map((r) => r.id)).toEqual(['DATA_QUALITY']);
          expect(o.workItemSourceId).toBeNull();
        }
        // Each issue is mirrored by exactly one Observation carrying its remediation.
        for (const issue of ctx.qualityIssues) {
          const mirrors = dq.filter((o) => o.qualityIssueCodes.includes(issue.code));
          expect(mirrors, issue.code).toHaveLength(1);
          expect(mirrors[0]?.remediation).toBe(issue.remediation);
        }
      }),
      { numRuns: NUM_RUNS },
    );
  });

  it('counts toward no team-pattern total: pattern Observations are unchanged by issues', () => {
    fc.assert(
      fc.property(contextArb({ capabilities: fc.constant(allSupported), completeness: 'any' }), (ctx) => {
        const withIssues = run(ctx).observations.filter((o) => !o.rules.some((r) => r.id === 'DATA_QUALITY'));
        const without = run({ ...ctx, qualityIssues: [] }).observations;
        expect(withIssues).toEqual(without);
        expect(without.every((o) => !o.rules.some((r) => r.id === 'DATA_QUALITY'))).toBe(true);
      }),
      { numRuns: NUM_RUNS },
    );
  });

  it('records DATA_QUALITY as true iff at least one issue exists', () => {
    fc.assert(
      fc.property(contextArb({ completeness: 'any' }), (ctx) => {
        expect(resultFor(ctx, 'DATA_QUALITY', null)).toEqual(known(ctx.qualityIssues.length > 0));
      }),
      { numRuns: NUM_RUNS },
    );
  });
});

// ---------------------------------------------------------------------------
// Property 71
// ---------------------------------------------------------------------------

describe('Property 71: Capability gating (R24.8, R24.9)', () => {
  it('an unsupported Capability yields unknown and no Observation; independent rules are unaffected', () => {
    fc.assert(
      fc.property(contextArb(), (ctx) => {
        const { observations } = run(ctx);
        // Equality with the capability-aware oracle covers both gated and independent rules.
        expect(pairsOf(observations)).toEqual(expectedPairs(ctx));

        // Independence: a rule whose own capabilities are all supported behaves exactly as
        // it does when every Capability is supported.
        const baseline = pairsOf(run({ ...ctx, capabilities: allSupported }).observations);
        const keep = (pair: string): boolean => {
          const rule = pair.split('|')[0] as RuleId;
          return supportOf(ctx, rule) === 'supported';
        };
        expect(pairsOf(observations).filter(keep)).toEqual(baseline.filter(keep));

        for (const item of ctx.items) {
          for (const rule of ITEM_RULES) {
            const o = evaluateRule(ctx, item, rule);
            if (o.kind !== 'gated') continue;
            expect(resultFor(ctx, rule, item.sourceId), `${rule} ${item.sourceId}`).toEqual(
              unknown('CAPABILITY_UNSUPPORTED'),
            );
          }
        }
      }),
      { numRuns: NUM_RUNS },
    );
  });

  it('gates the aggregate NEVER_STARTED and SCOPE_OVERLOAD on STAGE_HISTORY', () => {
    fc.assert(
      fc.property(contextArb(), (ctx) => {
        const { observations } = run(ctx);
        const aggregate = observations.filter((o) => o.rules.some((r) => r.id === 'NEVER_STARTED'));
        expect(aggregate.length).toBe(expectedNeverStarted(ctx).length > 0 ? 1 : 0);
        const so = observations.filter((o) => o.rules.some((r) => r.id === 'SCOPE_OVERLOAD'));
        expect(so.length).toBe(expectedScopeOverload(ctx) ? 1 : 0);
        if (levelOf(ctx, 'STAGE_HISTORY') === 'unsupported' && ctx.scopeOverloadEnabled) {
          expect(resultFor(ctx, 'SCOPE_OVERLOAD', null)).toEqual(unknown('CAPABILITY_UNSUPPORTED'));
        }
      }),
      { numRuns: NUM_RUNS },
    );
  });

  it('a partial Capability lowers Confidence and references the Quality_Issue naming it (per-item rules)', () => {
    fc.assert(
      fc.property(contextArb(), (ctx) => {
        for (const o of itemObservations(run(ctx).observations)) {
          const partialRules = o.rules.filter((r) => supportOf(ctx, r.id) === 'partial');
          if (partialRules.length === 0) continue;
          expect(o.confidence).not.toBe('normal');
          for (const r of partialRules) {
            for (const cap of ORACLE_CAPS[r.id] ?? []) {
              if (levelOf(ctx, cap) !== 'partial') continue;
              const naming = ctx.qualityIssues.filter((i) => i.affectedCapabilities.includes(cap));
              expect(naming.length).toBeGreaterThan(0);
              for (const issue of naming) expect(o.qualityIssueCodes).toContain(issue.code);
            }
          }
        }
      }),
      { numRuns: NUM_RUNS },
    );
  });

  // KNOWN BUG (lib/diagnostics/core/observationEngine.ts, appendNeverStartedAggregate): the aggregate
  // NEVER_STARTED match is pushed with `qualityIssueCodes: []`, so with STAGE_HISTORY partial it has
  // Confidence `low` but never references the Quality_Issue naming the missing source (R24.9).
  // Minimal counterexample: STAGE_HISTORY partial, issue MISSING_STAGE_HISTORY naming it, one open
  // item with neverStarted known(true) -> aggregate.qualityIssueCodes is []. Remove `.fails` once fixed.
  it.fails('a partial Capability also lowers Confidence and references the naming issue on the aggregate NEVER_STARTED Observation', () => {
    fc.assert(
      fc.property(contextArb(), (ctx) => {
        if (levelOf(ctx, 'STAGE_HISTORY') !== 'partial') return;
        const agg = run(ctx).observations.find((o) => o.rules.some((r) => r.id === 'NEVER_STARTED'));
        if (!agg) return;
        expect(agg.confidence).not.toBe('normal');
        const naming = ctx.qualityIssues.filter((i) => i.affectedCapabilities.includes('STAGE_HISTORY'));
        expect(naming.length).toBeGreaterThan(0);
        for (const issue of naming) expect(agg.qualityIssueCodes).toContain(issue.code);
      }),
      { numRuns: NUM_RUNS },
    );
  });
});

// ---------------------------------------------------------------------------
// Property 72
// ---------------------------------------------------------------------------

describe('Property 72: Unknown inputs produce no Observation (R24.10)', () => {
  it('records unknown and emits nothing for an item whose required value is unknown', () => {
    fc.assert(
      fc.property(contextArb({ capabilities: fc.constant(allSupported) }), (ctx) => {
        const { observations } = run(ctx);
        const pairs = new Set(pairsOf(observations));
        for (const item of ctx.items) {
          for (const rule of ITEM_RULES) {
            const o = evaluateRule(ctx, item, rule);
            const key = `${rule}|${item.sourceId}`;
            if (o.kind === 'unknown') {
              expect(pairs.has(key), key).toBe(false);
              const result = resultFor(ctx, rule, item.sourceId);
              expect(result?.known, key).toBe(false);
            }
            if (o.kind === 'match') {
              expect(pairs.has(key), key).toBe(true);
              expect(resultFor(ctx, rule, item.sourceId), key).toEqual(known(true));
            }
          }
        }
      }),
      { numRuns: NUM_RUNS },
    );
  });

  it('excludes an item with unknown never-started from the aggregate and records unknown', () => {
    fc.assert(
      fc.property(contextArb({ capabilities: fc.constant(allSupported) }), (ctx) => {
        const agg = run(ctx).observations.find((o) => o.rules.some((r) => r.id === 'NEVER_STARTED'));
        for (const item of ctx.items) {
          if (!isOpen(item) || item.neverStarted.neverStarted.known) continue;
          expect(agg?.workItemSourceIds ?? []).not.toContain(item.sourceId);
          expect(resultFor(ctx, 'NEVER_STARTED', item.sourceId)?.known).toBe(false);
        }
      }),
      { numRuns: NUM_RUNS },
    );
  });

  it('REWORK still matches on a classified backward transition when the exact count is unknown', () => {
    fc.assert(
      fc.property(
        contextArb({ capabilities: fc.constant(allSupported) }),
        fc.integer({ min: 1, max: 3 }),
        (base, lowerBound) => {
          fc.pre(base.items.length > 0);
          const first = base.items[0] as ObservationItem;
          const patched: ObservationItem = {
            ...first,
            rework: {
              count: unknown('UNMAPPED_STATUS'),
              lowerBound,
              hasRework: known(true),
              transitions: Array.from({ length: lowerBound }, (_, k) => ({
                flowEventId: `${first.sourceId}-x${k}`,
                kind: 'backward' as const,
              })),
            },
          };
          const ctx = { ...base, items: [patched, ...base.items.slice(1)] };
          const o = itemObservations(run(ctx).observations).find(
            (x) => x.workItemSourceId === first.sourceId && x.rules.some((r) => r.id === 'REWORK'),
          );
          expect(o).toBeDefined();
          expect(o?.flowEventIds).toEqual(
            Array.from({ length: lowerBound }, (_, k) => `${first.sourceId}-x${k}`).sort(byCodePoint),
          );
          expect(resultFor(ctx, 'REWORK', first.sourceId)).toEqual(known(true));
        },
      ),
      { numRuns: NUM_RUNS },
    );
  });

  it('REWORK with an unknown count and no classified backward transition does not match', () => {
    fc.assert(
      fc.property(contextArb({ capabilities: fc.constant(allSupported) }), (base) => {
        fc.pre(base.items.length > 0);
        const first = base.items[0] as ObservationItem;
        const patched: ObservationItem = {
          ...first,
          rework: {
            count: unknown('UNMAPPED_STATUS'),
            lowerBound: 0,
            hasRework: unknown('UNMAPPED_STATUS'),
            transitions: [],
          },
        };
        const ctx = { ...base, items: [patched, ...base.items.slice(1)] };
        const hit = run(ctx).observations.some(
          (o) => o.workItemSourceId === first.sourceId && o.rules.some((r) => r.id === 'REWORK'),
        );
        expect(hit).toBe(false);
        expect(resultFor(ctx, 'REWORK', first.sourceId)?.known).toBe(false);
      }),
      { numRuns: NUM_RUNS },
    );
  });
});

// ---------------------------------------------------------------------------
// Property 73
// ---------------------------------------------------------------------------

describe('Property 73: Low completeness suppresses pattern rules (R24.11)', () => {
  it('below the minimum, only DATA_QUALITY Observations are produced and every other rule is unknown', () => {
    fc.assert(
      fc.property(contextArb({ completeness: 'low', capabilities: fc.constant(allSupported) }), (ctx) => {
        expect(ctx.completenessRatio).toBeLessThan(ctx.minCompleteness);
        const { observations, ruleResults } = run(ctx);
        expect(observations).toHaveLength(ctx.qualityIssues.length);
        for (const o of observations) expect(o.rules.map((r) => r.id)).toEqual(['DATA_QUALITY']);

        for (const rule of [...ITEM_RULES, 'NEVER_STARTED'] as const) {
          const rows = ruleResults.filter((r) => r.ruleId === rule);
          expect(rows.length, rule).toBeGreaterThan(0);
          for (const row of rows) expect(row.result.known, rule).toBe(false);
        }
        for (const row of ruleResults) {
          if (row.ruleId !== 'DATA_QUALITY') expect(row.result.known).toBe(false);
        }
      }),
      { numRuns: NUM_RUNS },
    );
  });

  it('at exactly the minimum the rules run (strictly-below comparison on the unrounded ratio)', () => {
    fc.assert(
      fc.property(contextArb({ completeness: 'boundary', capabilities: fc.constant(allSupported) }), (ctx) => {
        expect(ctx.completenessRatio).toBe(ctx.minCompleteness);
        const { observations } = run(ctx);
        expect(pairsOf(observations)).toEqual(expectedPairs(ctx));
      }),
      { numRuns: NUM_RUNS },
    );
  });

  it('a hair below the minimum already suppresses (no rounding)', () => {
    fc.assert(
      fc.property(contextArb({ completeness: 'ok', capabilities: fc.constant(allSupported) }), (base) => {
        const ctx: ObservationContext = { ...base, minCompleteness: 0.9, completenessRatio: 0.9 - 1e-9 };
        const { observations } = run(ctx);
        expect(observations.every((o) => o.rules.every((r) => r.id === 'DATA_QUALITY'))).toBe(true);
      }),
      { numRuns: 50 },
    );
  });
});

// ---------------------------------------------------------------------------
// Property 74
// ---------------------------------------------------------------------------

/** Expected Confidence of one rule match on one item (R24.13). */
function ruleConfidence(ctx: ObservationContext, item: ObservationItem, rule: ItemRule): Confidence {
  const support = supportOf(ctx, rule);
  const parts: Confidence[] = [
    item.historyState === 'full' ? 'normal' : 'low',
    support === 'partial' ? 'low' : support === 'unsupported' ? 'unknown' : 'normal',
  ];
  if (rule === 'CURRENTLY_BLOCKED' || rule === 'REPEATEDLY_BLOCKED') parts.push(item.blocking.confidence);
  if (rule === 'REWORK' && !item.rework.count.known) parts.push('low');
  if (rule === 'CARRY_OVER' && item.carryOver.countQuality === 'partial') parts.push('low');
  return lowest(parts);
}

const THRESHOLD_RULES: readonly RuleId[] = ['REPEATEDLY_BLOCKED', 'TESTING_WAIT', 'AGEING_WIP', 'STALE_FLOW'];

describe('Property 74: Observation attributes and Confidence (R24.12, R24.13)', () => {
  it('carries every R24.12 attribute and the lowest dependent Confidence on item Observations', () => {
    fc.assert(
      fc.property(contextArb(), (ctx) => {
        const byId = new Map(ctx.items.map((i) => [i.sourceId, i]));
        for (const o of itemObservations(run(ctx).observations)) {
          const item = byId.get(o.workItemSourceId ?? '') as ObservationItem;
          const primary = o.rules[0]?.id as ItemRule;

          expect(o.rules.length).toBeGreaterThan(0);
          for (const r of o.rules) expect(r.version).toBe(RULE_VERSIONS[r.id]);
          expect(o.asOf).toBe(ctx.asOf);
          expect(o.interval).not.toBeNull();
          expect(o.text).toBe(`Rendered ${primary}.`);
          expect(o.qualityState).toBe(item.qualityState);
          expect(o.sourceLinks).toEqual(item.sourceLink ? [item.sourceLink] : []);

          // Confidence: lowest across the merged rules' dependencies.
          const expectedConfidence = lowest(o.rules.map((r) => ruleConfidence(ctx, item, r.id as ItemRule)));
          expect(o.confidence).toBe(expectedConfidence);

          // Supporting Flow_Event IDs: the backward transitions when REWORK is present.
          const expectedEvents = o.rules.some((r) => r.id === 'REWORK')
            ? item.rework.transitions.map((t) => t.flowEventId).sort(byCodePoint)
            : [];
          expect(o.flowEventIds).toEqual(expectedEvents);

          // Threshold value, unit and source, or not applicable.
          const resolved = thresholdOf(ctx, primary);
          if (THRESHOLD_RULES.includes(primary) && resolved) {
            expect(o.threshold).toEqual({ value: resolved.value, unit: resolved.unit, source: resolved.source });
          } else {
            expect(o.threshold).toBe('not_applicable');
          }

          // Measure value of the primary rule.
          switch (primary) {
            case 'CURRENTLY_BLOCKED':
              expect(o.measureValue).toBeNull();
              break;
            case 'REPEATEDLY_BLOCKED':
              expect(o.measureValue).toEqual(item.blocking.incidentCount);
              break;
            case 'REWORK':
              expect(o.measureValue).toEqual(known(item.rework.lowerBound));
              break;
            case 'TESTING_WAIT':
            case 'AGEING_WIP':
              expect(o.measureValue).toEqual(item.staleFlow.statusAgeWorkingDays);
              break;
            case 'CARRY_OVER':
              expect(o.measureValue).toEqual(known(item.carryOver.count ?? 1));
              break;
            case 'STALE_FLOW':
              expect(o.measureValue?.known).toBe(true);
              break;
          }
        }
      }),
      { numRuns: NUM_RUNS },
    );
  });

  it('attaches the aggregate NEVER_STARTED attributes (count, Confidence, Quality_State, links)', () => {
    fc.assert(
      fc.property(contextArb(), (ctx) => {
        const members = expectedNeverStarted(ctx);
        const agg = run(ctx).observations.find((o) => o.rules.some((r) => r.id === 'NEVER_STARTED'));
        if (members.length === 0) {
          expect(agg).toBeUndefined();
          return;
        }
        expect(agg).toBeDefined();
        const support = supportOf(ctx, 'NEVER_STARTED');
        const expectedConfidence = lowest([
          support === 'partial' ? 'low' : 'normal',
          ...members.map((m): Confidence => (m.historyState === 'full' ? 'normal' : 'low')),
        ]);
        expect(agg?.confidence).toBe(expectedConfidence);
        expect(agg?.qualityState).toBe(worstQuality(members.map((m) => m.qualityState)));
        expect(agg?.threshold).toBe('not_applicable');
        expect(agg?.asOf).toBe(ctx.asOf);
        expect(agg?.rules[0]?.version).toBe(RULE_VERSIONS.NEVER_STARTED);
        expect([...(agg?.sourceLinks ?? [])].sort(byCodePoint)).toEqual(
          members.flatMap((m) => (m.sourceLink ? [m.sourceLink] : [])).sort(byCodePoint),
        );
      }),
      { numRuns: NUM_RUNS },
    );
  });

  it('lists aggregate source links independently of the input item order (R24.17)', () => {
    fc.assert(
      fc.property(contextArb({ capabilities: fc.constant(allSupported) }), (ctx) => {
        const find = (c: ObservationContext): Observation | undefined =>
          run(c).observations.find((o) => o.rules.some((r) => r.id === 'NEVER_STARTED'));
        const forward = find(ctx);
        const reversed = find({ ...ctx, items: [...ctx.items].reverse() });
        expect(reversed?.sourceLinks).toEqual(forward?.sourceLinks);
      }),
      { numRuns: NUM_RUNS },
    );
  });

  it('reports DATA_QUALITY and SCOPE_OVERLOAD attributes', () => {
    fc.assert(
      fc.property(contextArb({ capabilities: fc.constant(allSupported), completeness: 'any' }), (ctx) => {
        for (const o of run(ctx).observations) {
          expect(o.asOf).toBe(ctx.asOf);
          const id = o.rules[0]?.id;
          expect(o.rules[0]?.version).toBe(RULE_VERSIONS[id as RuleId]);
          if (id === 'DATA_QUALITY') {
            expect(o.interval).toBeNull();
            expect(o.threshold).toBe('not_applicable');
            expect(o.measureValue).toBeNull();
            expect(o.flowEventIds).toEqual([]);
          }
          if (id === 'SCOPE_OVERLOAD') {
            const t = thresholdOf(ctx, 'SCOPE_OVERLOAD');
            expect(o.threshold).toEqual({ value: t?.value, unit: t?.unit, source: t?.source });
            expect(o.measureValue?.known).toBe(true);
            expect(o.interval).toEqual({ start: ctx.iterationStart, end: ctx.asOf });
          }
        }
      }),
      { numRuns: NUM_RUNS },
    );
  });
});

// ---------------------------------------------------------------------------
// Property 75
// ---------------------------------------------------------------------------

/** Independent expectation of the primary rule's normalized excess (R24.14 step 2). */
function expectedExcess(ctx: ObservationContext, o: Observation): number | null {
  const primary = o.rules[0]?.id;
  const item = ctx.items.find((i) => i.sourceId === o.workItemSourceId);
  const over = (value: number, rule: RuleId): number => {
    const t = thresholdOf(ctx, rule)?.value ?? 0;
    return t > 0 ? (value - t) / t : value;
  };
  switch (primary) {
    case 'DATA_QUALITY':
      return 0;
    case 'NEVER_STARTED':
      return o.workItemSourceIds?.length ?? null;
    case 'CURRENTLY_BLOCKED': {
      if (!item || !item.blocking.incidents.known) return null;
      const starts = item.blocking.incidents.value.filter((i) => i.ongoing).map((i) => i.start);
      return ctx.asOf - Math.min(...starts);
    }
    case 'REPEATEDLY_BLOCKED':
      return item?.blocking.incidentCount.known ? over(item.blocking.incidentCount.value, 'REPEATEDLY_BLOCKED') : null;
    case 'REWORK':
      return item ? item.rework.lowerBound : null;
    case 'TESTING_WAIT':
    case 'AGEING_WIP':
      return item?.staleFlow.statusAgeWorkingDays.known ? over(item.staleFlow.statusAgeWorkingDays.value, primary) : null;
    case 'CARRY_OVER':
      return item ? (item.carryOver.count ?? 1) : null;
    default:
      return null; // STALE_FLOW / SCOPE_OVERLOAD: two-input rules, excess convention not pinned by R24.14
  }
}

/** Key order of R24.14; negative means `a` sorts first. */
function compareKeys(a: Observation, b: Observation): number {
  return (
    rankOf(a.ranking.primaryCategory) - rankOf(b.ranking.primaryCategory) ||
    b.ranking.normalizedExcess - a.ranking.normalizedExcess ||
    CONFIDENCE_RANK[a.ranking.confidence] - CONFIDENCE_RANK[b.ranking.confidence] ||
    byCodePoint(a.ranking.tieBreak, b.ranking.tieBreak)
  );
}

describe('Property 75: Observation ordering (R24.14, R24.15)', () => {
  it('is sorted by category rank, excess descending, Confidence, then code-point tie-break', () => {
    fc.assert(
      fc.property(contextArb({ maxItems: 9, completeness: 'any' }), (ctx) => {
        const { observations } = run(ctx);
        for (let i = 1; i < observations.length; i++) {
          const prev = observations[i - 1] as Observation;
          const next = observations[i] as Observation;
          expect(compareKeys(prev, next), `${i - 1}->${i}`).toBeLessThanOrEqual(0);
        }
      }),
      { numRuns: NUM_RUNS },
    );
  });

  it('exposes the ranking factors truthfully, with no combined score', () => {
    fc.assert(
      fc.property(contextArb({ capabilities: fc.constant(allSupported) }), (ctx) => {
        for (const o of run(ctx).observations) {
          const ids = o.rules.map((r) => r.id);
          // Primary category: the highest-ranked rule in the Observation.
          const best = [...ids].sort((a, b) => rankOf(a) - rankOf(b) || RULE_ORDER.indexOf(a) - RULE_ORDER.indexOf(b))[0];
          expect(o.ranking.primaryCategory).toBe(best);
          expect(o.ranking.confidence).toBe(o.confidence);

          const excess = expectedExcess(ctx, o);
          if (excess !== null) expect(o.ranking.normalizedExcess).toBeCloseTo(excess, 9);

          expect(Object.keys(o.ranking).sort()).toEqual(['confidence', 'normalizedExcess', 'primaryCategory', 'tieBreak']);
          expect(Object.keys(o).some((k) => /score|health/i.test(k))).toBe(false);

          if (o.workItemSourceId !== null) expect(o.ranking.tieBreak).toBe(o.workItemSourceId);
        }
      }),
      { numRuns: NUM_RUNS },
    );
  });

  it('puts a higher normalized excess first within a category (threshold overshoot)', () => {
    // Two AGEING_WIP items, thresholds 2: ages 9 and 4 -> excess 3.5 and 1.0.
    const base = (id: string, age: number): ObservationItem => ({
      sourceId: id,
      key: id,
      sourceLink: null,
      historyState: 'full',
      qualityState: 'complete',
      asOfStage: known<Stage>('active'),
      inIterationAtAsOf: true,
      terminalOrCancelledAtAsOf: false,
      blocking: {
        incidents: known([]),
        incidentCount: known(0),
        totalDurationMs: known(0),
        currentlyBlocked: known(false),
        confidence: 'normal',
        missingSource: null,
      },
      rework: { count: known(0), lowerBound: 0, hasRework: known(false), transitions: [] },
      staleFlow: {
        statusId: known('s'),
        statusAgeWorkingDays: known(age),
        daysSinceLastUpdate: null,
        daysSinceLastFlowEvent: null,
      },
      carryOver: { value: known(false) },
      neverStarted: { neverStarted: known(false), evaluatedAt: 500, removedBeforeAsOf: false },
    });
    const ctx: ObservationContext = {
      items: [base('A', 4), base('B', 9)],
      asOf: 500,
      iterationStart: 0,
      thresholds: [
        {
          ruleId: 'AGEING_WIP',
          value: 2,
          unit: 'working_days',
          source: 'fixed',
          configuredSource: 'fixed',
          params: {},
          sampleSize: null,
          iterationIds: [],
          snapshotIds: [],
        },
      ],
      capabilities: allSupported,
      completenessRatio: 1,
      minCompleteness: 0.9,
      qualityIssues: [],
      scopeOverloadEnabled: false,
      ruleVersions: RULE_VERSIONS,
      renderText: testRenderer,
    };
    const { observations } = run(ctx);
    expect(observations.map((o) => o.workItemSourceId)).toEqual(['B', 'A']);
    expect(observations[0]?.ranking.normalizedExcess).toBeCloseTo(3.5, 9);
    expect(observations[1]?.ranking.normalizedExcess).toBeCloseTo(1, 9);

    // Equal excess falls through to the code-point tie-break: 'S10' sorts before 'S2'.
    const tied = run({ ...ctx, items: [base('S2', 4), base('S10', 4)] }).observations;
    expect(tied.map((o) => o.workItemSourceId)).toEqual(['S10', 'S2']);
  });

  it('is independent of the input item order (R24.17)', () => {
    fc.assert(
      fc.property(contextArb({ maxItems: 9 }), (ctx) => {
        const forward = run(ctx).observations.map((o) => `${o.rules.map((r) => r.id).join('+')}|${o.workItemSourceId}|${o.interval?.start}|${o.interval?.end}`);
        const reversed = run({ ...ctx, items: [...ctx.items].reverse() }).observations.map(
          (o) => `${o.rules.map((r) => r.id).join('+')}|${o.workItemSourceId}|${o.interval?.start}|${o.interval?.end}`,
        );
        expect(reversed).toEqual(forward);
      }),
      { numRuns: NUM_RUNS },
    );
  });
});
