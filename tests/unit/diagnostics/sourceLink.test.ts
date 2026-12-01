import { describe, it, expect } from 'vitest';
import { buildSourceLink } from '@/lib/diagnostics/sourceLink';

describe('buildSourceLink', () => {
  it('builds a browse link from the site origin and issue key', () => {
    expect(buildSourceLink('https://example.atlassian.net', 'ABC-123')).toBe(
      'https://example.atlassian.net/browse/ABC-123',
    );
    expect(buildSourceLink('https://example.atlassian.net/', 'AB_2-7')).toBe(
      'https://example.atlassian.net/browse/AB_2-7',
    );
  });

  it('rejects non-https sites, bad keys and missing values', () => {
    expect(buildSourceLink('http://example.atlassian.net', 'ABC-1')).toBeNull();
    expect(buildSourceLink('javascript:alert(1)', 'ABC-1')).toBeNull();
    expect(buildSourceLink('https://example.atlassian.net', 'abc-1')).toBeNull();
    expect(buildSourceLink('https://example.atlassian.net', 'ABC-1/../x')).toBeNull();
    expect(buildSourceLink(null, 'ABC-1')).toBeNull();
    expect(buildSourceLink('https://example.atlassian.net', undefined)).toBeNull();
  });
});
