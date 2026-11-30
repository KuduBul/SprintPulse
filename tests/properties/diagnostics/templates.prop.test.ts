/**
 * Properties of Observation text rendering and the prohibited-term policy (tasks 8.2-8.5).
 *
 *  - Property 78: Template rendering uses only typed values (R25.1, R25.2, R25.3)
 *  - Property 79: Prohibited-term matching (R25.7)
 *  - Property 80: Rule sets with prohibited terms are rejected (R25.8)
 *  - Property 81: Rendered Observation text is clean (R25.9, R25.10, R26.1, R26.2)
 */
import fc from 'fast-check';
import { describe, expect, it } from 'vitest';

import { evaluateEvidence } from '@/lib/diagnostics/core/index';
import {
  PROHIBITED_TERMS_V1,
  findProhibited,
  matchProhibited,
} from '@/lib/diagnostics/core/prohibitedTerms';
import {
  DEFAULT_RULE_DEFINITIONS,
  RulesetRejectedError,
  loadRuleSet,
  type RuleDefinition,
} from '@/lib/diagnostics/core/ruleSet';
import {
  STAGE_LABELS,
  TEMPLATE_UNITS,
  THRESHOLD_SOURCE_LABELS,
  TemplateRenderError,
  formatNumber,
  renderTemplate,
  type TemplateValue,
} from '@/lib/diagnostics/core/templates';
import type { Stage, ThresholdSource } from '@/lib/diagnostics/core/types';

import { evidenceScenarioArb } from './arbitraries';

const NUM_RUNS = 200;
const UNIT_ALTERNATION = TEMPLATE_UNITS.join('|');

// ---------------------------------------------------------------------------
// Property 78
// ---------------------------------------------------------------------------

const unitArb = fc.constantFrom(...TEMPLATE_UNITS);
const stageArb = fc.constantFrom<Stage>(...(Object.keys(STAGE_LABELS) as Stage[]));
const sourceArb = fc.constantFrom<ThresholdSource>(...(Object.keys(THRESHOLD_SOURCE_LABELS) as ThresholdSource[]));
const numberArb = fc.oneof(
  fc.integer({ min: -1000, max: 100_000 }),
  fc.double({ min: -1000, max: 100_000, noNaN: true, noDefaultInfinity: true }),
);

const typedValueArb: fc.Arbitrary<TemplateValue> = fc.oneof(
  fc.record({ kind: fc.constant('number' as const), value: numberArb, unit: unitArb }),
  fc.record({ kind: fc.constant('count' as const), value: fc.nat({ max: 10_000 }) }),
  fc.record({ kind: fc.constant('stage' as const), stage: stageArb }),
  fc.record({ kind: fc.constant('thresholdSource' as const), source: sourceArb }),
);

/** Literal words contain letters only, so any digit in the output comes from a typed value. */
const wordArb = fc.stringMatching(/^[a-z]{1,8}$/);

/** A template plus matching typed values: literal words interleaved with `{pN}` placeholders. */
const templateCaseArb = fc
  .array(fc.tuple(wordArb, typedValueArb), { minLength: 1, maxLength: 5 })
  .map((parts) => {
    const values: Record<string, TemplateValue> = {};
    const template = parts
      .map(([word, value], index) => {
        values[`p${index}`] = value;
        return `${word} {p${index}}`;
      })
      .join(' — ');
    return { parts, template, values };
  });

describe('Property 78: Template rendering uses only typed values (R25.1, R25.2, R25.3)', () => {
  it('renders each placeholder as its typed value with a unit, integer or one decimal place', () => {
    fc.assert(
      fc.property(templateCaseArb, ({ parts, template, values }) => {
        const text = renderTemplate(template, values);

        // Every number is an integer or has exactly one decimal place and an allowed unit (R25.2).
        const numberPattern = new RegExp(`(-?\\d+(?:\\.\\d+)?)(?: (?:${UNIT_ALTERNATION})|%)`, 'g');
        const bareNumbers = text.match(/-?\d+(?:\.\d+)?/g) ?? [];
        const unitNumbers = [...text.matchAll(numberPattern)].map((m) => m[1] ?? '');
        expect(unitNumbers).toEqual(bareNumbers);
        for (const n of bareNumbers) expect(n).toMatch(/^-?\d+(\.\d)?$/);

        // Each typed value contributes exactly its canonical rendering (R25.1).
        const expected = parts
          .map(([word, value]) => {
            switch (value.kind) {
              case 'number':
                return `${word} ${value.unit === '%' ? `${formatNumber(value.value)}%` : `${formatNumber(value.value)} ${value.unit}`}`;
              case 'count':
                return `${word} ${formatNumber(value.value)} work items`;
              case 'stage':
                return `${word} ${STAGE_LABELS[value.stage]}`;
              case 'thresholdSource':
                return `${word} ${THRESHOLD_SOURCE_LABELS[value.source]}`;
            }
          })
          .join(' — ');
        expect(text).toBe(expected);
      }),
      { numRuns: NUM_RUNS },
    );
  });

  it('rejects a placeholder without a typed value instead of emitting free text', () => {
    fc.assert(
      fc.property(wordArb, typedValueArb, (name, value) => {
        expect(() => renderTemplate(`x {${name}}`, { other_name_: value })).toThrow(TemplateRenderError);
      }),
      { numRuns: 50 },
    );
  });

  it('never leaks titles, keys or the Iteration name into Observation text', () => {
    fc.assert(
      fc.property(evidenceScenarioArb, ({ input, tokens }) => {
        const output = evaluateEvidence(structuredClone(input));
        for (const { text } of output.observations) {
          for (const free of [...tokens.titles, ...tokens.keys, tokens.iterationName]) {
            expect(text).not.toContain(free);
          }
        }
      }),
      { numRuns: 100 },
    );
  });

  // KNOWN BUG (reported, not fixed: no lib/ changes in this task). The DATA_QUALITY template needs a
  // `{value}` count but the engine supplies only `remediation`, so the renderer throws and falls back to
  // `defaultRuleTextRenderer`, which emits the Quality_Issue remediation verbatim. For UNMAPPED_STATUS that
  // remediation embeds the source status name and ID (core/index.ts collectUpstreamIssues), e.g.
  // 'Map status "Cancelled" (s-cancelled) to a Flow Stage ...' -> source free text in Observation text (R25.3).
  // Counterexample: one item whose current status is configured but in no Stage set. Remove `.fails` once fixed.
  it.fails('never leaks status names or status IDs into Observation text (R25.3)', () => {
    fc.assert(
      fc.property(evidenceScenarioArb, ({ input }) => {
        const output = evaluateEvidence(structuredClone(input));
        const statuses = Object.entries(input.config.statuses).flatMap(([id, s]) => [id, s.name]);
        for (const { text } of output.observations) {
          for (const free of statuses) expect(text).not.toContain(free);
        }
      }),
      { numRuns: 100 },
    );
  });

  // KNOWN BUG (reported, not fixed: no lib/ changes in this task). `evaluateEvidence`'s templates-backed
  // renderer falls back to `defaultRuleTextRenderer` whenever a template placeholder has no typed value:
  // the engine passes no `threshold` for REWORK, so "Moved backward {value} times — threshold {threshold}
  // ({source})" throws and the fallback text "Work_Item had 1 backward transitions." has a bare number
  // with no unit (R25.2) and no threshold value / Threshold_Source label (R25.1). Counterexample: one item
  // in 'not_started' -> 'testing' -> 'not_started' (REWORK Observation). Remove `.fails` once fixed.
  it.fails('renders numbers with an allowed unit and the Threshold value and source label (R25.1, R25.2)', () => {
    fc.assert(
      fc.property(evidenceScenarioArb, ({ input }) => {
        const output = evaluateEvidence(structuredClone(input));
        for (const observation of output.observations) {
          const { text } = observation;
          for (const n of text.match(/-?\d+(?:\.\d+)?/g) ?? []) expect(n).toMatch(/^-?\d+(\.\d)?$/);
          const unitPattern = new RegExp(`\\d(?: (?:${UNIT_ALTERNATION})|%)`);
          if (/\d/.test(text)) expect(text).toMatch(unitPattern);
          if (observation.threshold !== 'not_applicable') {
            expect(text).toContain(THRESHOLD_SOURCE_LABELS[observation.threshold.source]);
            expect(text).toContain(formatNumber(observation.threshold.value));
          }
        }
      }),
      { numRuns: 100 },
    );
  });
});

// ---------------------------------------------------------------------------
// Property 79
// ---------------------------------------------------------------------------

const termArb = fc.constantFrom(...PROHIBITED_TERMS_V1);
/** Characters that are neither letters nor digits (so they form a word boundary). */
const boundaryArb = fc.stringMatching(/^[ .,;:!?()"'/_-]{0,3}$/);
const wordCharsArb = fc.stringMatching(/^[a-zA-Z0-9]{1,4}$/);

/** The term with arbitrary letter case per character and arbitrary whitespace runs in phrases. */
const casedTermArb = (term: string): fc.Arbitrary<string> =>
  fc
    .tuple(
      fc.array(fc.boolean(), { minLength: term.length, maxLength: term.length }),
      fc.array(fc.constantFrom(' ', '  ', '\t', '\n'), { minLength: 4, maxLength: 4 }),
    )
    .map(([upper, spaces]) => {
      let spaceIndex = 0;
      return [...term]
        .map((ch, i) => {
          if (ch === ' ') return spaces[spaceIndex++ % spaces.length] ?? ' ';
          return upper[i] ? ch.toUpperCase() : ch;
        })
        .join('');
    });

describe('Property 79: Prohibited-term matching (R25.7)', () => {
  it('finds a term in any letter case between non-letter boundaries', () => {
    fc.assert(
      fc.property(
        termArb.chain((term) => fc.tuple(fc.constant(term), casedTermArb(term), boundaryArb, boundaryArb)),
        ([term, cased, before, after]) => {
          const text = `${before}${cased}${after}`;
          expect(matchProhibited(text, [term])).toEqual([term]);
          expect(findProhibited(text, [term])).toBe(term);
          // The default list also finds it (some other term may be reported first).
          expect(findProhibited(text)).not.toBeNull();
        },
      ),
      { numRuns: NUM_RUNS },
    );
  });

  it('does not match a term embedded in a longer word (letters or digits on either side)', () => {
    fc.assert(
      fc.property(
        termArb.chain((term) =>
          fc.tuple(
            fc.constant(term),
            casedTermArb(term),
            fc.oneof(
              fc.tuple(wordCharsArb, fc.constant('')),
              fc.tuple(fc.constant(''), wordCharsArb),
              fc.tuple(wordCharsArb, wordCharsArb),
            ),
            boundaryArb,
          ),
        ),
        ([term, cased, [glueBefore, glueAfter], boundary]) => {
          const text = `${boundary}${glueBefore}${cased}${glueAfter}${boundary}`;
          expect(matchProhibited(text, [term])).toEqual([]);
        },
      ),
      { numRuns: NUM_RUNS },
    );
  });

  it('examples: "late" matches, "latest" and "template" do not', () => {
    expect(findProhibited('This is LATE.')).toBe('late');
    expect(findProhibited('the latest template')).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// Property 80
// ---------------------------------------------------------------------------

type InsertionTarget = 'template' | 'label' | 'remediation';
const targetArb = fc.constantFrom<InsertionTarget>('template', 'label', 'remediation');

describe('Property 80: Rule sets with prohibited terms are rejected (R25.8)', () => {
  it('the shipped rule set loads', () => {
    expect(() => loadRuleSet()).not.toThrow();
  });

  it('throws RULESET_REJECTED naming the rule and term when a term is inserted into a template, label or remediation', () => {
    fc.assert(
      fc.property(
        fc.integer({ min: 0, max: DEFAULT_RULE_DEFINITIONS.length - 1 }),
        termArb.chain((term) => fc.tuple(fc.constant(term), casedTermArb(term))),
        targetArb,
        (ruleIndex, [term, cased], target) => {
          const base = DEFAULT_RULE_DEFINITIONS[ruleIndex] as RuleDefinition;
          const definitions: RuleDefinition[] = DEFAULT_RULE_DEFINITIONS.map((d) => ({ ...d, labels: [...d.labels] }));
          let extras: Parameters<typeof loadRuleSet>[1] = {};
          let expectedRule: string = base.id;

          if (target === 'template') {
            definitions[ruleIndex] = { ...base, template: `${base.template} ${cased}` };
          } else if (target === 'label') {
            definitions[ruleIndex] = { ...base, labels: [...base.labels, `Label ${cased}`] };
          } else {
            extras = { remediationTexts: { SOME_CODE: `Fix it, ${cased} here` } };
            expectedRule = 'DATA_QUALITY';
          }

          let thrown: unknown;
          let loaded: unknown;
          try {
            loaded = loadRuleSet(definitions, extras);
          } catch (error) {
            thrown = error;
          }
          expect(loaded).toBeUndefined();
          expect(thrown).toBeInstanceOf(RulesetRejectedError);
          const error = thrown as RulesetRejectedError;
          expect(error.code).toBe('RULESET_REJECTED');
          expect(error.ruleId).toBe(expectedRule);
          expect(error.term).toBe(term);
          expect(error.field).toBe(target);
          expect(error.message).toContain(expectedRule);
          expect(error.message).toContain(term);
        },
      ),
      { numRuns: NUM_RUNS },
    );
  });
});

// ---------------------------------------------------------------------------
// Property 81
// ---------------------------------------------------------------------------

describe('Property 81: Rendered Observation text is clean (R25.9, R25.10, R26.1, R26.2)', () => {
  it('contains no prohibited term and no assignee or actor identity, even when source text is hostile', () => {
    fc.assert(
      fc.property(evidenceScenarioArb, ({ input, tokens }) => {
        // Source titles and statuses carry prohibited words; none may reach Observation text.
        const hostile = structuredClone(input);
        hostile.items = hostile.items.map((item) => ({ ...item, title: `${item.title} late issue because blame` }));
        const output = evaluateEvidence(hostile);
        for (const { text } of output.observations) {
          expect(matchProhibited(text)).toEqual([]);
          for (const identity of tokens.people) expect(text).not.toContain(identity);
        }
      }),
      { numRuns: 100 },
    );
  });
});
