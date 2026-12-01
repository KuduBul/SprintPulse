/**
 * Language guardrail for the experiment screens (flow-experiment-support
 * task 19.3; R17.4, R20.3). Every fixed phrase and every string literal in the
 * experiment components is scanned against the current prohibited-term list
 * (version 2: the base list plus improved, worsened, better, worse,
 * significant, success, failure, winner, loser). Synthetic data only.
 */
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  PROHIBITED_TERMS,
  PROHIBITED_TERMS_V1,
  PROHIBITED_TERMS_V2_ADDITIONS,
  PROHIBITED_TERMS_VERSION,
  findProhibited,
  matchProhibited,
} from '@/lib/diagnostics/core/prohibitedTerms';
import { PHRASES } from '@/components/diagnostics/experiments/phrases';
import { COVERAGE_LABELS, GROUP_HELP, MEASURE_LABELS, PERIOD_LABEL } from '@/components/diagnostics/experiments/comparisonLabels';
import { COMPARISON_GROUPS, DEFINITIONS_NOT_RECORDED_GROUP, DEFINITION_GROUP_OF_KEY, THRESHOLDS_GROUP } from '@/lib/diagnostics/core/comparison';

const DIR = join(__dirname, '../../../components/diagnostics/experiments');

describe('prohibited-term list', () => {
  it('adds the verdict words, keeps the base list and increments the version', () => {
    expect(PROHIBITED_TERMS_V2_ADDITIONS).toEqual([
      'improved', 'worsened', 'better', 'worse', 'significant', 'success', 'failure', 'winner', 'loser',
    ]);
    for (const term of PROHIBITED_TERMS_V1) expect(PROHIBITED_TERMS).toContain(term);
    expect(PROHIBITED_TERMS_VERSION).toBe('prohibited-terms@2.0.0');
  });

  it('matches the new words case-insensitively and whole-word only', () => {
    expect(findProhibited('The result was Better')).toBe('better');
    expect(matchProhibited('a winner and a LOSER')).toEqual(['winner', 'loser']);
    expect(findProhibited('Success')).toBe('success');
    expect(findProhibited('betterment of significance')).toBeNull();
    expect(findProhibited('higher lower same')).toBeNull();
  });
});

describe('fixed phrases', () => {
  it('are worded exactly as approved', () => {
    expect(PHRASES.teamFlowNotIndividual).toBe('This comparison describes team flow, not individual performance');
    expect(PHRASES.fewSprints).toBe('Few Sprints: differences may reflect normal variation');
    expect(PHRASES.blockingNotRecorded).toBe('Blocking not recorded for this Sprint');
    expect(PHRASES.notComparable).toBe('Not comparable: definitions changed');
    expect(PHRASES.noSnapshotYet).toBe('No snapshot yet');
    expect(PHRASES.inProgress).toBe('In progress');
    expect(PHRASES.includesCancelledItems).toBe('includes cancelled items');
    expect(PHRASES.rebuildWithCurrentDefinitions).toBe('Rebuild with current definitions');
    expect(PHRASES.atOrAboveTarget).toBe('at or above target');
    expect(PHRASES.belowTarget).toBe('below target');
    expect([PHRASES.higher, PHRASES.lower, PHRASES.same]).toEqual(['higher', 'lower', 'same']);
  });

  it('contain no prohibited term', () => {
    for (const [key, text] of Object.entries(PHRASES)) {
      expect(findProhibited(text), `phrase ${key}`).toBeNull();
    }
  });
});

describe('labels and group names', () => {
  it('contain no prohibited term', () => {
    const texts: string[] = [
      ...Object.values(MEASURE_LABELS),
      ...Object.values(GROUP_HELP),
      ...Object.values(PERIOD_LABEL),
      ...Object.values(COVERAGE_LABELS),
      ...COMPARISON_GROUPS.map((g) => g.label),
      ...Object.values(DEFINITION_GROUP_OF_KEY),
      DEFINITIONS_NOT_RECORDED_GROUP,
      THRESHOLDS_GROUP,
    ];
    for (const text of texts) expect(findProhibited(text), text).toBeNull();
  });
});

/** Strips comments, then returns the string literals and JSX text of a source file. */
function literalsOf(source: string): string[] {
  const code = source.replace(/\/\*[\s\S]*?\*\//g, ' ').replace(/(^|[\s;{(,])\/\/.*$/gm, '$1');
  const found: string[] = [];
  for (const m of code.matchAll(/'((?:[^'\\\n]|\\.)*)'|"((?:[^"\\\n]|\\.)*)"|`((?:[^`\\]|\\.)*)`/g)) {
    found.push((m[1] ?? m[2] ?? m[3] ?? '').replace(/\$\{[^}]*\}/g, ' '));
  }
  // JSX text between tags, with expressions removed.
  for (const m of code.matchAll(/>([^<>{}]*(?:\{[^{}]*\}[^<>{}]*)*)</g)) {
    const text = (m[1] ?? '').replace(/\{[^{}]*\}/g, ' ').replace(/\s+/g, ' ').trim();
    if (text.length > 0) found.push(text);
  }
  return found;
}

describe('experiment component source', () => {
  const files = readdirSync(DIR).filter((f) => /\.(ts|tsx)$/.test(f));

  it('finds the Milestone E components', () => {
    for (const name of ['ComparisonView.tsx', 'CoveragePanel.tsx', 'comparisonLabels.ts', 'phrases.ts']) {
      expect(files).toContain(name);
    }
  });

  it('actually extracts the literals it scans', () => {
    const literals = literalsOf(readFileSync(join(DIR, 'ComparisonView.tsx'), 'utf8'));
    expect(literals).toContain('Not computed in this snapshot');
    expect(literals).toContain('Baseline summary');
    expect(literals.length).toBeGreaterThan(20);
  });

  it.each(files)('%s has no prohibited term in any string literal or JSX text', (file) => {
    const literals = literalsOf(readFileSync(join(DIR, file), 'utf8'));
    const offenders = literals.filter((text) => findProhibited(text) !== null);
    expect(offenders).toEqual([]);
  });
});
