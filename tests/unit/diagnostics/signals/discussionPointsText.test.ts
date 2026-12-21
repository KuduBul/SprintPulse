import { describe, it, expect } from 'vitest';
import { buildDiscussionPointsText, MAX_CARD_CHARACTERS } from '@/lib/diagnostics/signals/discussionPointsText';

describe('buildDiscussionPointsText', () => {
  it('writes one line per point as "Signal: Question", in order', () => {
    const out = buildDiscussionPointsText([
      { signal: 'Scope added mid-sprint', question: 'What led to the additions?' },
      { signal: 'Carryover', question: 'Which items rolled over, and why?' },
    ]);
    expect(out.text).toBe(
      'Scope added mid-sprint: What led to the additions?\nCarryover: Which items rolled over, and why?',
    );
    expect(out.count).toBe(2);
    expect(out.shortened).toBe(0);
  });

  it('collapses line breaks and repeated spaces so a point stays on one line', () => {
    const out = buildDiscussionPointsText([{ signal: 'Board\nhygiene', question: 'Is   this\r\nintentional?' }]);
    expect(out.text).toBe('Board hygiene: Is this intentional?');
    expect(out.text).not.toMatch(/[\r\n]/);
  });

  it('keeps the signal alone when there is no question, and the question alone when there is no signal', () => {
    const out = buildDiscussionPointsText([
      { signal: 'Only a signal', question: '' },
      { signal: '', question: 'Only a question?' },
    ]);
    expect(out.text).toBe('Only a signal\nOnly a question?');
  });

  it('skips points that are blank on both sides', () => {
    const out = buildDiscussionPointsText([
      { signal: '  ', question: '' },
      { signal: 'Real', question: 'Real?' },
    ]);
    expect(out.count).toBe(1);
    expect(out.text).toBe('Real: Real?');
  });

  it('shortens a line that would not fit a retro card, on a word boundary, and counts it', () => {
    const long = Array.from({ length: 200 }, (_, i) => `word${i}`).join(' ');
    const out = buildDiscussionPointsText([
      { signal: 'Long point', question: long },
      { signal: 'Short', question: 'Fine?' },
    ]);
    const lines = out.text.split('\n');
    expect(lines[0].length).toBeLessThanOrEqual(MAX_CARD_CHARACTERS);
    expect(lines[0].endsWith('…')).toBe(true);
    expect(lines[1]).toBe('Short: Fine?');
    expect(out.shortened).toBe(1);
  });

  it('returns an empty result for no points', () => {
    expect(buildDiscussionPointsText([])).toEqual({ text: '', count: 0, shortened: 0 });
  });

  it('never writes the evidence column (it is not an input)', () => {
    const out = buildDiscussionPointsText([
      { signal: 'S', question: 'Q?', evidence: 'EVIDENCE-SENTINEL' } as never,
    ]);
    expect(out.text).not.toContain('EVIDENCE-SENTINEL');
  });
});
