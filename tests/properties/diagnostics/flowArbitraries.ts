/**
 * fast-check arbitraries for the flow-experiment calculator property tests.
 * Synthetic data only.
 */
import fc from 'fast-check';
import {
  DAY_MS,
  HOUR_MS,
  STATUS_IDS,
  type FlowItemSpec,
} from './flowFixtures';

/** A Monday 00:00 UTC; the Iteration starts a week later. */
export const T0 = Date.UTC(2025, 0, 6);
export const ITERATION_START = T0 + 7 * DAY_MS;

/** Raw item shape before conversion to a {@link FlowItemSpec}. */
interface RawItem {
  createdOffsetH: number;
  initialStatus: string;
  changeOffsets: number[];
  changeTargets: string[];
  memberFromCreation: boolean;
  opOffsets: number[];
  history: 'full' | 'partial';
  type: string;
}

const rawItemArb: fc.Arbitrary<RawItem> = fc.record({
  createdOffsetH: fc.integer({ min: -300, max: 200 }),
  initialStatus: fc.constantFrom(...STATUS_IDS),
  changeOffsets: fc.uniqueArray(fc.integer({ min: 1, max: 700 }), { maxLength: 6 }),
  changeTargets: fc.array(fc.constantFrom(...STATUS_IDS), { minLength: 6, maxLength: 6 }),
  memberFromCreation: fc.boolean(),
  opOffsets: fc.uniqueArray(fc.integer({ min: 1, max: 800 }), { maxLength: 4 }),
  history: fc.constantFrom<'full' | 'partial'>('full', 'full', 'full', 'partial'),
  type: fc.constantFrom('Story', 'Bug', 'Task', ''),
});

/** Converts a raw item to a spec. Membership operations alternate and start consistently. */
function toSpec(raw: RawItem, index: number): FlowItemSpec {
  const createdAt = ITERATION_START + raw.createdOffsetH * HOUR_MS;
  const changes = [...raw.changeOffsets]
    .sort((a, b) => a - b)
    .map((offset, i) => ({
      at: createdAt + offset * HOUR_MS,
      to: raw.changeTargets[i] ?? 'ip',
    }));
  let nextKind: 'add' | 'remove' = raw.memberFromCreation ? 'remove' : 'add';
  const ops = [...raw.opOffsets]
    .sort((a, b) => a - b)
    .map((offset) => {
      const op = { at: createdAt + offset * HOUR_MS, kind: nextKind };
      nextKind = nextKind === 'add' ? 'remove' : 'add';
      return op;
    });
  return {
    id: `W-${index}`,
    type: raw.type,
    createdAt,
    initialStatus: raw.initialStatus,
    changes,
    memberFromCreation: raw.memberFromCreation,
    ops,
    historyState: raw.history,
  };
}

export interface FlowScenario {
  specs: FlowItemSpec[];
  iterationStart: number;
  asOf: number;
}

/** 0 to 12 items over an Iteration of `minDays` to `maxDays` days. */
export function flowScenarioArb(
  opts: { minDays?: number; maxDays?: number; maxItems?: number } = {},
): fc.Arbitrary<FlowScenario> {
  const { minDays = 1, maxDays = 20, maxItems = 12 } = opts;
  return fc
    .record({
      items: fc.array(rawItemArb, { maxLength: maxItems }),
      asOfHours: fc.integer({ min: minDays * 24, max: maxDays * 24 }),
    })
    .map(({ items, asOfHours }) => ({
      specs: items.map(toSpec),
      iterationStart: ITERATION_START,
      asOf: ITERATION_START + asOfHours * HOUR_MS,
    }));
}
