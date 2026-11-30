/**
 * Properties 38-42: reason-code classification, referenced-only counting,
 * reconciliation, ratio bounds and monotonicity (R14.1-R14.6, R15.1-R15.5).
 * Expectations come from the spec rules, not from the implementation.
 */
import { describe, expect, it } from 'vitest';
import fc from 'fast-check';
import {
  categorize,
  classifyReasonCode,
  reconcileCompleteness,
  reconciles,
  type ConnectionHealth,
  type ReferencedItem,
  type RetrievalOutcome,
} from '@/lib/diagnostics/core/completeness';
import type { CompletenessRecord, ReasonCode } from '@/lib/diagnostics/core/types';
import { reasonCodeArb, uniqueReferencedItemsArb } from './arbitraries';

const healthArb = fc.constantFrom<ConnectionHealth>(
  'healthy',
  'degraded',
  'reauthorization_required',
  'unreachable',
);

/** Failure outcomes: 404, 403, or other failure after exhausted retries. */
const failureOutcomeArb: fc.Arbitrary<RetrievalOutcome> = fc.record({
  httpStatus: fc.constantFrom<number | null>(404, 403, 429, 500, 503, null),
  movedOutOfScope: fc.constant(false),
  attemptsExhausted: fc.boolean(),
  health: healthArb,
});

/** Reference model for the final-attempt reason code, from R14.1-R14.4. */
function expectedFailureCode(o: RetrievalOutcome): ReasonCode | null {
  if (o.httpStatus === 404) return 'DELETED_OR_MOVED';
  if (o.httpStatus === 403) return o.health === 'healthy' ? 'EXCLUDED_PERMISSION' : 'EXCLUDED_ERROR';
  return o.attemptsExhausted ? 'EXCLUDED_ERROR' : null;
}

describe('Property 38: reason-code classification', () => {
  it('maps 404/403/exhausted outcomes from the final attempt (R14.1, R14.3, R14.4)', () => {
    fc.assert(
      fc.property(failureOutcomeArb, (o) => {
        expect(classifyReasonCode(o)).toBe(expectedFailureCode(o));
      }),
    );
  });

  it('404 and 403 take precedence even when the item also looks out of scope', () => {
    fc.assert(
      fc.property(
        fc.constantFrom(404, 403),
        fc.boolean(),
        healthArb,
        (httpStatus, attemptsExhausted, health) => {
          const o = { httpStatus, movedOutOfScope: true, attemptsExhausted, health };
          expect(classifyReasonCode(o)).toBe(expectedFailureCode(o));
        },
      ),
    );
  });

  it('a clean in-scope read has no reason code', () => {
    fc.assert(
      fc.property(fc.constantFrom(200, 204), healthArb, (httpStatus, health) => {
        expect(
          classifyReasonCode({ httpStatus, movedOutOfScope: false, attemptsExhausted: false, health }),
        ).toBeNull();
      }),
    );
  });

  // R14.2 / design Property 38: a successful read outside the Scope is recorded
  // with MOVED_OUT_OF_SCOPE. classifyReasonCode returns null instead (its doc
  // says "tracked separately"), which contradicts the requirement. Kept as
  // it.fails so it flips loudly once lib/ is fixed.
  it.fails('records MOVED_OUT_OF_SCOPE for a successful read outside the Scope (R14.2)', () => {
    fc.assert(
      fc.property(fc.constantFrom(200, 204), healthArb, (httpStatus, health) => {
        expect(
          classifyReasonCode({ httpStatus, movedOutOfScope: true, attemptsExhausted: false, health }),
        ).toBe('MOVED_OUT_OF_SCOPE');
      }),
    );
  });
});

// ---------------------------------------------------------------------------
// Reference model for the Completeness_Record
// ---------------------------------------------------------------------------

type Counts = Pick<
  CompletenessRecord,
  | 'itemsTotal'
  | 'itemsWithFullHistory'
  | 'itemsWithPartialHistory'
  | 'itemsExcludedPermission'
  | 'itemsExcludedError'
  | 'itemsDeletedOrMoved'
>;

/** R15.3 first-match-wins order, written independently of `categorize`. */
function referenceCounts(items: readonly ReferencedItem[]): Counts {
  const seen = new Set<string>();
  const c: Counts = {
    itemsTotal: 0,
    itemsWithFullHistory: 0,
    itemsWithPartialHistory: 0,
    itemsExcludedPermission: 0,
    itemsExcludedError: 0,
    itemsDeletedOrMoved: 0,
  };
  for (const it of items) {
    if (seen.has(it.sourceId)) continue;
    seen.add(it.sourceId);
    c.itemsTotal += 1;
    if (it.reasonCode === 'EXCLUDED_PERMISSION') c.itemsExcludedPermission += 1;
    else if (it.reasonCode === 'EXCLUDED_ERROR') c.itemsExcludedError += 1;
    else if (it.reasonCode === 'DELETED_OR_MOVED') c.itemsDeletedOrMoved += 1;
    else if (it.historyState === 'full') c.itemsWithFullHistory += 1;
    else c.itemsWithPartialHistory += 1;
  }
  return c;
}

function pick(r: CompletenessRecord): Counts {
  return {
    itemsTotal: r.itemsTotal,
    itemsWithFullHistory: r.itemsWithFullHistory,
    itemsWithPartialHistory: r.itemsWithPartialHistory,
    itemsExcludedPermission: r.itemsExcludedPermission,
    itemsExcludedError: r.itemsExcludedError,
    itemsDeletedOrMoved: r.itemsDeletedOrMoved,
  };
}

const ASOF = 1_700_000_000_000;

/** Unique items plus identical duplicate rows (overlapping input sets), shuffled. */
const itemsWithOverlapArb = fc
  .tuple(uniqueReferencedItemsArb, fc.array(fc.nat(), { maxLength: 15 }), fc.array(fc.nat(), { maxLength: 40 }))
  .map(([unique, dupIdx, keys]) => {
    const dups = unique.length === 0 ? [] : dupIdx.map((i) => unique[i % unique.length]!);
    const all = [...unique, ...dups];
    return all
      .map((value, i) => ({ value, key: keys[i] ?? 0, i }))
      .sort((a, b) => a.key - b.key || a.i - b.i)
      .map((x) => x.value);
  });

describe('Property 39: only referenced items are counted', () => {
  it('unreferenced candidates never contribute to any count', () => {
    fc.assert(
      fc.property(
        uniqueReferencedItemsArb,
        fc.array(fc.integer({ min: 0, max: 39 }), { maxLength: 20 }),
        fc.array(fc.integer({ min: 0, max: 39 }), { maxLength: 20 }),
        (candidates, ledgerIds, priorIds) => {
          const referencedIds = new Set([...ledgerIds, ...priorIds].map((n) => `wi-${n}`));
          const referenced = candidates.filter((c) => referencedIds.has(c.sourceId));
          const record = reconcileCompleteness({ asOf: ASOF, items: referenced });
          expect(pick(record)).toEqual(referenceCounts(referenced));
          expect(record.itemsTotal).toBe(referenced.length);
          // Adding no-op information (dropping unreferenced) is the caller's job:
          // the record must equal one built from the referenced ids only.
          const again = reconcileCompleteness({
            asOf: ASOF,
            items: candidates.filter((c) => referencedIds.has(c.sourceId)).reverse(),
          });
          expect(pick(again)).toEqual(pick(record));
        },
      ),
    );
  });

  it('an empty referenced set yields zero for every count', () => {
    const record = reconcileCompleteness({ asOf: ASOF, items: [] });
    expect(pick(record)).toEqual(referenceCounts([]));
  });
});

describe('Property 40: completeness reconciles', () => {
  it('counts distinct IDs, one category each, and the five counts sum to items_total', () => {
    fc.assert(
      fc.property(itemsWithOverlapArb, (items) => {
        const record = reconcileCompleteness({ asOf: ASOF, items });
        const expected = referenceCounts(items);
        expect(pick(record)).toEqual(expected);
        expect(record.itemsTotal).toBe(new Set(items.map((i) => i.sourceId)).size);
        expect(
          record.itemsWithFullHistory +
            record.itemsWithPartialHistory +
            record.itemsExcludedPermission +
            record.itemsExcludedError +
            record.itemsDeletedOrMoved,
        ).toBe(record.itemsTotal);
        expect(reconciles(record)).toBe(true);
      }),
    );
  });

  it('categorize follows the R15.3 order for every field combination', () => {
    const catFor = (i: ReferencedItem): string => {
      if (i.reasonCode === 'EXCLUDED_PERMISSION') return 'items_excluded_permission';
      if (i.reasonCode === 'EXCLUDED_ERROR') return 'items_excluded_error';
      if (i.reasonCode === 'DELETED_OR_MOVED') return 'items_deleted_or_moved';
      return i.historyState === 'full' ? 'items_with_full_history' : 'items_with_partial_history';
    };
    fc.assert(
      fc.property(
        fc.constantFrom<'full' | 'partial'>('full', 'partial'),
        fc.constantFrom<'member' | 'unknown'>('member', 'unknown'),
        reasonCodeArb,
        (historyState, membership, reasonCode) => {
          const item = { sourceId: 'x', historyState, membership, reasonCode };
          expect(categorize(item)).toBe(catFor(item));
        },
      ),
    );
  });

  it('reconciles() rejects records whose counts do not sum or whose ratio is out of range', () => {
    fc.assert(
      fc.property(itemsWithOverlapArb, fc.integer({ min: 1, max: 5 }), (items, delta) => {
        const record = reconcileCompleteness({ asOf: ASOF, items });
        expect(reconciles({ ...record, itemsTotal: record.itemsTotal + delta })).toBe(false);
        expect(reconciles({ ...record, itemsWithPartialHistory: record.itemsWithPartialHistory + delta })).toBe(false);
        expect(reconciles({ ...record, completenessRatio: 1 + delta / 10 })).toBe(false);
        expect(reconciles({ ...record, completenessRatio: -delta / 10 })).toBe(false);
      }),
    );
  });
});

describe('Property 41: completeness ratio is bounded', () => {
  it('lies in [0, 1] and equals full/total (to 4 dp) for any record', () => {
    fc.assert(
      fc.property(itemsWithOverlapArb, fc.boolean(), (items, invalidSnapshot) => {
        const record = reconcileCompleteness({ asOf: ASOF, items, invalidSnapshot });
        expect(record.completenessRatio).toBeGreaterThanOrEqual(0);
        expect(record.completenessRatio).toBeLessThanOrEqual(1);
        const c = referenceCounts(items);
        if (c.itemsTotal > 0) {
          expect(Math.abs(record.completenessRatio - c.itemsWithFullHistory / c.itemsTotal)).toBeLessThan(1e-4);
        } else {
          expect(record.completenessRatio).toBe(invalidSnapshot ? 0 : 1);
        }
      }),
    );
  });

  it('is exactly 1 when every item has full history and none is excluded', () => {
    fc.assert(
      fc.property(uniqueReferencedItemsArb, (items) => {
        const clean = items.map((i) => ({ ...i, historyState: 'full' as const, reasonCode: null }));
        expect(reconcileCompleteness({ asOf: ASOF, items: clean }).completenessRatio).toBe(1);
      }),
    );
  });
});

describe('Property 42: completeness ratio is monotone', () => {
  it('converting one non-full item to Full_History never lowers the ratio', () => {
    fc.assert(
      fc.property(
        uniqueReferencedItemsArb.filter((items) => items.length > 0),
        fc.nat(),
        (items, idx) => {
          const before = reconcileCompleteness({ asOf: ASOF, items });
          const target = items[idx % items.length]!;
          const upgraded = items.map((i) =>
            i === target ? { ...i, historyState: 'full' as const, reasonCode: null } : i,
          );
          const after = reconcileCompleteness({ asOf: ASOF, items: upgraded });
          expect(after.itemsTotal).toBe(before.itemsTotal);
          expect(after.completenessRatio).toBeGreaterThanOrEqual(before.completenessRatio);
          const wasFull = referenceCounts([target]).itemsWithFullHistory === 1;
          expect(after.itemsWithFullHistory).toBe(before.itemsWithFullHistory + (wasFull ? 0 : 1));
        },
      ),
    );
  });
});

// Keep the shared arbitrary referenced so unused-import lint stays quiet.
void reasonCodeArb;
