/**
 * Unit tests for lib/diagnostics/signals/emailBody.ts. Synthetic data only.
 */
import { describe, it, expect } from 'vitest';
import {
  EMAIL_INTRO,
  EMPTY_SELECTION_TEXT,
  buildEmail,
  buildEmailSubject,
  escapeHtml,
  safeHttpsHref,
} from '@/lib/diagnostics/signals/emailBody';
import { REQUIRED_COLUMNS, parseSignalsCsv, writeCsvRecords, type SignalRow } from '@/lib/diagnostics/signals/parseSignalsCsv';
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
    if (!parsed.ok) throw new Error('parse failed');
    const { html, text, subject } = build(parsed.rows);
    for (const out of [html, text, subject]) expect(out).not.toContain(NAME);
  });
});
