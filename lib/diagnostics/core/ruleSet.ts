/**
 * Rule-set loader — `core/ruleSet.ts` (R25.6, R25.8, R25.9, R25.10, R24.1).
 *
 * Owns the versioned catalogue of Observation rules and a loader that admits a
 * rule set only when it is clean. Each rule carries a Rule_Version (R25.6), a
 * text template rendered by `core/templates.ts` into Observation text, and the
 * display labels the Evidence_View shows for it. The loader checks every
 * template, every Observation label and every DATA_QUALITY remediation text
 * against the versioned prohibited-term list, and REJECTS the whole rule set —
 * with a typed error naming the offending rule and term — on any match (R25.8).
 *
 * Because the only way to obtain a {@link LoadedRuleSet} is through
 * {@link loadRuleSet}, and loading fails loudly on a prohibited term, every
 * Observation rendered from a loaded rule set is clean by construction
 * (R25.9, R25.10): the check happens once, at load time, rather than on every
 * rendered string.
 *
 * Purity contract for everything under `lib/diagnostics/core` (R13.10, design
 * D1): no clock reads, no randomness, no I/O, no connector/database/framework
 * imports. Loading is a pure function of the catalogue it is given.
 */

import {
  PROHIBITED_TERMS_VERSION,
  findProhibited,
} from '@/lib/diagnostics/core/prohibitedTerms';
import type { Capability, RuleId, RuleSet } from '@/lib/diagnostics/core/types';

/** Semantic version of the built-in rule catalogue, folded into {@link RuleSet.version}. */
export const RULE_SET_VERSION = 'diagnostics-rules@1.0.2' as const;

/** Which Work_Items a rule is evaluated against (design registry note, R24.3). */
export type RuleScope = 'open_in_iteration' | 'all_members' | 'iteration' | 'snapshot';

/**
 * A single Observation rule definition. The loader validates the text fields of
 * each definition; the Observation_Engine (task 8.6) reads `capabilities`,
 * `appliesTo` and `template` when it evaluates matches and renders text.
 */
export interface RuleDefinition {
  id: RuleId;
  /** Rule_Version: a semantic version identifying this rule's exact logic (R25.6). */
  version: string;
  /** Capabilities the rule depends on; empty for rules that need none (R24.1). */
  capabilities: Capability[];
  /** Work_Items the rule is evaluated against (R24.3). */
  appliesTo: RuleScope;
  /** `core/templates.ts` template string rendered into Observation text (R25.1). */
  template: string;
  /** Display labels the Evidence_View shows for this rule (checked at load, R25.8). */
  labels: string[];
}

/** One validated rule, carrying its definition unchanged after the clean check. */
export interface LoadedRule {
  definition: RuleDefinition;
}

/**
 * A rule set that has passed the prohibited-term check. Holds the validated
 * rules keyed by ID and the {@link RuleSet} descriptor frozen on a Snapshot.
 */
export interface LoadedRuleSet {
  version: string;
  rules: Map<RuleId, LoadedRule>;
  descriptor: RuleSet;
}

/**
 * Typed `RULESET_REJECTED` error (R25.8). Names the offending rule and the
 * matched prohibited term, and where the term was found, so CI and the job
 * runner can report it without re-scanning. Carries no rendered Observation.
 */
export class RulesetRejectedError extends Error {
  readonly code = 'RULESET_REJECTED' as const;
  readonly ruleId: RuleId;
  readonly term: string;
  readonly field: 'template' | 'label' | 'remediation';

  constructor(ruleId: RuleId, term: string, field: 'template' | 'label' | 'remediation') {
    super(`RULESET_REJECTED: rule "${ruleId}" ${field} contains prohibited term "${term}"`);
    this.name = 'RulesetRejectedError';
    this.ruleId = ruleId;
    this.term = term;
    this.field = field;
  }
}

/**
 * Default Observation rule catalogue (R24.1). Rule IDs, capability dependencies
 * and application scope follow R24.1–R24.3. Templates interpolate only typed
 * values via `{name}` placeholders (R25.3) and are deliberately worded to avoid
 * every prohibited term. Bump a rule's version whenever its evaluation logic
 * or rendered text changes so golden fixtures pin the exact behaviour (R25.6,
 * R31.6). 1.0.1: templates and typed values were aligned so no rule renders
 * through a fallback; REWORK and CARRY_OVER have no Threshold placeholders;
 * DATA_QUALITY renders from typed fields only, never the remediation text.
 */
export const DEFAULT_RULE_DEFINITIONS: readonly RuleDefinition[] = [
  {
    id: 'CURRENTLY_BLOCKED',
    version: '1.0.1',
    capabilities: ['BLOCKING_HISTORY'],
    appliesTo: 'open_in_iteration',
    template: 'Currently blocked for {value} — ongoing at review time',
    labels: ['Currently blocked'],
  },
  {
    id: 'REPEATEDLY_BLOCKED',
    version: '1.0.1',
    capabilities: ['BLOCKING_HISTORY'],
    appliesTo: 'all_members',
    template: 'Repeatedly blocked: {value} — threshold {threshold} ({source})',
    labels: ['Repeatedly blocked'],
  },
  {
    id: 'REWORK',
    version: '1.0.1',
    capabilities: ['STAGE_HISTORY'],
    appliesTo: 'all_members',
    template: 'Moved backward {value}',
    labels: ['Reworked'],
  },
  {
    id: 'TESTING_WAIT',
    version: '1.0.0',
    capabilities: ['STAGE_HISTORY'],
    appliesTo: 'open_in_iteration',
    template: 'Testing age {value} — threshold {threshold} ({source})',
    labels: ['Waiting in testing'],
  },
  {
    id: 'AGEING_WIP',
    version: '1.0.0',
    capabilities: ['STAGE_HISTORY'],
    appliesTo: 'open_in_iteration',
    template: 'Active age {value} — threshold {threshold} ({source})',
    labels: ['Ageing work in progress'],
  },
  {
    id: 'STALE_FLOW',
    version: '1.0.0',
    capabilities: ['STAGE_HISTORY', 'UPDATED_TIMESTAMP'],
    appliesTo: 'open_in_iteration',
    template: 'No update for {value} — threshold {threshold} ({source})',
    labels: ['Stale flow'],
  },
  {
    id: 'CARRY_OVER',
    version: '1.0.1',
    capabilities: ['ITERATION_HISTORY'],
    appliesTo: 'all_members',
    template: 'Carried over from {value} before the current iteration',
    labels: ['Carried over'],
  },
  {
    id: 'NEVER_STARTED',
    // R31.6: qualityIssueCodes now populated on partial STAGE_HISTORY
    version: '1.0.1',
    capabilities: ['STAGE_HISTORY'],
    appliesTo: 'open_in_iteration',
    template: '{value} never left the not started stage',
    labels: ['Never started'],
  },
  {
    id: 'SCOPE_OVERLOAD',
    // R31.6: qualityIssueCodes now populated on partial STAGE_HISTORY
    version: '1.0.2',
    capabilities: ['STAGE_HISTORY'],
    appliesTo: 'iteration',
    template: 'Not started share {value} — threshold {threshold} ({source})',
    labels: ['Scope overload'],
  },
  {
    id: 'DATA_QUALITY',
    version: '1.0.1',
    capabilities: [],
    appliesTo: 'snapshot',
    template: 'Data quality finding: {finding} — {value} affected; capabilities: {capabilities}; measures: {measures}',
    labels: ['Data quality finding'],
  },
] as const;

/**
 * Extra prohibited-term check surfaces supplied alongside the catalogue (R25.8).
 * DATA_QUALITY remediation texts are rendered into Observation text, so they are
 * validated here too, attributed to the `DATA_QUALITY` rule.
 */
export interface RuleSetExtras {
  /** Quality_Issue remediation texts keyed by Quality_Issue code. */
  remediationTexts?: Readonly<Record<string, string>>;
}

/** Scan one text field; throw {@link RulesetRejectedError} on a prohibited term (R25.8). */
function assertClean(
  ruleId: RuleId,
  field: 'template' | 'label' | 'remediation',
  text: string,
): void {
  const term = findProhibited(text);
  if (term !== null) throw new RulesetRejectedError(ruleId, term, field);
}

/**
 * Load a rule set from a catalogue of {@link RuleDefinition}s (defaulting to
 * {@link DEFAULT_RULE_DEFINITIONS}), rejecting it if any template, Observation
 * label or remediation text contains a prohibited term (R25.8).
 *
 * On success returns a {@link LoadedRuleSet} whose `descriptor` is the
 * {@link RuleSet} frozen on an Evidence_Snapshot: the catalogue version, each
 * rule's Rule_Version (R25.6), and the prohibited-term list version (R25.6).
 * On failure throws {@link RulesetRejectedError} naming the rule and term and
 * produces nothing, so no unclean Observation can ever be rendered (R25.9,
 * R25.10).
 *
 * @throws {RulesetRejectedError} when a prohibited term is present.
 */
export function loadRuleSet(
  definitions: readonly RuleDefinition[] = DEFAULT_RULE_DEFINITIONS,
  extras: RuleSetExtras = {},
): LoadedRuleSet {
  const rules = new Map<RuleId, LoadedRule>();
  const ruleVersions: Partial<Record<RuleId, string>> = {};

  for (const definition of definitions) {
    assertClean(definition.id, 'template', definition.template);
    for (const label of definition.labels) assertClean(definition.id, 'label', label);
    rules.set(definition.id, { definition });
    ruleVersions[definition.id] = definition.version;
  }

  // DATA_QUALITY remediation texts are rendered into Observation text (R25.8).
  for (const remediation of Object.values(extras.remediationTexts ?? {})) {
    assertClean('DATA_QUALITY', 'remediation', remediation);
  }

  const descriptor: RuleSet = {
    version: RULE_SET_VERSION,
    rules: ruleVersions,
    prohibitedTermsVersion: PROHIBITED_TERMS_VERSION,
  };

  return { version: RULE_SET_VERSION, rules, descriptor };
}
