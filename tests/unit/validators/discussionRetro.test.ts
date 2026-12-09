/**
 * The Discussion signals retro request body is an allow-list: keys, fixed
 * categories, Iteration id, Sprint name. Synthetic data only.
 */
import { describe, it, expect } from 'vitest';
import { discussionRetroBodySchema } from '@/lib/validators/discussionRetro';
import { SIGNAL_CATEGORIES } from '@/lib/diagnostics/signals/categories';

const valid = () => ({
  iterationId: 'it-2',
  sprintName: 'Sprint B',
  categories: [{ category: 'Carryover', ticketKeys: ['TST-1', 'TST-2'] }],
});

describe('discussionRetroBodySchema', () => {
  it('accepts the allowed shape', () => {
    expect(discussionRetroBodySchema.safeParse(valid()).success).toBe(true);
  });

  it.each([
    ['top level', (b: any) => ({ ...b, observation: 'free text' })],
    ['top level evidence', (b: any) => ({ ...b, evidence: 'free text' })],
    ['top level file name', (b: any) => ({ ...b, fileName: 'Signals.csv' })],
    ['category entry', (b: any) => ({ ...b, categories: [{ ...b.categories[0], question: 'Why?' }] })],
    ['category entry raw category', (b: any) => ({ ...b, categories: [{ ...b.categories[0], categoryRaw: 'carry over' }] })],
    ['category entry data gap', (b: any) => ({ ...b, categories: [{ ...b.categories[0], gap: 'none' }] })],
  ])('rejects an extra text field (%s)', (_name, mutate) => {
    expect(discussionRetroBodySchema.safeParse(mutate(valid())).success).toBe(false);
  });

  it('rejects a ticket key entry that is an object carrying text', () => {
    const body = valid();
    (body.categories[0] as any).ticketKeys = [{ key: 'TST-1', text: 'free text' }];
    expect(discussionRetroBodySchema.safeParse(body).success).toBe(false);
  });

  it('rejects a category outside the fixed list (never accepts raw text)', () => {
    const body = valid();
    body.categories[0]!.category = 'my own words';
    expect(discussionRetroBodySchema.safeParse(body).success).toBe(false);
  });

  it.each(['tst-1', 'TST-', 'TST-1 extra words', '1ABC-2', 'TST-1\nobservation', 'A'.repeat(60) + '-1'])(
    'rejects the invalid ticket key %j',
    (key) => {
      const body = valid();
      body.categories[0]!.ticketKeys = [key];
      expect(discussionRetroBodySchema.safeParse(body).success).toBe(false);
    },
  );

  it('rejects more than 15 categories, duplicate categories and empty lists', () => {
    const many = {
      ...valid(),
      categories: [...SIGNAL_CATEGORIES, 'Carryover'].map((category) => ({ category, ticketKeys: ['TST-1'] })),
    };
    expect(discussionRetroBodySchema.safeParse(many).success).toBe(false);
    const dup = { ...valid(), categories: [valid().categories[0], valid().categories[0]] };
    expect(discussionRetroBodySchema.safeParse(dup).success).toBe(false);
    expect(discussionRetroBodySchema.safeParse({ ...valid(), categories: [] }).success).toBe(false);
    expect(
      discussionRetroBodySchema.safeParse({ ...valid(), categories: [{ category: 'Carryover', ticketKeys: [] }] }).success,
    ).toBe(false);
  });

  it('accepts all 15 categories and rejects more than 500 keys in total', () => {
    const all = SIGNAL_CATEGORIES.map((category) => ({ category, ticketKeys: ['TST-1'] }));
    expect(discussionRetroBodySchema.safeParse({ ...valid(), categories: all }).success).toBe(true);

    const keys = (from: number, n: number) => Array.from({ length: n }, (_, i) => `TST-${from + i}`);
    const exactly = [
      { category: 'Carryover', ticketKeys: keys(1, 250) },
      { category: 'Other', ticketKeys: keys(1000, 250) },
    ];
    expect(discussionRetroBodySchema.safeParse({ ...valid(), categories: exactly }).success).toBe(true);
    const over = [
      { category: 'Carryover', ticketKeys: keys(1, 250) },
      { category: 'Other', ticketKeys: keys(1000, 251) },
    ];
    expect(discussionRetroBodySchema.safeParse({ ...valid(), categories: over }).success).toBe(false);
  });

  it('de-duplicates keys per category and orders categories by the fixed list', () => {
    const parsed = discussionRetroBodySchema.parse({
      ...valid(),
      categories: [
        { category: 'Other', ticketKeys: ['TST-9'] },
        { category: 'Carryover', ticketKeys: ['TST-1', 'TST-1', 'TST-2'] },
      ],
    });
    expect(parsed.categories).toEqual([
      { category: 'Carryover', ticketKeys: ['TST-1', 'TST-2'] },
      { category: 'Other', ticketKeys: ['TST-9'] },
    ]);
  });

  it('limits and cleans the Sprint name and Iteration id', () => {
    expect(discussionRetroBodySchema.safeParse({ ...valid(), sprintName: '' }).success).toBe(false);
    expect(discussionRetroBodySchema.safeParse({ ...valid(), sprintName: 'x'.repeat(101) }).success).toBe(false);
    expect(discussionRetroBodySchema.safeParse({ ...valid(), sprintName: 'a\u0000b' }).success).toBe(false);
    expect(discussionRetroBodySchema.safeParse({ ...valid(), iterationId: 'has space' }).success).toBe(false);
    expect(discussionRetroBodySchema.safeParse({ ...valid(), iterationId: undefined }).success).toBe(false);
  });
});
