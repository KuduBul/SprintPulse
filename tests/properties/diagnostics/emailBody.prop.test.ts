/**
 * Property: any field text appears escaped in the email HTML (no raw '<' from
 * input) and unchanged in the plain text. Synthetic data only.
 */
import { describe, expect, it } from 'vitest';
import fc from 'fast-check';
import { buildEmail, buildSummaryEmail, escapeHtml } from '@/lib/diagnostics/signals/emailBody';
import type { SignalRow } from '@/lib/diagnostics/signals/parseSignalsCsv';

const fieldText = fc.oneof(
  fc.string({ maxLength: 40 }),
  fc.stringMatching(/^[<>&"'a-z \n]{0,30}$/),
);

function make(obs: string, q: string, e: string, g: string): SignalRow {
  return {
    rowNumber: 1,
    ticketKey: 'TST-1',
    categoryRaw: 'Carryover',
    category: 'Carryover',
    isKnownCategory: true,
    observation: obs,
    question: q,
    evidence: e,
    gap: g,
  };
}

const build = (row: SignalRow) =>
  buildEmail({ rows: [row], sprintName: 'Sprint X', date: '2030-02-03', resolveHref: () => null });

describe('FX-P20: email body escaping', () => {
  it('adds no markup from input, escapes every field and keeps plain text unchanged', () => {
    fc.assert(
      fc.property(fieldText, fieldText, fieldText, fieldText, (obs, q, e, g) => {
        const { html, text } = build(make(obs, q, e, g));
        const baseline = build(make('x', 'x', 'x', 'x')).html;
        // Same number of '<' as with inert text: input contributed none.
        const count = (s: string) => s.split('<').length - 1;
        expect(count(html)).toBe(count(baseline));
        for (const value of [obs, q, e, g]) expect(html).toContain(escapeHtml(value));
        expect(html).not.toMatch(/<script/i);
        expect(text).toContain(`Factual observation: ${obs}`);
        expect(text).toContain(`Discussion question: ${q}`);
        expect(text).toContain(`Evidence: ${e}`);
        expect(text).toContain(`Data gap: ${g}`);
      }),
      { numRuns: 200 },
    );
  });
});

describe('FX-P22: title and summary escaping', () => {
  it('a title adds no markup from input and appears unchanged in the plain text', () => {
    fc.assert(
      fc.property(fieldText, (title) => {
        const row: SignalRow = { ...make('o', 'q', 'e', 'g'), ticketTitle: title };
        const { html, text } = buildEmail({ rows: [row], sprintName: 'Sprint X', date: '2030-02-03', resolveHref: () => null });
        const baseline = buildEmail({
          rows: [{ ...row, ticketTitle: 'x' }],
          sprintName: 'Sprint X',
          date: '2030-02-03',
          resolveHref: () => null,
        }).html;
        const count = (s: string) => s.split('<').length - 1;
        expect(count(html)).toBe(count(baseline));
        expect(html).toContain(escapeHtml(title));
        expect(text).toContain(`Ticket: ${title}`);
      }),
      { numRuns: 200 },
    );
  });

  it('summary fields add no markup other than the key links, and plain text keeps the fields unchanged', () => {
    fc.assert(
      fc.property(fieldText, fieldText, fieldText, (signal, evidence, question) => {
        const build = (e: string) =>
          buildSummaryEmail({
            rows: [{ rowNumber: 1, signal, evidence: e, question }],
            sprintName: 'Sprint X',
            date: '2030-02-03',
            resolveHref: () => null,
          });
        const { html, text } = build(evidence);
        const count = (s: string) => s.split('<').length - 1;
        expect(count(html)).toBe(count(build('x').html));
        for (const value of [signal, evidence, question]) expect(html).toContain(escapeHtml(value));
        expect(html).not.toMatch(/<script/i);
        expect(text).toContain(`Signal: ${signal}`);
        expect(text).toContain(`Evidence: ${evidence}`);
        expect(text).toContain(`Question for the team: ${question}`);
      }),
      { numRuns: 200 },
    );
  });
});
