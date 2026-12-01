/**
 * Prohibited-term list — `core/prohibitedTerms.ts` (R25.6, R25.7).
 *
 * A VERSIONED list of terms that must never appear in Observation text. The
 * version string is folded into the rule-set version recorded on every
 * Evidence_Snapshot (see {@link RuleSet.prohibitedTermsVersion} in
 * `core/types.ts`), so a Snapshot pins the exact wording policy that was in
 * force when it was built (R25.6).
 *
 * Matching is case-insensitive and on WHOLE words or WHOLE phrases (R25.7):
 * "late" matches "Late" and "LATE" but not "latest" or "template". Phrases such
 * as "must discuss" match across any run of whitespace between their words.
 *
 * Purity contract for everything under `lib/diagnostics/core` (R13.10, design
 * D1): no clock reads, no randomness, no I/O, no connector/database/framework
 * imports. These are pure functions of their text input.
 */

/**
 * Current prohibited-term list version. Bump when {@link PROHIBITED_TERMS}
 * changes so that older Snapshots keep referencing the exact list that was in
 * force when they were published (R25.6).
 */
export const PROHIBITED_TERMS_VERSION = 'prohibited-terms@2.0.0' as const;

/**
 * Version 1 of the prohibited-term list (R25.6). Holds at least the terms the
 * requirement enumerates. "issue"/"issues" are banned outright: the
 * connector-neutral term for a unit of work is "work item".
 */
export const PROHIBITED_TERMS_V1 = [
  'must discuss',
  'problem',
  'problems',
  'issue',
  'issues',
  'bad',
  'poor',
  'late',
  'failed by',
  'because',
  'due to',
  'fault',
  'blame',
] as const;

/**
 * Terms version 2 adds (flow-experiment-support R17.4, R20.3): words that read
 * as a verdict on a team or an experiment. Appended to the version 1 list.
 */
export const PROHIBITED_TERMS_V2_ADDITIONS = [
  'improved',
  'worsened',
  'better',
  'worse',
  'significant',
  'success',
  'failure',
  'winner',
  'loser',
] as const;

/** Version 2 of the prohibited-term list: version 1 plus {@link PROHIBITED_TERMS_V2_ADDITIONS}. */
export const PROHIBITED_TERMS_V2: readonly string[] = [
  ...PROHIBITED_TERMS_V1,
  ...PROHIBITED_TERMS_V2_ADDITIONS,
];

/** The list in force now; it is what {@link PROHIBITED_TERMS_VERSION} names. */
export const PROHIBITED_TERMS: readonly string[] = PROHIBITED_TERMS_V2;

/** Escape regex metacharacters in a literal term before it is embedded in a pattern. */
function escapeRegExp(literal: string): string {
  return literal.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Build a whole-word, case-insensitive matcher for one term (R25.7).
 *
 * Boundaries are "not a letter or digit" on either side, expressed with Unicode
 * property escapes (`\p{L}`, `\p{N}`), so "late" does not match inside "latest"
 * or "template" but does match when flanked by spaces, punctuation or string
 * ends. Internal spaces in a phrase match any run of whitespace (`\s+`).
 */
function buildTermPattern(term: string): RegExp {
  const body = escapeRegExp(term).replace(/\s+/g, '\\s+');
  return new RegExp(`(?<![\\p{L}\\p{N}])${body}(?![\\p{L}\\p{N}])`, 'iu');
}

/** Pre-compiled patterns for the current list {@link PROHIBITED_TERMS}, in list order. */
const V1_PATTERNS: ReadonlyArray<{ term: string; pattern: RegExp }> = PROHIBITED_TERMS.map(
  (term) => ({ term, pattern: buildTermPattern(term) }),
);

/**
 * Return the first prohibited term found in `text` under the whole-word,
 * case-insensitive rules of R25.7, or `null` when the text is clean. Terms are
 * tested in list order, so the returned term is deterministic.
 *
 * @example
 * findProhibited('This is late'); // 'late'
 * findProhibited('the latest template'); // null
 */
export function findProhibited(
  text: string,
  terms: readonly string[] = PROHIBITED_TERMS,
): string | null {
  const patterns =
    terms === PROHIBITED_TERMS
      ? V1_PATTERNS
      : terms.map((term) => ({ term, pattern: buildTermPattern(term) }));
  for (const { term, pattern } of patterns) {
    if (pattern.test(text)) return term;
  }
  return null;
}

/**
 * Return every prohibited term that appears in `text`, in list order, with no
 * duplicates. Empty when the text is clean (R25.7, R25.10 support).
 */
export function matchProhibited(
  text: string,
  terms: readonly string[] = PROHIBITED_TERMS,
): string[] {
  const patterns =
    terms === PROHIBITED_TERMS
      ? V1_PATTERNS
      : terms.map((term) => ({ term, pattern: buildTermPattern(term) }));
  const matched: string[] = [];
  for (const { term, pattern } of patterns) {
    if (pattern.test(text)) matched.push(term);
  }
  return matched;
}

/** True when `text` contains no prohibited term under the R25.7 matching rules. */
export function isClean(text: string, terms: readonly string[] = PROHIBITED_TERMS): boolean {
  return findProhibited(text, terms) === null;
}
