import { describe, it, expect } from 'vitest';
import { matchLaneToPoint } from '@/lib/diagnostics/signals/matchLanePoints';

const points = [
  { rowNumber: 1, signal: 'Carryover  of work', evidence: 'E1', question: 'Q1?' },
  { rowNumber: 2, signal: `Large item blocked late in the sprint ${'with a very long explanation '.repeat(5)}`.trim(), evidence: 'E2', question: 'Q2?' },
];

describe('matchLaneToPoint', () => {
  it('matches the whole Signal ignoring case and spacing', () => {
    expect(matchLaneToPoint('carryover of WORK', points)?.rowNumber).toBe(1);
  });

  it('matches a lane title that was cut to 100 characters and ends with an ellipsis', () => {
    const cut = `${points[1]!.signal.slice(0, 60).trim()}…`;
    expect(matchLaneToPoint(cut, points)?.rowNumber).toBe(2);
  });

  it('does not match a different title, an empty title, or a very short cut', () => {
    expect(matchLaneToPoint('Something else', points)).toBeNull();
    expect(matchLaneToPoint('  ', points)).toBeNull();
    expect(matchLaneToPoint('Car…', points)).toBeNull();
  });
});
