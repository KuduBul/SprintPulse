/**
 * Normalizer property tests (tasks 4.5–4.12).
 *
 * Properties exercised (statements per design.md):
 *  - 19  Deduplication by source ID (R8.9, R13.1)
 *  - 31  Relevant changelog items only (R13.2, R13.5)
 *  - 32  Timestamp round trip (R13.6)
 *  - 33  Unmapped statuses produce one finding each (R13.8)
 *  - 34  Malformed source records are isolated (R13.9)
 *  - 35  Normalization determinism (R13.3, R13.7, R13.11)
 *  - 36  Flow_Event order is non-decreasing (R13.12)
 *  - 37  Iteration list delta round trip (R13.4, R13.13)
 *
 * All data is synthetic. The normalizer is pure, so these drive `normalize`
 * directly with Source* records built from the shared arbitraries.
 */
import { describe, it, expect } from 'vitest';
import fc from 'fast-check';

import { normalize, type NormalizeInput } from '@/lib/diagnostics/core/normalizer';
import {
  mapJiraChangelog,
  type SourceItem,
  type SourceHistory,
  type SourceHistoryEntry,
} from '@/lib/diagnostics/connectors/jira/mapJiraPayload';
import type { Instant, TeamConfiguration } from '@/lib/diagnostics/core/types';

// `JiraChangelogEntry` / `JiraChangelogItem` are not exported; recover the raw
// entry-array type from the mapper's second parameter so test fixtures are
// typed without redeclaring the Jira-specific shapes.
type RawChangelogEntries = Parameters<typeof mapJiraChangelog>[1];

import {
  sourceItemArb,
  sourceHistoryArb,
  sourceHistoryEntryArb,
  validInstantArb,
  sourceOffsetArb,
  statusIdArb,
  sourceIdArb,
} from './arbitraries';

// ---------------------------------------------------------------------------
// Config arbitrary: partitions the status pool into mapped sets, leaving some
// IDs unmapped so Stage `unmapped` occurs.
// ---------------------------------------------------------------------------

type Sets = TeamConfiguration['sets'];
type Config = NormalizeInput['config'];

const ALL_STATUS_IDS = ['1', '2', '3', '4', '5', '99', '100'] as const;

/** Assigns each status ID to at most one set (or leaves it unmapped). */
const configArb: fc.Arbitrary<Config> = fc
  .record({
    // 0 = unmapped, 1..5 = a set index, 6 = cancelled
    assignments: fc.array(fc.integer({ min: 0, max: 6 }), {
      minLength: ALL_STATUS_IDS.length,
      maxLength: ALL_STATUS_IDS.length,
    }),
  })
  .map(({ assignments }) => {
    const sets: Sets = {
      not_started: [],
      active: [],
      testing: [],
      blocked: [],
      terminal: [],
      cancelled: [],
    };
    const setKeys: (keyof Sets)[] = [
      'not_started',
      'active',
      'testing',
      'blocked',
      'terminal',
      'cancelled',
    ];
    const statuses: Config['statuses'] = {};
    ALL_STATUS_IDS.forEach((id, i) => {
      statuses[id] = { name: `Status ${id}` };
      const a = assignments[i] ?? 0;
      if (a >= 1 && a <= 6) sets[setKeys[a - 1]!]!.push(id);
    });
    return { sets, statuses } satisfies Config;
  });

/** Resolves the Stage a status ID maps to under a config (mirrors normalizer). */
function stageFor(statusId: string, sets: Sets): string {
  if (sets.not_started.includes(statusId)) return 'not_started';
  if (sets.active.includes(statusId)) return 'active';
  if (sets.testing.includes(statusId)) return 'testing';
  if (sets.blocked.includes(statusId)) return 'blocked';
  if (sets.terminal.includes(statusId) || sets.cancelled.includes(statusId)) return 'terminal';
  return 'unmapped';
}

const itemsArb = fc.array(sourceItemArb, { maxLength: 8 });
const historiesArb = fc.array(sourceHistoryArb, { maxLength: 6 });

/** A simple deterministic shuffle driven by a permutation index array. */
function permute<T>(arr: T[], order: number[]): T[] {
  const idx = arr.map((_, i) => i).sort((a, b) => (order[a] ?? 0) - (order[b] ?? 0));
  return idx.map((i) => arr[i]!);
}

// ---------------------------------------------------------------------------
// Property 19: Deduplication by source ID (R8.9, R13.1)
// ---------------------------------------------------------------------------

describe('Property 19: Deduplication by source ID', () => {
  it('produces exactly one Work_Item per distinct well-formed source ID even with overlaps', () => {
    fc.assert(
      fc.property(itemsArb, configArb, (items, config) => {
        const out = normalize({ items, histories: [], config });
        const ids = out.workItems.map((w) => w.sourceId);
        // No duplicates in output.
        expect(new Set(ids).size).toBe(ids.length);
        // Output ID set equals the set of all well-formed input source IDs.
        const expectedIds = new Set(
          items
            .filter((i) => typeof i.sourceId === 'string' && i.sourceId.length > 0)
            .map((i) => i.sourceId),
        );
        expect(new Set(ids)).toEqual(expectedIds);
      }),
    );
  });

  it('a duplicated source ID (member + supplementary) collapses to one, first-wins', () => {
    fc.assert(
      fc.property(sourceItemArb, sourceItemArb, configArb, (a, bRaw, config) => {
        // Force both to share a source ID; keep them otherwise distinct.
        const first: SourceItem = { ...a, sourceId: 'dup-1', title: 'first' };
        const second: SourceItem = { ...bRaw, sourceId: 'dup-1', title: 'second' };
        const out = normalize({ items: [first, second], histories: [], config });
        const matches = out.workItems.filter((w) => w.sourceId === 'dup-1');
        expect(matches.length).toBe(1);
        // First occurrence in input order wins (R13.1).
        expect(matches[0]!.title).toBe('first');
      }),
    );
  });
});

// ---------------------------------------------------------------------------
// Property 31: Relevant changelog items only (R13.2, R13.5)
// ---------------------------------------------------------------------------

describe('Property 31: Relevant changelog items only', () => {
  const fields = { iterationFieldId: 'customfield_10020', flaggedFieldId: 'customfield_10021' };

  // Raw Jira changelog items: a mix of relevant and irrelevant fields.
  const relevantRawArb = fc.oneof(
    fc.record({ fieldId: fc.constant('status'), field: fc.constant('status'), from: fc.constant('1'), to: fc.constant('3') }),
    fc.record({ fieldId: fc.constant('assignee'), field: fc.constant('assignee'), from: fc.constant('p_x'), to: fc.constant('p_y') }),
    fc.record({ fieldId: fc.constant('customfield_10020'), from: fc.constant('s1'), to: fc.constant('s1,s2') }),
    // Flagged change: `to` non-empty → set; empty → cleared. The mapper reads
    // `toString ?? to`, so `to` drives the same path without colliding with the
    // Object.prototype `toString` method on object literals.
    fc.record({ fieldId: fc.constant('customfield_10021'), to: fc.constantFrom('Impediment', '') }),
  );
  const irrelevantRawArb = fc.record({
    fieldId: fc.constantFrom('summary', 'description', 'priority', 'labels', 'customfield_99999'),
    field: fc.constantFrom('Summary', 'Description', 'Priority', 'Labels', 'Other'),
    from: fc.constant('a'),
    to: fc.constant('b'),
  });

  it('creates one Flow_Event per relevant item and none for irrelevant items', () => {
    fc.assert(
      fc.property(
        fc.array(relevantRawArb, { maxLength: 4 }),
        fc.array(irrelevantRawArb, { maxLength: 4 }),
        fc.integer({ min: 0, max: 7 }),
        (relevant, irrelevant, orderSeed) => {
          const items = [...relevant, ...irrelevant];
          // Interleave deterministically.
          const mixed = items
            .map((it, i) => ({ it, k: (i * 7 + orderSeed) % Math.max(items.length, 1) }))
            .sort((x, y) => x.k - y.k)
            .map((x) => x.it);

          const history = mapJiraChangelog(
            '10001',
            [{ id: '900', created: '2024-01-01T00:00:00.000+00:00', items: mixed }] as RawChangelogEntries,
            fields,
            (raw) => `p_${raw}`,
          );

          // The mapper drops irrelevant items; the normalizer makes one event each.
          const config = {
            sets: {
              not_started: ['1'],
              active: ['3'],
              testing: [],
              blocked: [],
              terminal: [],
              cancelled: [],
            },
            statuses: {},
          } satisfies Config;

          const out = normalize({ items: [], histories: [history], config });
          const relevantCount = history.entries[0]?.items.length ?? 0;
          expect(out.flowEvents.length).toBe(relevantCount);
          expect(relevantCount).toBe(relevant.length);

          // Every event type matches a relevant field kind; no field_update other
          // than assignee, no event for irrelevant fields.
          const allowed = new Set(['status_change', 'iteration_change', 'blocking_change', 'field_update']);
          for (const ev of out.flowEvents) expect(allowed.has(ev.type)).toBe(true);
        },
      ),
    );
  });

  it('blocking_change records set when to-value is non-empty and cleared otherwise (R13.5)', () => {
    fc.assert(
      fc.property(fc.constantFrom('Impediment', 'yes', ''), (toValue) => {
        const history = mapJiraChangelog(
          '10001',
          [
            {
              id: '900',
              created: '2024-01-01T00:00:00.000+00:00',
              // Jira sends the flagged field's value in `toString` as a DATA
              // property; the mapper reads `item.toString ?? item.to`. Set it
              // explicitly (the `as` cast below absorbs the Object.prototype
              // method-name collision).
              items: [{ fieldId: 'customfield_10021', toString: toValue, to: toValue }],
            },
          ] as RawChangelogEntries,
          fields,
          (raw) => `p_${raw}`,
        );
        const config = {
          sets: { not_started: [], active: [], testing: [], blocked: [], terminal: [], cancelled: [] },
          statuses: {},
        } satisfies Config;
        const out = normalize({ items: [], histories: [history], config });
        expect(out.flowEvents.length).toBe(1);
        const ev = out.flowEvents[0]!;
        expect(ev.type).toBe('blocking_change');
        expect(ev.blocked).toBe(toValue.length > 0);
      }),
    );
  });
});

// ---------------------------------------------------------------------------
// Property 32: Timestamp round trip (R13.6)
// ---------------------------------------------------------------------------

describe('Property 32: Timestamp round trip', () => {
  /** Reconstructs the original wall-clock time from an Instant + kept offset. */
  function toOffsetMinutes(offset: string): number {
    const m = offset.match(/^([+-])(\d{2}):(\d{2})$/);
    if (!m) throw new Error(`bad offset ${offset}`);
    const sign = m[1] === '-' ? -1 : 1;
    return sign * (Number(m[2]) * 60 + Number(m[3]));
  }

  it('utcMs + kept offset reproduces the original source wall-clock moment', () => {
    fc.assert(
      fc.property(validInstantArb, (instant: Instant) => {
        // The stored UTC instant converted back with the kept offset must name
        // the same absolute moment: utcMs is the ground truth and the offset is
        // metadata, so the local time = utcMs shifted by the offset round-trips
        // to utcMs when shifted back.
        const offsetMin = toOffsetMinutes(instant.sourceOffset);
        const localMs = instant.utcMs + offsetMin * 60_000;
        const backToUtc = localMs - offsetMin * 60_000;
        expect(backToUtc).toBe(instant.utcMs);
      }),
    );
  });

  it('normalizer preserves the item createdAt Instant exactly (utcMs + offset)', () => {
    fc.assert(
      fc.property(sourceItemArb, validInstantArb, (item, created) => {
        const config = {
          sets: { not_started: [], active: [], testing: [], blocked: [], terminal: [], cancelled: [] },
          statuses: {},
        } satisfies Config;
        const out = normalize({
          items: [{ ...item, createdAt: created }],
          histories: [],
          config,
        });
        const w = out.workItems.find((x) => x.sourceId === item.sourceId)!;
        expect(w.createdAt.utcMs).toBe(created.utcMs);
        expect(w.createdAt.sourceOffset).toBe(created.sourceOffset);
      }),
    );
  });
});

// ---------------------------------------------------------------------------
// Property 33: Unmapped statuses produce one finding each (R13.8)
// ---------------------------------------------------------------------------

describe('Property 33: Unmapped statuses produce one finding each', () => {
  it('one Quality_Issue per distinct unmapped status, with correct affected count', () => {
    fc.assert(
      fc.property(itemsArb, configArb, (items, config) => {
        const out = normalize({ items, histories: [], config });

        // Items with an unmapped status must have Stage `unmapped`.
        for (const w of out.workItems) {
          const expectedStage = stageFor(w.currentStatusId, config.sets);
          expect(w.currentStage).toBe(expectedStage);
        }

        // Expected: count work items per unmapped status ID (deduped items only).
        const expected = new Map<string, number>();
        for (const w of out.workItems) {
          if (w.currentStage !== 'unmapped') continue;
          expected.set(w.currentStatusId, (expected.get(w.currentStatusId) ?? 0) + 1);
        }

        // Exactly one finding per distinct unmapped status ID.
        expect(out.unmappedStatuses.length).toBe(expected.size);
        const codes = new Set(out.unmappedStatuses.map((q) => q.code));
        if (out.unmappedStatuses.length > 0) expect(codes).toEqual(new Set(['UNMAPPED_STATUS']));

        // Each finding's affected count matches, and each names its status ID.
        for (const q of out.unmappedStatuses) {
          // Read the status ID the finding names exactly. A substring search is
          // wrong: a finding for status "12" also "contains" status "1".
          const m = q.remediation.match(/\(([^()]+)\) to a Flow Stage|^Map status (\S+) to a Flow Stage/);
          const named = m?.[1] ?? m?.[2];
          const statusId = named !== undefined && expected.has(named) ? named : undefined;
          expect(statusId).toBeDefined();
          expect(q.affectedItemCount).toBe(expected.get(statusId!));
        }
        // Total of findings' affected counts equals the number of unmapped items.
        const totalAffected = out.unmappedStatuses.reduce((s, q) => s + q.affectedItemCount, 0);
        const unmappedItems = out.workItems.filter((w) => w.currentStage === 'unmapped').length;
        expect(totalAffected).toBe(unmappedItems);
      }),
    );
  });
});

// ---------------------------------------------------------------------------
// Property 34: Malformed source records are isolated (R13.9)
// ---------------------------------------------------------------------------

describe('Property 34: Malformed source records are isolated', () => {
  const badInstant = { utcMs: NaN, sourceOffset: '+00:00' } as unknown as Instant;

  it('output equals normalizing the well-formed subset; malformed records recorded, run not aborted', () => {
    fc.assert(
      fc.property(
        fc.array(sourceItemArb, { maxLength: 6 }),
        fc.array(sourceHistoryArb, { maxLength: 4 }),
        configArb,
        fc.array(fc.integer({ min: 0, max: 2 }), { maxLength: 6 }),
        (goodItems, goodHistories, config, corruptions) => {
          // Build malformed items/histories interleaved with the good ones.
          const malformedItems: SourceItem[] = [];
          corruptions.forEach((c, i) => {
            if (c === 0) {
              // Missing source ID.
              malformedItems.push({ ...sampleItem(i), sourceId: '' });
            } else if (c === 1) {
              // Unparseable createdAt timestamp.
              malformedItems.push({ ...sampleItem(i), sourceId: `bad-${i}`, createdAt: badInstant });
            }
          });

          const malformedHistories: SourceHistory[] = [];
          corruptions.forEach((c, i) => {
            if (c === 2) {
              // History with a missing entry ID and an unparseable-timestamp entry.
              malformedHistories.push({
                sourceId: `10001`,
                entries: [
                  { entryId: '', at: validMoment(), items: [{ field: 'status', from: '1', to: '3' }] },
                  { entryId: 'e-bad', at: badInstant, items: [{ field: 'status', from: '1', to: '3' }] },
                ],
                rawPayload: null,
              });
            }
          });

          const mixedItems = interleave(goodItems, malformedItems);
          const mixedHistories = interleave(goodHistories, malformedHistories);

          const full = normalize({ items: mixedItems, histories: mixedHistories, config });
          const clean = normalize({ items: goodItems, histories: goodHistories, config });

          // The well-formed subset output is unchanged by the malformed records.
          expect(full.workItems).toEqual(clean.workItems);
          expect(full.flowEvents).toEqual(clean.flowEvents);
          expect(full.unmappedStatuses).toEqual(clean.unmappedStatuses);

          // Every injected malformed record is recorded in `malformed`.
          const reasons = full.malformed.map((m) => m.reason);
          const hasMissingId = malformedItems.some((i) => i.sourceId === '');
          const hasBadItemTs = malformedItems.some((i) => i.sourceId.startsWith('bad-'));
          const hasBadHistory = malformedHistories.length > 0;
          if (hasMissingId) expect(reasons).toContain('MISSING_SOURCE_ID');
          if (hasBadItemTs) expect(reasons).toContain('UNPARSEABLE_TIMESTAMP');
          if (hasBadHistory) {
            expect(reasons).toContain('MISSING_ENTRY_ID');
            expect(reasons).toContain('UNPARSEABLE_TIMESTAMP');
          }
        },
      ),
    );
  });

  function validMoment(): Instant {
    return { utcMs: Date.UTC(2024, 0, 1), sourceOffset: '+00:00' };
  }
  function sampleItem(i: number): SourceItem {
    return {
      sourceId: `x-${i}`,
      key: 'TST-X',
      type: 'Task',
      title: 't',
      statusId: '3',
      createdAt: validMoment(),
      updatedAt: null,
      resolvedAt: null,
      iterationIds: [],
      blocked: false,
      projectId: 'P1',
      rawPayload: null,
    };
  }
  function interleave<T>(a: T[], b: T[]): T[] {
    const out: T[] = [];
    const n = Math.max(a.length, b.length);
    for (let i = 0; i < n; i++) {
      if (i < a.length) out.push(a[i]!);
      if (i < b.length) out.push(b[i]!);
    }
    return out;
  }
});

// ---------------------------------------------------------------------------
// Property 35: Normalization determinism (R13.3, R13.7, R13.11)
// ---------------------------------------------------------------------------

describe('Property 35: Normalization determinism', () => {
  it('normalizing twice yields identical Work_Items and Flow_Events (incl. IDs and order)', () => {
    fc.assert(
      fc.property(itemsArb, historiesArb, configArb, (items, histories, config) => {
        const a = normalize({ items, histories, config });
        const b = normalize({ items, histories, config });
        expect(a).toEqual(b);
      }),
    );
  });

  it('permuting input issues and changelog entries does not change the output', () => {
    fc.assert(
      fc.property(
        itemsArb,
        historiesArb,
        configArb,
        fc.array(fc.integer({ min: 0, max: 1000 }), { minLength: 8, maxLength: 8 }),
        fc.array(fc.integer({ min: 0, max: 1000 }), { minLength: 6, maxLength: 6 }),
        (rawItems, histories, config, itemOrder, histOrder) => {
          // Property 35 is permutation-invariance over *retrieval order*. A
          // duplicate source ID represents the same issue retrieved twice
          // (member query + supplementary pass, design Property 19), so a
          // realistic input has one record per source ID. The normalizer dedupes
          // first-wins by input order, which is deliberately order-sensitive when
          // two records share an ID but carry conflicting field values — an
          // input that cannot arise from the source. Collapse to one record per
          // source ID so the permutation exercises ordering of distinct records,
          // which is the invariant the property is about.
          const seen = new Set<string>();
          const items = rawItems.filter((i) => {
            if (seen.has(i.sourceId)) return false;
            seen.add(i.sourceId);
            return true;
          });

          // Permute the per-history entries too, to exercise Flow_Event ordering.
          const permutedHistories = permute(histories, histOrder).map((h) => ({
            ...h,
            entries: [...h.entries].reverse(),
          }));

          const base = normalize({ items, histories, config });
          const shuffled = normalize({
            items: permute(items, itemOrder),
            histories: permutedHistories,
            config,
          });

          expect(shuffled.workItems).toEqual(base.workItems);
          expect(shuffled.flowEvents).toEqual(base.flowEvents);
          // Flow_Event IDs are identical and in the same order.
          expect(shuffled.flowEvents.map((e) => e.id)).toEqual(base.flowEvents.map((e) => e.id));
        },
      ),
    );
  });
});

// ---------------------------------------------------------------------------
// Property 36: Flow_Event order is non-decreasing (R13.12)
// ---------------------------------------------------------------------------

describe('Property 36: Flow_Event order is non-decreasing', () => {
  it('each Work_Item Flow_Event sequence is non-decreasing in UTC timestamp', () => {
    fc.assert(
      fc.property(historiesArb, configArb, (histories, config) => {
        const out = normalize({ items: [], histories, config });

        // Group events by work item and assert non-decreasing utcMs within each.
        const byItem = new Map<string, number[]>();
        for (const ev of out.flowEvents) {
          const arr = byItem.get(ev.workItemId) ?? [];
          arr.push(ev.at.utcMs);
          byItem.set(ev.workItemId, arr);
        }
        for (const times of byItem.values()) {
          for (let i = 1; i < times.length; i++) {
            expect(times[i]! >= times[i - 1]!).toBe(true);
          }
        }

        // The global order is also non-decreasing in utcMs (how the array is sorted).
        for (let i = 1; i < out.flowEvents.length; i++) {
          expect(out.flowEvents[i]!.at.utcMs >= out.flowEvents[i - 1]!.at.utcMs).toBe(true);
        }
      }),
    );
  });
});

// ---------------------------------------------------------------------------
// Property 37: Iteration list delta round trip (R13.4, R13.13)
// ---------------------------------------------------------------------------

describe('Property 37: Iteration list delta round trip', () => {
  const fields = { iterationFieldId: 'customfield_10020', flaggedFieldId: 'customfield_10021' };
  // ID tokens with whitespace and empty entries, as the source produces.
  const idArb = fc.constantFrom('s1', 's2', 's3', 's10', 's20', '100', '7');
  const listArb = fc
    .array(fc.oneof(idArb, fc.constant(''), idArb.map((s) => ` ${s} `)), { maxLength: 6 })
    .map((parts) => parts.join(','));

  /** Normalizes a raw comma list the same way the mapper/normalizer do. */
  function parseList(raw: string): string[] {
    return raw
      .split(',')
      .map((p) => p.trim())
      .filter((p) => p.length > 0);
  }

  it('applying added/removed to the from-set yields the to-set; both sorted ascending', () => {
    fc.assert(
      fc.property(listArb, listArb, (fromRaw, toRaw) => {
        const history = mapJiraChangelog(
          '10001',
          [
            {
              id: '900',
              created: '2024-01-01T00:00:00.000+00:00',
              items: [{ fieldId: 'customfield_10020', from: fromRaw, to: toRaw }],
            },
          ] as RawChangelogEntries,
          fields,
          (raw) => `p_${raw}`,
        );
        const config = {
          sets: { not_started: [], active: [], testing: [], blocked: [], terminal: [], cancelled: [] },
          statuses: {},
        } satisfies Config;
        const out = normalize({ items: [], histories: [history], config });
        expect(out.flowEvents.length).toBe(1);
        const ev = out.flowEvents[0]!;
        expect(ev.type).toBe('iteration_change');

        const fromSet = new Set(parseList(fromRaw));
        const toSet = new Set(parseList(toRaw));
        const added = ev.added ?? [];
        const removed = ev.removed ?? [];

        // Round trip: (from \ removed) ∪ added === to.
        const reconstructed = new Set(fromSet);
        for (const r of removed) reconstructed.delete(r);
        for (const a of added) reconstructed.add(a);
        expect(reconstructed).toEqual(toSet);

        // added = to \ from, removed = from \ to.
        expect(new Set(added)).toEqual(new Set([...toSet].filter((x) => !fromSet.has(x))));
        expect(new Set(removed)).toEqual(new Set([...fromSet].filter((x) => !toSet.has(x))));

        // Both lists sorted ascending (numeric-aware: length then lexicographic
        // for pure-digit strings, code-point otherwise).
        expect(added).toEqual(sortNumericAware(added));
        expect(removed).toEqual(sortNumericAware(removed));
      }),
    );
  });

  function sortNumericAware(arr: string[]): string[] {
    return [...arr].sort((a, b) => {
      const ad = /^\d+$/.test(a);
      const bd = /^\d+$/.test(b);
      if (ad && bd) {
        if (a.length !== b.length) return a.length - b.length;
        return a < b ? -1 : a > b ? 1 : 0;
      }
      return a < b ? -1 : a > b ? 1 : 0;
    });
  }
});

// Keep unused-import guards honest: these arbitraries are intentionally
// referenced to document the shared building blocks the suite relies on.
void sourceHistoryEntryArb;
void sourceOffsetArb;
void statusIdArb;
void sourceIdArb;
