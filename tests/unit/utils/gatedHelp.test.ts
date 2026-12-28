import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { applyGatedSections } from '@/lib/utils/gatedHelp';

const md = 'before\n<!-- experiments:start -->\n## Hidden\ntext\n<!-- experiments:end -->\nafter\n';

describe('applyGatedSections', () => {
  it('removes the whole block when the feature is off', () => {
    expect(applyGatedSections(md, 'experiments', false)).toBe('before\nafter\n');
  });
  it('keeps the body and removes only the markers when on', () => {
    expect(applyGatedSections(md, 'experiments', true)).toBe('before\n## Hidden\ntext\nafter\n');
  });
  it('leaves no trace of the experiments section in the real guide when off', () => {
    const guide = readFileSync('docs/User-Guide-Facilitator.md', 'utf-8');
    const off = applyGatedSections(guide, 'experiments', false);
    expect(off).not.toMatch(/experiment|Discussion signals|<!--/i);
    expect(applyGatedSections(guide, 'experiments', true)).toContain('## Running a Flow Experiment');
  });
});
