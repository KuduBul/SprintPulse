import { describe, it, expect } from 'vitest';
import { buildLaneTitlesText } from '@/lib/diagnostics/signals/discussionPointsText';
import { MAX_LANE_CHARACTERS, MAX_LANES, splitPastedLaneTitles } from '@/lib/utils/retroLanes';

const row = (signal: string, question = 'A question?') => ({ signal, question });

describe('buildLaneTitlesText', () => {
  it('writes the signal name only, one per line', () => {
    const out = buildLaneTitlesText([row('Carryover'), row('Scope added mid-sprint')]);
    expect(out.text).toBe('Carryover\nScope added mid-sprint');
    expect(out.count).toBe(2);
    expect(out.omitted).toBe(0);
  });

  it('keeps every title within the 100 character lane limit and marks a cut', () => {
    const long = `Signal ${'word '.repeat(40)}`.trim();
    const out = buildLaneTitlesText([row(long)]);
    expect(out.text.length).toBeLessThanOrEqual(MAX_LANE_CHARACTERS);
    expect(out.text.endsWith('…')).toBe(true);
    expect(out.shortened).toBe(1);
  });

  it('stops at 8 lanes and says how many points were left out', () => {
    const rows = Array.from({ length: 11 }, (_, i) => row(`Signal ${i + 1}`));
    const out = buildLaneTitlesText(rows);
    expect(out.count).toBe(MAX_LANES);
    expect(out.text.split('\n')).toHaveLength(8);
    expect(out.omitted).toBe(3);
  });

  it('writes a repeated signal once and falls back to the question when there is no signal', () => {
    const out = buildLaneTitlesText([row('Carryover'), row('Carryover', 'Other?'), row('', 'Only a question?')]);
    expect(out.text).toBe('Carryover\nOnly a question?');
  });
});

describe('splitPastedLaneTitles', () => {
  it('makes one title per non-empty line, trimmed, at most 8', () => {
    const pasted = `  One \r\n\nTwo\n${Array.from({ length: 10 }, (_, i) => `L${i}`).join('\n')}`;
    const titles = splitPastedLaneTitles(pasted);
    expect(titles.slice(0, 2)).toEqual(['One', 'Two']);
    expect(titles).toHaveLength(8);
  });

  it('cuts a line longer than a lane allows', () => {
    const [title] = splitPastedLaneTitles(`${'x'.repeat(300)}\nshort`);
    expect(title!.length).toBeLessThanOrEqual(MAX_LANE_CHARACTERS);
  });
});
