/**
 * Unit tests for the Discussion signals CSV reader (flow-experiment-support R22).
 * Synthetic data only.
 */
import { describe, expect, it } from 'vitest';
import {
  MAX_DATA_ROWS,
  MAX_FIELD_CHARS,
  MAX_FILE_BYTES,
  MAX_SUMMARY_ROWS,
  REQUIRED_COLUMNS,
  SUMMARY_COLUMNS,
  parseCsvRecords,
  parseSignalsCsv,
  writeCsvRecords,
} from '@/lib/diagnostics/signals/parseSignalsCsv';
import { CATEGORY_MEASURE, SIGNAL_CATEGORIES, matchCategory } from '@/lib/diagnostics/signals/categories';
import {
  ROVO_MID_SPRINT_PROMPT_TEMPLATE,
  ROVO_RETRO_SUMMARY_PROMPT_TEMPLATE,
  buildRovoPrompt,
} from '@/lib/diagnostics/signals/rovoPrompt';

const HEADER = REQUIRED_COLUMNS.map((c) => `"${c}"`).join(',');
const row = (key: string, category: string, extra: string[] = ['obs', 'question', 'evidence', 'gap']) =>
  [key, category, ...extra].map((f) => `"${f.replace(/"/g, '""')}"`).join(',');

function ok(text: string) {
  const result = parseSignalsCsv(text);
  if (!result.ok) throw new Error(`expected ok, got ${result.error.code}`);
  if (result.kind !== 'tickets') throw new Error('expected a ticket file');
  return result;
}
function okSummary(text: string) {
  const result = parseSignalsCsv(text);
  if (!result.ok) throw new Error(`expected ok, got ${result.error.code}`);
  if (result.kind !== 'summary') throw new Error('expected a summary file');
  return result;
}
const SUMMARY_HEADER = SUMMARY_COLUMNS.map((c) => `"${c}"`).join(',');
const summaryRow = (...cells: string[]) => cells.map((f) => `"${f.replace(/"/g, '""')}"`).join(',');
function err(text: string, byteLength?: number) {
  const result = parseSignalsCsv(text, byteLength === undefined ? {} : { byteLength });
  if (result.ok) throw new Error('expected an error');
  return result.error;
}

describe('parseCsvRecords (RFC 4180)', () => {
  const limits = { maxRecords: 100, maxFieldChars: 100 };
  it('reads quoted fields with commas, doubled quotes and newlines', () => {
    const r = parseCsvRecords('a,"b,c","say ""hi""","line1\nline2"\r\nx,y,z,w', limits);
    expect(r).toEqual({
      ok: true,
      records: [
        ['a', 'b,c', 'say "hi"', 'line1\nline2'],
        ['x', 'y', 'z', 'w'],
      ],
    });
  });
  it('accepts CRLF, LF and a final record without a line end', () => {
    expect(parseCsvRecords('a,b\r\nc,d\ne,f', limits)).toEqual({
      ok: true,
      records: [['a', 'b'], ['c', 'd'], ['e', 'f']],
    });
  });
  it('keeps a CRLF inside quotes unchanged', () => {
    expect(parseCsvRecords('"a\r\nb",c', limits)).toEqual({ ok: true, records: [['a\r\nb', 'c']] });
  });
  it('skips blank lines but keeps a quoted empty field and empty middle fields', () => {
    expect(parseCsvRecords('a,,b\n\n""\n', limits)).toEqual({
      ok: true,
      records: [['a', '', 'b'], ['']],
    });
  });
  it('reports an unterminated quote', () => {
    expect(parseCsvRecords('a,"b', limits)).toMatchObject({ ok: false, code: 'UNTERMINATED_QUOTE' });
  });
  it('writes then reads back with every field quoted', () => {
    const records = [['a"b', 'c,d', 'e\nf', ''], ['=1+1', '@x', '-y', '+z']];
    expect(parseCsvRecords(writeCsvRecords(records), limits)).toEqual({ ok: true, records });
    expect(writeCsvRecords([['a"b']])).toBe('"a""b"');
  });
});

describe('parseSignalsCsv', () => {
  it('parses the exact header and rows', () => {
    const result = ok(`${HEADER}\r\n${row('TST-1', 'Carryover')}\r\n${row('TST-2', 'Cancellation')}`);
    expect(result.ignoredColumns).toEqual([]);
    expect(result.rows).toHaveLength(2);
    expect(result.rows[0]).toMatchObject({
      rowNumber: 1,
      ticketKey: 'TST-1',
      category: 'Carryover',
      isKnownCategory: true,
      observation: 'obs',
      question: 'question',
      evidence: 'evidence',
      gap: 'gap',
    });
  });
  it('removes a UTF-8 BOM, trims header text and compares it case-insensitively', () => {
    const header = '\uFEFF" ticket KEY ", SIGNAL category,factual observation,Discussion Question,evidence fields or values,UNCERTAINTY OR DATA GAP';
    const result = ok(`${header}\n${row('TST-1', 'carryover')}`);
    expect(result.rows[0]?.category).toBe('Carryover');
  });
  it('finds columns by name when extra columns sit between them', () => {
    const header = ['Extra A', ...REQUIRED_COLUMNS.slice(0, 3), 'Extra B', ...REQUIRED_COLUMNS.slice(3)].join(',');
    const line = ['xa', 'TST-9', 'Late start', 'o', 'xb', 'q', 'e', 'g'].join(',');
    const result = ok(`${header}\n${line}`);
    expect(result.ignoredColumns).toEqual(['Extra A', 'Extra B']);
    expect(result.rows[0]).toMatchObject({ ticketKey: 'TST-9', observation: 'o', question: 'q', evidence: 'e', gap: 'g' });
    expect(JSON.stringify(result.rows)).not.toContain('xa');
    expect(JSON.stringify(result.rows)).not.toContain('xb');
  });
  it('names every missing required column and returns no rows', () => {
    const error = err('"Ticket key","Signal category"\n"TST-1","Carryover"');
    expect(error.code).toBe('MISSING_COLUMN');
    expect(error.missingColumns).toEqual([
      'Factual observation',
      'Discussion question',
      'Evidence fields or values',
      'Uncertainty or data gap',
    ]);
    for (const name of error.missingColumns ?? []) expect(error.message).toContain(name);
    expect(error.message).not.toContain('TST-1');
  });
  it('names the missing columns of BOTH formats for a file that is neither', () => {
    const error = err('"Ticket key","Signal category"\n"TST-1","Carryover"');
    expect(error.missingSummaryColumns).toEqual(['Signal', 'Evidence', 'Question for the team']);
    for (const name of [...(error.missingColumns ?? []), ...(error.missingSummaryColumns ?? [])]) {
      expect(error.message).toContain(`"${name}"`);
    }
    // A summary file that lacks one summary column is also reported against both formats.
    const partial = err('"Signal","Evidence"\n"a","b"');
    expect(partial.missingSummaryColumns).toEqual(['Question for the team']);
    expect(partial.missingColumns).toEqual([...REQUIRED_COLUMNS]);
  });
  it('rejects an empty file', () => {
    expect(err('').code).toBe('EMPTY_FILE');
    expect(err('\n\n').code).toBe('EMPTY_FILE');
  });
  it('returns an empty list for a header-only file', () => {
    expect(ok(HEADER).rows).toEqual([]);
  });
  it('keeps unknown categories under Other with the original text', () => {
    const result = ok(`${HEADER}\n${row('TST-1', 'Something new')}\n${row('TST-2', '')}`);
    expect(result.rows.map((r) => [r.category, r.categoryRaw, r.isKnownCategory])).toEqual([
      ['Other', 'Something new', false],
      ['Other', '', false],
    ]);
  });
  it('keeps formula-leading values unchanged', () => {
    const result = ok(`${HEADER}\n${row('TST-1', 'Carryover', ['=1+1', '+x', '-y', '@z'])}`);
    expect(result.rows[0]).toMatchObject({ observation: '=1+1', question: '+x', evidence: '-y', gap: '@z' });
  });
  it('skips rows with every required field empty and tolerates short rows', () => {
    const result = ok(`${HEADER}\n,,,,,\n"TST-1","Carryover"`);
    expect(result.rows).toHaveLength(1);
    expect(result.rows[0]).toMatchObject({ ticketKey: 'TST-1', observation: '', gap: '' });
  });

  describe('limits', () => {
    it('accepts exactly 2,000 data rows and rejects 2,001', () => {
      const body = (n: number) => Array.from({ length: n }, (_, i) => row(`TST-${i + 1}`, 'Carryover')).join('\n');
      expect(ok(`${HEADER}\n${body(MAX_DATA_ROWS)}`).rows).toHaveLength(MAX_DATA_ROWS);
      expect(err(`${HEADER}\n${body(MAX_DATA_ROWS + 1)}`).code).toBe('TOO_MANY_ROWS');
    });
    it('accepts a 4,000-character field and rejects 4,001 without quoting it', () => {
      const long = (n: number) => 'Q'.repeat(n);
      expect(ok(`${HEADER}\n${row('TST-1', 'Carryover', [long(MAX_FIELD_CHARS), '', '', ''])}`).rows).toHaveLength(1);
      const error = err(`${HEADER}\n${row('TST-1', 'Carryover', [long(MAX_FIELD_CHARS + 1), '', '', ''])}`);
      expect(error.code).toBe('FIELD_TOO_LONG');
      expect(error.message).toContain('data row 1');
      expect(error.message).not.toContain('QQQ');
    });
    it('applies the field limit to ignored columns too', () => {
      const text = `${HEADER},Extra\n${row('TST-1', 'Carryover')},"${'x'.repeat(MAX_FIELD_CHARS + 1)}"`;
      expect(err(text).code).toBe('FIELD_TOO_LONG');
    });
    it('rejects a file over 2 MB by size', () => {
      expect(err(HEADER, MAX_FILE_BYTES + 1).code).toBe('FILE_TOO_LARGE');
      expect(ok(HEADER).rows).toEqual([]);
      expect(parseSignalsCsv(HEADER, { byteLength: MAX_FILE_BYTES }).ok).toBe(true);
    });
  });
});

describe('Ticket title (R24)', () => {
  const WITH_TITLE = [
    'Ticket key',
    'Ticket title',
    'Signal category',
    'Factual observation',
    'Discussion question',
    'Evidence fields or values',
    'Uncertainty or data gap',
  ];
  const line = (cells: string[]) => cells.map((f) => `"${f.replace(/"/g, '""')}"`).join(',');

  it('reads the optional title column by name, case-insensitively', () => {
    const header = WITH_TITLE.map((c) => (c === 'Ticket title' ? 'TICKET TITLE ' : c));
    const result = ok(`${line(header)}\n${line(['TST-1', 'A "quoted", title', 'Carryover', 'o', 'q', 'e', 'g'])}`);
    expect(result.rows[0]).toMatchObject({ ticketKey: 'TST-1', ticketTitle: 'A "quoted", title', category: 'Carryover' });
    expect(result.ignoredColumns).toEqual([]);
  });
  it('leaves ticketTitle out when the column is absent or the cell is blank', () => {
    expect('ticketTitle' in (ok(`${HEADER}\n${row('TST-1', 'Carryover')}`).rows[0] ?? {})).toBe(false);
    const blank = ok(`${line(WITH_TITLE)}\n${line(['TST-1', '  ', 'Carryover', 'o', 'q', 'e', 'g'])}`);
    expect('ticketTitle' in (blank.rows[0] ?? {})).toBe(false);
  });
  it('is not required: a file without it still loads and a file with only the other columns is still refused', () => {
    expect(ok(`${HEADER}\n${row('TST-1', 'Carryover')}`).rows).toHaveLength(1);
    expect(err(`${line(WITH_TITLE.filter((c) => c !== 'Ticket key'))}\n`).missingColumns).toEqual(['Ticket key']);
  });
  it('is not reported as an ignored column', () => {
    expect(ok(`${line([...WITH_TITLE, 'Assignee'])}\n`).ignoredColumns).toEqual(['Assignee']);
  });
});

describe('Retrospective summary file (R25)', () => {
  it('detects a summary file from the three headers, in any order, case-insensitively', () => {
    const result = okSummary(
      `"question for the TEAM"," evidence ","Signal"\n${summaryRow('Q?', 'Ev TST-1', 'Sig')}`,
    );
    expect(result.rows).toEqual([{ rowNumber: 1, signal: 'Sig', evidence: 'Ev TST-1', question: 'Q?' }]);
  });
  it('parses the owner-style file: three columns plus an empty fourth, blank header ignored silently', () => {
    const text = `${SUMMARY_HEADER},\r\n${summaryRow('Sig "one"', 'Evidence, with comma\nand newline', 'Question?')},\r\n`;
    const result = okSummary(text);
    expect(result.ignoredColumns).toEqual([]);
    expect(result.rows).toEqual([
      { rowNumber: 1, signal: 'Sig "one"', evidence: 'Evidence, with comma\nand newline', question: 'Question?' },
    ]);
  });
  it('lists only the NAMES of extra columns and never their values', () => {
    const result = okSummary(`${SUMMARY_HEADER},Reviewer\n${summaryRow('s', 'e', 'q', 'Person Sentinel Zeta')}`);
    expect(result.ignoredColumns).toEqual(['Reviewer']);
    expect(JSON.stringify(result.rows)).not.toContain('Zeta');
  });
  it('treats a file with the ticket columns as a ticket file', () => {
    expect(parseSignalsCsv(HEADER)).toMatchObject({ ok: true, kind: 'tickets' });
  });
  it('returns an empty list for a header-only file and skips blank rows', () => {
    expect(okSummary(SUMMARY_HEADER).rows).toEqual([]);
    expect(okSummary(`${SUMMARY_HEADER}\n,,\n${summaryRow('s', '', '')}`).rows).toHaveLength(1);
  });
  it('keeps formula-leading values unchanged', () => {
    const result = okSummary(`${SUMMARY_HEADER}\n${summaryRow('=1+1', '+x', '@z')}`);
    expect(result.rows[0]).toMatchObject({ signal: '=1+1', evidence: '+x', question: '@z' });
  });
  it('accepts exactly 200 data rows and rejects 201 without quoting content', () => {
    const body = (n: number) => Array.from({ length: n }, (_, i) => summaryRow(`S${i}`, 'e', 'q')).join('\n');
    expect(okSummary(`${SUMMARY_HEADER}\n${body(MAX_SUMMARY_ROWS)}`).rows).toHaveLength(MAX_SUMMARY_ROWS);
    const error = err(`${SUMMARY_HEADER}\n${body(MAX_SUMMARY_ROWS + 1)}`);
    expect(error.code).toBe('TOO_MANY_ROWS');
    expect(error.message).toContain('200');
  });
  it('applies the field and file limits', () => {
    const error = err(`${SUMMARY_HEADER}\n${summaryRow('s', 'Y'.repeat(MAX_FIELD_CHARS + 1), 'q')}`);
    expect(error.code).toBe('FIELD_TOO_LONG');
    expect(error.message).not.toContain('YYY');
    expect(err(SUMMARY_HEADER, MAX_FILE_BYTES + 1).code).toBe('FILE_TOO_LARGE');
  });
});

describe('categories', () => {
  it('lists the fifteen fixed categories with Other last', () => {
    expect(SIGNAL_CATEGORIES).toHaveLength(15);
    expect(SIGNAL_CATEGORIES[14]).toBe('Other');
    expect(matchCategory('  STALLED in STATUS ')).toBe('Stalled in status');
    expect(matchCategory('nope')).toBeNull();
  });
  it('maps categories to measures as agreed', () => {
    expect(CATEGORY_MEASURE).toEqual({
      Carryover: 'carry_over_rate',
      'Recorded blocker or dependency': 'blocking_incidence_per_10',
      'Impediment flagging': 'blocking_incidence_per_10',
      'Scope added mid-sprint': 'scope_added_count',
      'Scope removed mid-sprint': 'scope_removed_count',
      'Stalled in status': 'status_age',
      'Late start': 'item_age',
      'Unstarted work': 'never_started_share',
      'Status reset or rapid transitions': 'backward_transitions',
      'Work split or cloning': null,
      Cancellation: 'cancelled_count',
      'Estimate change or missing estimate': null,
      'Done definition or board mapping': null,
      'Testing deferred or queued': 'time_in_testing',
      Other: null,
    });
  });
});

describe('Rovo prompts', () => {
  const TICKET_HEADER = [
    'Ticket key',
    'Ticket title',
    'Signal category',
    'Factual observation',
    'Discussion question',
    'Evidence fields or values',
    'Uncertainty or data gap',
  ]
    .map((c) => `"${c}"`)
    .join(',');

  it('mid-Sprint holds only the two placeholders, the exact header with Ticket title, and the title instruction', () => {
    const placeholders = new Set(ROVO_MID_SPRINT_PROMPT_TEMPLATE.match(/\{[A-Za-z]+\}/g));
    expect([...placeholders].sort()).toEqual(['{sprintName}', '{teamName}']);
    expect(ROVO_MID_SPRINT_PROMPT_TEMPLATE).toContain(TICKET_HEADER);
    expect(ROVO_MID_SPRINT_PROMPT_TEMPLATE).toContain(
      "Ticket title: the ticket's current Jira summary, copied exactly; leave it blank if you cannot see it.",
    );
    expect(ROVO_MID_SPRINT_PROMPT_TEMPLATE).toContain(SIGNAL_CATEGORIES.join('; '));
  });
  it('retrospective summary holds only the two placeholders and the exact three-column header', () => {
    const placeholders = new Set(ROVO_RETRO_SUMMARY_PROMPT_TEMPLATE.match(/\{[A-Za-z]+\}/g));
    expect([...placeholders].sort()).toEqual(['{sprintName}', '{teamName}']);
    expect(ROVO_RETRO_SUMMARY_PROMPT_TEMPLATE).toContain('"Signal","Evidence","Question for the team"');
    expect(ROVO_RETRO_SUMMARY_PROMPT_TEMPLATE).toContain('"Discussion points.csv"');
    expect(ROVO_RETRO_SUMMARY_PROMPT_TEMPLATE).toContain("Do not include any person's name, username, email or account ID.");
  });
  it('fills every placeholder and treats values literally, in both variants', () => {
    for (const [variant, template] of [
      ['mid_sprint', ROVO_MID_SPRINT_PROMPT_TEMPLATE],
      ['retrospective_summary', ROVO_RETRO_SUMMARY_PROMPT_TEMPLATE],
    ] as const) {
      const text = buildRovoPrompt({ sprintName: 'Sprint $& 1', teamName: 'Team {sprintName}' }, variant);
      expect(text).not.toMatch(/\{teamName\}/);
      expect(text.split('Sprint $& 1').length - 1).toBe(template.split('{sprintName}').length - 1);
      expect(text).toContain('Team {sprintName}');
    }
  });
  it('defaults to the retrospective summary', () => {
    expect(buildRovoPrompt({ sprintName: 'S', teamName: 'T' })).toContain('retrospective discussion signals summary for the T team for S.');
  });
});
