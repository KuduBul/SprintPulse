/**
 * Unit tests for lib/diagnostics/signals/emailBody.ts. Synthetic data only.
 */
import { describe, it, expect } from 'vitest';
import {
  EMAIL_INTRO,
  EMPTY_SELECTION_TEXT,
  SUMMARY_EMAIL_INTRO,
  SUMMARY_EMPTY_SELECTION_TEXT,
  buildEmail,
  buildEmailSubject,
  buildSummaryEmail,
  buildSummaryEmailSubject,
  escapeHtml,
  safeHttpsHref,
} from '@/lib/diagnostics/signals/emailBody';
import {
  REQUIRED_COLUMNS,
  SUMMARY_COLUMNS,
  parseSignalsCsv,
  writeCsvRecords,
  type SignalRow,
  type SummaryRow,
} from '@/lib/diagnostics/signals/parseSignalsCsv';
import { matchCategory } from '@/lib/diagnostics/signals/categories';

function row(key: string, category: string, n = 1, over: Partial<SignalRow> = {}): SignalRow {
  const matched = matchCategory(category);
  return {
    rowNumber: n,
    ticketKey: key,
    categoryRaw: category,
    category: matched ?? 'Other',
    isKnownCategory: matched !== null,
    observation: `Obs ${key}`,
    question: `Question ${key}?`,
    evidence: `Evidence ${key}`,
    gap: `Gap ${key}`,
    ...over,
  };
}

const links = (key: string): string | null => `https://example.atlassian.net/browse/${key}`;
const build = (rows: SignalRow[], resolveHref: (k: string) => string | null = links) =>
  buildEmail({ rows, sprintName: 'Sprint X', date: '2030-02-03', resolveHref });

describe('subject', () => {
  it('names the Sprint and the date', () => {
    expect(buildEmailSubject('Sprint X', '2030-02-03')).toBe('Discussion signals — Sprint X — 2030-02-03');
    expect(build([]).subject).toBe('Discussion signals — Sprint X — 2030-02-03');
  });
  it('keeps the subject on one line', () => {
    expect(buildEmailSubject('Sprint\nX\r\n  1', '2030-02-03')).toBe('Discussion signals — Sprint X 1 — 2030-02-03');
  });
});

describe('escaping', () => {
  const nasty = `<script>alert("x")</script> & 'q' "d"`;
  const r = row('TST-1', 'Carryover', 1, { observation: nasty, question: nasty, evidence: nasty, gap: nasty });

  it('escapes & < > " \' in the html', () => {
    expect(escapeHtml(nasty)).toBe('&lt;script&gt;alert(&quot;x&quot;)&lt;/script&gt; &amp; &#39;q&#39; &quot;d&quot;');
    const { html } = build([r]);
    expect(html).not.toContain('<script');
    expect(html).not.toContain('alert("x")');
    expect(html).toContain('&lt;script&gt;alert(&quot;x&quot;)&lt;/script&gt; &amp; &#39;q&#39; &quot;d&quot;');
  });

  it('leaves the plain text unchanged', () => {
    expect(build([r]).text).toContain(`Factual observation: ${nasty}`);
  });

  it('escapes the Sprint name in the footer and a key in the cell', () => {
    const email = buildEmail({
      rows: [row('<b>', 'Carryover')],
      sprintName: 'S<1>&',
      date: '2030-02-03',
      resolveHref: links,
    });
    expect(email.html).toContain('Prepared with SprintPulse for S&lt;1&gt;&amp;.');
    expect(email.html).not.toContain('<b>');
  });

  it('uses inline styles only: no style element, class, image or script', () => {
    const { html } = build([row('TST-1', 'Carryover')]);
    expect(html).not.toMatch(/<style|<script|<img|<link|\sclass=/i);
    expect(html).toContain('style="');
    expect(html).toMatch(/Segoe UI/);
  });
});

describe('grouping', () => {
  const rows = [
    row('TST-3', 'Cancellation', 3),
    row('TST-1', 'Carryover', 1),
    row('TST-2', 'Carryover', 2),
    row('TST-4', 'something unknown', 4),
  ];

  it('groups in the fixed category order with counts, omitting empty categories', () => {
    const { text, html } = build(rows);
    const heads = [...text.matchAll(/^(.+) \((\d+)\)$/gm)].map((m) => `${m[1]}:${m[2]}`);
    expect(heads).toEqual(['Carryover:2', 'Cancellation:1', 'Other:1']);
    expect(html.indexOf('Carryover (2)')).toBeLessThan(html.indexOf('Cancellation (1)'));
    expect(html.indexOf('Cancellation (1)')).toBeLessThan(html.indexOf('Other (1)'));
    expect(html).not.toContain('Late start');
    expect((html.match(/<table /g) ?? []).length).toBe(3);
  });

  it('has the five columns per table', () => {
    const { html } = build([row('TST-1', 'Carryover')]);
    for (const c of ['Ticket', 'Factual observation', 'Discussion question', 'Evidence', 'Data gap']) {
      expect(html).toContain(`>${c}</th>`);
    }
  });

  it('says so when the selection is empty', () => {
    const { text, html } = build([]);
    expect(text).toContain(EMPTY_SELECTION_TEXT);
    expect(html).toContain(EMPTY_SELECTION_TEXT);
    expect(html).not.toContain('<table');
  });

  it('has the fixed intro and a footer naming SprintPulse and the Sprint', () => {
    const { text, html } = build([row('TST-1', 'Carryover')]);
    expect(EMAIL_INTRO).toMatch(/prompts for discussion, not conclusions/);
    expect(EMAIL_INTRO).toMatch(/Jira data/);
    for (const out of [text, html]) {
      expect(out).toContain(EMAIL_INTRO);
      expect(out).toContain('Prepared with SprintPulse for Sprint X.');
    }
  });
});

describe('links', () => {
  it('links valid keys that have an https link', () => {
    const { html, text } = build([row('TST-1', 'Carryover')]);
    expect(html).toContain('<a href="https://example.atlassian.net/browse/TST-1"');
    expect(text).toContain('Ticket: TST-1 (https://example.atlassian.net/browse/TST-1)');
  });

  it('uses plain text for an invalid key even when a link is offered', () => {
    const { html, text } = build([row('not a key', 'Carryover'), row('tst-1', 'Carryover', 2)]);
    expect(html).not.toContain('<a ');
    expect(text).toContain('Ticket: not a key\n');
  });

  it('uses plain text when no link, a non-https link or a bad link is available', () => {
    for (const href of [null, 'http://example.atlassian.net/browse/TST-1', 'javascript:alert(1)', 'not a url']) {
      const { html, text } = build([row('TST-1', 'Carryover')], () => href);
      expect(html).not.toContain('<a ');
      expect(text).toContain('Ticket: TST-1\n');
    }
  });

  it('escapes the href attribute', () => {
    const { html } = build([row('TST-1', 'Carryover')], () => 'https://example.com/a?x="1"&y=2');
    expect(html).not.toContain('x="1"');
    expect(html).toContain('&amp;y=2');
  });

  it('accepts only https hrefs', () => {
    expect(safeHttpsHref('https://example.com/x')).toBe('https://example.com/x');
    expect(safeHttpsHref('http://example.com/x')).toBeNull();
    expect(safeHttpsHref(null)).toBeNull();
  });
});

describe('plain-text layout', () => {
  it('has the category heading then labelled lines per signal', () => {
    const { text } = build([row('TST-1', 'Carryover')]);
    expect(text).toContain(
      [
        'Carryover (1)',
        '=============',
        '',
        'Ticket: TST-1 (https://example.atlassian.net/browse/TST-1)',
        'Factual observation: Obs TST-1',
        'Discussion question: Question TST-1?',
        'Evidence: Evidence TST-1',
        'Data gap: Gap TST-1',
      ].join('\n'),
    );
  });
});

describe('selection', () => {
  it('contains only the rows it is given (the current filter)', () => {
    const { text, html } = build([row('TST-1', 'Carryover')]);
    expect(text).not.toContain('TST-2');
    expect(html).not.toContain('TST-2');
  });
});

describe('people', () => {
  it('never contains a name from an ignored column', () => {
    const NAME = 'Person Sentinel Gamma';
    const csv = writeCsvRecords(
      [
        [...REQUIRED_COLUMNS, 'Assignee'],
        ['TST-1', 'Carryover', 'o', 'q?', 'e', 'g', NAME],
      ],
      '\n',
    );
    const parsed = parseSignalsCsv(csv);
    if (!parsed.ok || parsed.kind !== 'tickets') throw new Error('parse failed');
    const { html, text, subject } = build(parsed.rows);
    for (const out of [html, text, subject]) expect(out).not.toContain(NAME);
  });
});

describe('ticket titles (R24)', () => {
  const titled = (key: string, title: string, n = 1) => row(key, 'Carryover', n, { ticketTitle: title });

  it('uses the title as the link text, linked to Jira, and keeps the key out of the visible text', () => {
    const { html, text } = build([titled('TST-1', 'Synthetic title one')]);
    expect(html).toContain('<a href="https://example.atlassian.net/browse/TST-1" style="color:#0b57d0;">Synthetic title one</a>');
    expect(html).not.toContain('>TST-1<');
    expect(text).toContain('Ticket: Synthetic title one (https://example.atlassian.net/browse/TST-1)');
  });
  it('escapes script tags, quotes and ampersands in a title', () => {
    const nasty = `<script>alert("x")</script> & 'q'`;
    const { html, text } = build([titled('TST-1', nasty)]);
    expect(html).not.toContain('<script');
    expect(html).toContain('&lt;script&gt;alert(&quot;x&quot;)&lt;/script&gt; &amp; &#39;q&#39;');
    expect(text).toContain(`Ticket: ${nasty} (`);
  });
  it('shows the title as plain text when there is no link, with the key in the plain-text version', () => {
    for (const href of [null, 'http://example.atlassian.net/browse/TST-1']) {
      const { html, text } = build([titled('TST-1', 'Synthetic title one')], () => href);
      expect(html).not.toContain('<a ');
      expect(html).toContain('>Synthetic title one</td>');
      expect(text).toContain('Ticket: Synthetic title one (TST-1)\n');
    }
  });
  it('shows an invalid key\'s title as plain text', () => {
    const { html, text } = build([titled('not a key', 'Synthetic title')]);
    expect(html).not.toContain('<a ');
    expect(text).toContain('Ticket: Synthetic title (not a key)\n');
  });
  it('falls back to the key when there is no title', () => {
    const { html, text } = build([row('TST-1', 'Carryover')]);
    expect(html).toContain('>TST-1</a>');
    expect(text).toContain('Ticket: TST-1 (https://example.atlassian.net/browse/TST-1)');
  });
  it('never contains a title that is not in the rows it was given', () => {
    expect(build([row('TST-1', 'Carryover')]).html).not.toContain('Synthetic title');
  });
});

describe('retrospective summary email (R25)', () => {
  const srow = (n: number, over: Partial<SummaryRow> = {}): SummaryRow => ({
    rowNumber: n,
    signal: `Signal ${n}`,
    evidence: `Evidence ${n}`,
    question: `Question ${n}?`,
    ...over,
  });
  const buildSummary = (rows: SummaryRow[], resolveHref: (k: string) => string | null = links) =>
    buildSummaryEmail({ rows, sprintName: 'Synthetic Sprint One', date: '2030-02-03', resolveHref });

  it('has the subject, intro and footer', () => {
    const email = buildSummary([srow(1)]);
    expect(email.subject).toBe('Retrospective discussion points — Synthetic Sprint One — 2030-02-03');
    expect(buildSummaryEmailSubject('Sprint\nX', '2030-02-03')).toBe('Retrospective discussion points — Sprint X — 2030-02-03');
    expect(SUMMARY_EMAIL_INTRO).toBe('These are factual prompts for discussion, not conclusions; generated from Jira data.');
    for (const out of [email.html, email.text]) {
      expect(out).toContain(SUMMARY_EMAIL_INTRO);
      expect(out).toContain('Prepared with SprintPulse for Synthetic Sprint One.');
    }
  });
  it('has one table with the three columns and inline styles only', () => {
    const { html } = buildSummary([srow(1), srow(2)]);
    expect((html.match(/<table /g) ?? []).length).toBe(1);
    for (const c of SUMMARY_COLUMNS) expect(html).toContain(`>${c}</th>`);
    expect((html.match(/<tr>/g) ?? []).length).toBe(3);
    expect(html).not.toMatch(/<style|<script|<img|<link|\sclass=/i);
  });
  it('has the plain-text layout', () => {
    const { text } = buildSummary([srow(1)]);
    expect(text).toContain(['Signal: Signal 1', 'Evidence: Evidence 1', 'Question for the team: Question 1?'].join('\n'));
  });
  it('escapes every field in the html and leaves the text unchanged', () => {
    const nasty = `<script>alert("x")</script> & 'q'`;
    const { html, text } = buildSummary([srow(1, { signal: nasty, evidence: nasty, question: nasty })]);
    expect(html).not.toContain('<script');
    expect(html.split('&lt;script&gt;alert(&quot;x&quot;)&lt;/script&gt; &amp; &#39;q&#39;')).toHaveLength(4);
    expect(text).toContain(`Signal: ${nasty}`);
  });
  it('links keys inside Evidence only when a link base exists', () => {
    const evidence = 'TST-1 (done late) and TST-22 moved; lower-1 and X1 stay text';
    const linked = buildSummary([srow(1, { evidence })]).html;
    expect(linked).toContain('<a href="https://example.atlassian.net/browse/TST-1" style="color:#0b57d0;">TST-1</a> (done late)');
    expect(linked).toContain('>TST-22</a> moved');
    expect(linked).not.toContain('>lower-1</a>');
    for (const href of [null, 'http://example.atlassian.net/browse/TST-1', 'javascript:alert(1)']) {
      const plain = buildSummary([srow(1, { evidence })], () => href);
      expect(plain.html).not.toContain('<a ');
      expect(plain.html).toContain('TST-1 (done late) and TST-22 moved');
    }
    expect(buildSummary([srow(1, { evidence })]).text).toContain(`Evidence: ${evidence}`);
  });
  it('does not link keys in the Signal or Question columns', () => {
    const { html } = buildSummary([srow(1, { signal: 'About TST-1', question: 'Why TST-2?' })]);
    expect(html).not.toContain('<a ');
  });
  it('says so when the selection is empty', () => {
    const { html, text } = buildSummary([]);
    expect(html).toContain(SUMMARY_EMPTY_SELECTION_TEXT);
    expect(text).toContain(SUMMARY_EMPTY_SELECTION_TEXT);
    expect(html).not.toContain('<table');
  });
  it('never contains a name from an ignored column', () => {
    const NAME = 'Person Sentinel Eta';
    const csv = writeCsvRecords([[...SUMMARY_COLUMNS, 'Reviewer'], ['s', 'e', 'q', NAME]], '\n');
    const parsed = parseSignalsCsv(csv);
    if (!parsed.ok || parsed.kind !== 'summary') throw new Error('parse failed');
    const { html, text } = buildSummary(parsed.rows);
    for (const out of [html, text]) expect(out).not.toContain(NAME);
  });
});
