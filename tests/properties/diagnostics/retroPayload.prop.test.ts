/** FX-P19: the retro request carries no signal text. */
import { describe, it, expect } from 'vitest';
import fc from 'fast-check';
import { buildRetroPayload } from '@/lib/diagnostics/signals/retroPayload';
import { discussionRetroBodySchema } from '@/lib/validators/discussionRetro';
import { SIGNAL_CATEGORIES, TICKET_KEY_PATTERN } from '@/lib/diagnostics/signals/categories';
import type { SignalRow } from '@/lib/diagnostics/signals/parseSignalsCsv';

const key = fc.oneof(
  fc.stringMatching(/^[A-Z][A-Z0-9_]{0,8}-[0-9]{1,5}$/),
  fc.string({ maxLength: 20 }),
);
const text = fc.string({ minLength: 8, maxLength: 60 }).map((s) => `~T~${s}`);

const rowArb = fc.record({
  ticketKey: key,
  category: fc.constantFrom(...SIGNAL_CATEGORIES),
  categoryRaw: text,
  observation: text,
  question: text,
  evidence: text,
  gap: text,
});

describe('FX-P19', () => {
  it('request holds only valid keys and fixed categories, and passes the strict schema', () => {
    fc.assert(
      fc.property(fc.array(rowArb, { maxLength: 120 }), (generated) => {
        const rows = generated.map((r, i) => ({ ...r, rowNumber: i + 1, isKnownCategory: true }) as SignalRow);
        const payload = buildRetroPayload(rows);
        const body = { iterationId: 'it-1', sprintName: 'Sprint', categories: payload.categories };
        const json = JSON.stringify(body);
        for (const r of generated) {
          for (const t of [r.categoryRaw, r.observation, r.question, r.evidence, r.gap]) {
            expect(json).not.toContain(t);
          }
        }
        for (const c of payload.categories) {
          expect(SIGNAL_CATEGORIES).toContain(c.category);
          for (const k of c.ticketKeys) expect(TICKET_KEY_PATTERN.test(k)).toBe(true);
        }
        if (payload.categories.length > 0 && !payload.tooMany) {
          expect(discussionRetroBodySchema.safeParse(body).success).toBe(true);
        }
      }),
      { numRuns: 100 },
    );
  });
});
