/**
 * Blocking_Signal property test for `core/calculator/blockingSignal.ts`.
 *
 *  - Property FX-P7: absent signal gives no numeric blocking value (R7.7)
 *
 * Statement: for any events and configuration, the signal equals an independent
 * reference; when it is `absent`, no blocking-derived Measure has a numeric value
 * (each is `unknown('BLOCKING_SIGNAL_ABSENT')` with Confidence `unknown`), the
 * blocking rules are `unknown`, and no blocking Observation remains. When it is
 * `recorded`, Measures, rule results and Observations are returned unchanged,
 * including a real zero.
 */
import { describe, expect, it } from 'vitest';
import fc from 'fast-check';
import {
  BLOCKING_DERIVED_MEASURE_IDS,
  computeBlockingSignal,
  dropBlockingObservations,
  gateBlockingMeasures,
  gateBlockingRuleResults,
} from '@/lib/diagnostics/core/calculator/blockingSignal';
import { buildMeasure, MEASURE_IDS, measureInvariantViolations } from '@/lib/diagnostics/core/measures';
import type {
  FlowEvent,
  Measure,
  Observation,
  RuleId,
  RuleResult,
} from '@/lib/diagnostics/core/types';
import { known } from '@/lib/diagnostics/core/types';

const START = Date.UTC(2025, 0, 6);
const END = START + 14 * 86_400_000;
const BLOCKED = ['bl'];

const eventArb: fc.Arbitrary<FlowEvent> = fc
  .record({
    kind: fc.constantFrom<'blocking' | 'to_blocked' | 'to_other' | 'iteration'>(
      'blocking',
      'to_blocked',
      'to_other',
      'iteration',
    ),
    // Straddles the window so events on and outside both edges occur.
    offsetHours: fc.integer({ min: -48, max: 14 * 24 + 48 }),
    blocked: fc.boolean(),
  })
  .map(({ kind, offsetHours, blocked }, ) => {
    const base = {
      id: `ev-${kind}-${offsetHours}`,
      workItemId: 'W-1',
      at: { utcMs: START + offsetHours * 3_600_000, sourceOffset: '+00:00' },
      entryId: '901',
      position: 0,
      from: null,
      to: null,
      actor: null,
    } as const;
    switch (kind) {
      case 'blocking':
        return { ...base, type: 'blocking_change', blocked } satisfies FlowEvent;
      case 'to_blocked':
        return { ...base, type: 'status_change', from: 'ip', to: 'bl' } satisfies FlowEvent;
      case 'to_other':
        return { ...base, type: 'status_change', from: 'bl', to: 'ip' } satisfies FlowEvent;
      case 'iteration':
        return { ...base, type: 'iteration_change', added: ['IT-1'], removed: [] } satisfies FlowEvent;
    }
  });

const sinceArb = fc.option(
  fc
    .integer({ min: -20, max: 20 })
    .map((d) => new Date(START + d * 86_400_000).toISOString().slice(0, 10)),
  { nil: undefined },
);

/** Independent reference for R7.1. */
function referenceSignal(events: FlowEvent[], since: string | undefined): 'recorded' | 'absent' {
  const inWindow = (e: FlowEvent) => e.at.utcMs >= START && e.at.utcMs <= END;
  if (events.some((e) => inWindow(e) && e.type === 'blocking_change')) return 'recorded';
  if (events.some((e) => inWindow(e) && e.type === 'status_change' && e.to === 'bl')) return 'recorded';
  if (since !== undefined && new Date(START).toISOString().slice(0, 10) >= since) return 'recorded';
  return 'absent';
}

const numericMeasure = (id: string, incidents: number): Measure =>
  buildMeasure({
    id,
    kind: 'incidence',
    unit: 'incidents per 10 Work_Items',
    population: [{ value: known(incidents), qualityState: 'complete' }],
    thresholds: { minSampleSize: 1, minCompleteness: 0 },
    incidenceScale: 10,
  });

const RULE_IDS: RuleId[] = ['CURRENTLY_BLOCKED', 'REPEATEDLY_BLOCKED', 'REWORK', 'STALE_FLOW'];

const observationFor = (ruleIds: RuleId[]): Observation => ({
  rules: ruleIds.map((id) => ({ id, version: '1.0.0' })),
  workItemSourceId: 'W-1',
  flowEventIds: [],
  interval: null,
  measureValue: null,
  threshold: 'not_applicable',
  asOf: END,
  sourceLinks: [],
  qualityState: 'complete',
  confidence: 'normal',
  qualityIssueCodes: [],
  text: 'Synthetic observation',
  ranking: {
    primaryCategory: ruleIds[0] ?? 'REWORK',
    normalizedExcess: 0,
    confidence: 'normal',
    tieBreak: 'x',
  },
});

describe('Property FX-P7: absent signal gives no numeric blocking value', () => {
  it('matches the reference and never leaks a number when absent', () => {
    fc.assert(
      fc.property(
        fc.array(eventArb, { maxLength: 12 }),
        sinceArb,
        fc.integer({ min: 0, max: 9 }),
        (events, since, incidents) => {
          const signal = computeBlockingSignal({
            events,
            blockedStatusIds: BLOCKED,
            iterationStart: START,
            asOf: END,
            timezone: 'UTC',
            ...(since === undefined ? {} : { blockingRecordedSince: since }),
          });
          expect(signal).toBe(referenceSignal(events, since));

          const measures = [
            ...BLOCKING_DERIVED_MEASURE_IDS.map((id) => numericMeasure(id, incidents)),
            numericMeasure(MEASURE_IDS.reworkIncidence, incidents),
          ];
          const results: RuleResult[] = RULE_IDS.map((ruleId) => ({
            ruleId,
            workItemSourceId: 'W-1',
            result: known(true),
          }));
          const observations = [
            observationFor(['CURRENTLY_BLOCKED']),
            observationFor(['CURRENTLY_BLOCKED', 'STALE_FLOW']),
            observationFor(['REWORK']),
          ];

          const gatedMeasures = gateBlockingMeasures(measures, signal);
          const gatedResults = gateBlockingRuleResults(results, signal);
          const gatedObservations = dropBlockingObservations(observations, signal);

          if (signal === 'recorded') {
            expect(gatedMeasures).toEqual(measures);
            expect(gatedResults).toEqual(results);
            expect(gatedObservations).toEqual(observations);
            return;
          }
          for (const m of gatedMeasures) {
            if (BLOCKING_DERIVED_MEASURE_IDS.includes(m.id)) {
              expect(m.value).toEqual({ known: false, reason: 'BLOCKING_SIGNAL_ABSENT' });
              expect(m.confidence).toBe('unknown');
              expect(m.numerator.known).toBe(false);
              expect(m.denominator.known).toBe(false);
              expect(m.sampleSize).toBe(0);
              expect(measureInvariantViolations(m)).toEqual([]);
            } else {
              // Measures that are not blocking-derived are untouched.
              expect(m).toEqual(measures.find((x) => x.id === m.id));
            }
          }
          for (const r of gatedResults) {
            if (r.ruleId === 'CURRENTLY_BLOCKED' || r.ruleId === 'REPEATEDLY_BLOCKED') {
              expect(r.result).toEqual({ known: false, reason: 'BLOCKING_SIGNAL_ABSENT' });
            } else {
              expect(r.result).toEqual(known(true));
            }
          }
          expect(gatedObservations).toHaveLength(2);
          for (const o of gatedObservations) {
            expect(o.rules.some((r) => r.id === 'CURRENTLY_BLOCKED' || r.id === 'REPEATEDLY_BLOCKED')).toBe(
              false,
            );
          }
        },
      ),
      { numRuns: 300 },
    );
  });
});
