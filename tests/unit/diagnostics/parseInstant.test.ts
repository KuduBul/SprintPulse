import { describe, it, expect } from 'vitest';
import { parseInstant } from '@/lib/diagnostics/connectors/jira/mapJiraPayload';

describe('parseInstant', () => {
  it('parses Jira ISO strings with a colon-less offset', () => {
    expect(parseInstant('2026-11-20T10:15:30.123+0200')).toEqual({
      utcMs: Date.UTC(2026, 10, 20, 8, 15, 30, 123),
      sourceOffset: '+02:00',
    });
  });

  it('parses epoch milliseconds as returned by the bulk changelog endpoint', () => {
    const ms = Date.UTC(2026, 10, 20, 8, 15, 30, 123);
    expect(parseInstant(ms)).toEqual({ utcMs: ms, sourceOffset: '+00:00' });
    expect(parseInstant(String(ms))).toEqual({ utcMs: ms, sourceOffset: '+00:00' });
  });

  it('rejects absent, zero, negative and garbage input', () => {
    for (const v of [undefined, null, '', 0, -5, Number.NaN, 'not a date', {}]) {
      expect(parseInstant(v)).toBeNull();
    }
  });
});
