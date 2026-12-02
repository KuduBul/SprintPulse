/**
 * Golden fixture harness — shared pipeline runner (task 10.1, R31.2, R31.5, R31.6).
 *
 * This module is the single place that turns a fixture directory on disk into an
 * {@link EvidenceOutput}, so both the test (`tests/unit/diagnostics/golden.test.ts`)
 * and the re-recorder (`tests/fixtures/diagnostics/record.ts`) run byte-for-byte
 * the same pipeline. It is a test-support module (not shipped), but it still only
 * touches the pure core and the Jira mapper — it reads no clock and draws no
 * randomness of its own, so a fixture's output is a deterministic function of its
 * files (R31.2).
 *
 * Fixture shape (design "Golden fixtures"): each scenario lives at
 * `tests/fixtures/diagnostics/<scenario>/` and contains:
 *   - `config.json`   — the Team_Configuration (R31.1);
 *   - `input.json`    — As_Of_Time, Iteration, earlier Iterations, capability
 *                       report, history/reason maps, thresholds, field IDs;
 *   - `expected.json` — recorded Measures, Observations, Quality_State,
 *                       Completeness_Record and `ruleVersions` (R31.6);
 *   - `source/*.json` — optional raw Jira payloads exactly as the API returns
 *                       them (issues + changelogs), synthetic content only (R31.5).
 *
 * Two wirings are supported so the harness is robust to the exact EvidenceInput
 * the core needs (task 10.1 explicit requirement):
 *   - RAW-SOURCE: when `source/` exists, the raw Jira payloads run through the
 *     Jira mapper (`mapJiraIssue` / `mapJiraChangelog` — the "mapJiraPayload"
 *     step) and the Normalizer to produce Work_Items and Flow_Events, which are
 *     then assembled into an {@link EvidenceInput} using the scalar fields from
 *     `input.json`;
 *   - PRE-BUILT: otherwise `input.json` is loaded directly as a complete
 *     {@link EvidenceInput}.
 *
 * In both cases the resulting {@link EvidenceInput} is fed to
 * {@link evaluateEvidence}, which internally composes the rest of the pipeline
 * (asOfReconstructor → calculators → thresholdResolver → observationEngine →
 * qualityState), satisfying the full chain R31.2 requires.
 */
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';

import {
  mapJiraChangelog,
  mapJiraIssue,
  type FieldIds,
  type SourceHistory,
  type SourceItem,
} from '@/lib/diagnostics/connectors/jira/mapJiraPayload';
import { evaluateEvidence } from '@/lib/diagnostics/core/index';
import { normalize } from '@/lib/diagnostics/core/normalizer';
import { loadRuleSet } from '@/lib/diagnostics/core/ruleSet';
import type {
  CapabilityReport,
  EvidenceInput,
  EvidenceOutput,
  HistoryState,
  IterationSummary,
  ReasonCode,
  ResolvedThreshold,
  RuleId,
  TeamConfiguration,
} from '@/lib/diagnostics/core/types';

/** Absolute path to the scenarios root, resolved from this file's location. */
export const FIXTURES_ROOT = join(__dirname);

/** The `expected.json` shape the harness compares against and re-records. */
export interface ExpectedOutput {
  measures: EvidenceOutput['measures'];
  observations: EvidenceOutput['observations'];
  qualityState: EvidenceOutput['qualityState'];
  qualityIssues: EvidenceOutput['qualityIssues'];
  completeness: EvidenceOutput['completeness'];
  items: EvidenceOutput['items'];
  ruleResults: EvidenceOutput['ruleResults'];
  /** Rule_Version per rule the expected output was recorded with (R31.6). */
  ruleVersions: Partial<Record<RuleId, string>>;
}

/**
 * The scalar parts of an {@link EvidenceInput} that `input.json` always carries,
 * regardless of whether `items` / `events` come from raw source or the file
 * itself. When no `source/` directory is present, `items` and `events` are also
 * read from this file.
 */
interface InputFile {
  asOf: number;
  iteration: IterationSummary;
  earlierIterations: IterationSummary[];
  capabilities: CapabilityReport;
  history: Record<string, HistoryState>;
  reasonCodes: Record<string, ReasonCode>;
  thresholds: ResolvedThreshold[];
  /** Field IDs for the Jira mapper; only needed in the raw-source wiring. */
  fieldIds?: FieldIds;
  /**
   * Measure_Set_Version to evaluate with. Absent means Version 1, so every
   * pre-existing fixture keeps its recorded output unchanged.
   */
  measureSetVersion?: 1 | 2;
  /** Present only in the pre-built wiring. */
  items?: EvidenceInput['items'];
  events?: EvidenceInput['events'];
}

/** A discovered scenario: its name and the files that drive the pipeline. */
export interface Scenario {
  name: string;
  dir: string;
  /** True when a `source/` directory of raw Jira payloads is present. */
  hasRawSource: boolean;
}

// ---------------------------------------------------------------------------
// Discovery
// ---------------------------------------------------------------------------

/**
 * Lists every scenario directory under {@link FIXTURES_ROOT}. A directory counts
 * as a scenario only when it has both `config.json` and `input.json`, so stray
 * directories (or this harness's own files) are ignored. Returns an empty list
 * when the fixtures directory does not exist yet (task 10.2 has not run), so the
 * harness never crashes on zero scenarios.
 */
export function discoverScenarios(): Scenario[] {
  if (!existsSync(FIXTURES_ROOT)) return [];

  const entries = readdirSync(FIXTURES_ROOT);
  const scenarios: Scenario[] = [];

  for (const name of entries.sort()) {
    const dir = join(FIXTURES_ROOT, name);
    if (!statSync(dir).isDirectory()) continue;
    const hasConfig = existsSync(join(dir, 'config.json'));
    const hasInput = existsSync(join(dir, 'input.json'));
    if (!hasConfig || !hasInput) continue;
    scenarios.push({
      name,
      dir,
      hasRawSource: existsSync(join(dir, 'source')),
    });
  }

  return scenarios;
}

// ---------------------------------------------------------------------------
// File loading
// ---------------------------------------------------------------------------

/** Parse a JSON file, surfacing the path in any parse error. */
function readJson<T>(path: string): T {
  const text = readFileSync(path, 'utf8');
  try {
    return JSON.parse(text) as T;
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    throw new Error(`Failed to parse JSON at ${path}: ${reason}`);
  }
}

/** The raw-source wiring reads two optional arrays of payloads from `source/`. */
interface RawSource {
  /** Raw Jira issue payloads (one object per issue or an array per file). */
  issues: unknown[];
  /** Raw Jira changelog payloads, keyed by source ID, from `source/`. */
  changelogs: Array<{ sourceId: string; entries: unknown[] }>;
}

/**
 * Loads the raw Jira payloads from a scenario's `source/` directory. Two file
 * conventions are supported so fixtures can be authored naturally:
 *   - `issues.json`     — an array of raw Jira issues (or a `{ issues: [...] }`
 *                         wrapper, as the search API returns);
 *   - `changelogs.json` — an array of `{ sourceId, entries }` (or a
 *                         `{ changelogs: [...] }` wrapper).
 * Any other `*.json` file is read and merged so a fixture may also split issues
 * and changelogs across several files.
 */
function loadRawSource(dir: string, sourceDirName = 'source'): RawSource {
  const sourceDir = join(dir, sourceDirName);
  const issues: unknown[] = [];
  const changelogs: RawSource['changelogs'] = [];

  for (const file of readdirSync(sourceDir).sort()) {
    if (!file.endsWith('.json')) continue;
    const payload = readJson<unknown>(join(sourceDir, file));
    collectRawPayload(payload, issues, changelogs);
  }

  return { issues, changelogs };
}

/** Merge one source file's payload into the issue / changelog accumulators. */
function collectRawPayload(
  payload: unknown,
  issues: unknown[],
  changelogs: RawSource['changelogs'],
): void {
  if (Array.isArray(payload)) {
    // A bare array is treated as issues (the common case).
    issues.push(...payload);
    return;
  }
  if (payload === null || typeof payload !== 'object') return;

  const obj = payload as Record<string, unknown>;
  if (Array.isArray(obj.issues)) issues.push(...obj.issues);
  if (Array.isArray(obj.changelogs)) {
    for (const entry of obj.changelogs) {
      if (entry && typeof entry === 'object') {
        const e = entry as { sourceId?: unknown; entries?: unknown };
        if (typeof e.sourceId === 'string' && Array.isArray(e.entries)) {
          changelogs.push({ sourceId: e.sourceId, entries: e.entries });
        }
      }
    }
  }
  // A single changelog record `{ sourceId, entries }`.
  if (typeof obj.sourceId === 'string' && Array.isArray(obj.entries)) {
    changelogs.push({ sourceId: obj.sourceId, entries: obj.entries });
  }
  // A single issue object (has an `id` or `key`).
  if ('id' in obj || 'key' in obj) {
    if (!Array.isArray(obj.issues) && !('entries' in obj)) issues.push(obj);
  }
}

// ---------------------------------------------------------------------------
// EvidenceInput assembly
// ---------------------------------------------------------------------------

/**
 * A deterministic, injectable pseudonymiser for the harness. The real service
 * uses an HMAC keyed from a secret; fixtures must not depend on a secret, so the
 * harness maps a raw account ID to a stable `p_`-prefixed token with no clock or
 * randomness. This keeps mapped person refs synthetic and reproducible (R31.5).
 */
export function fixturePseudonymize(raw: string): string {
  return `p_${raw}`;
}

/**
 * Builds the complete {@link EvidenceInput} for a scenario, choosing the wiring
 * from whether raw source payloads are present (task 10.1 dual-shape support).
 */
export function buildEvidenceInput(
  scenario: Scenario,
  /**
   * Alternative payload directory under the scenario (e.g. `source-at-completion`
   * for pulled-after-sprint-end, R31.4). Defaults to the recorded `source/`.
   */
  sourceDirName = 'source',
): EvidenceInput {
  const config = readJson<TeamConfiguration>(join(scenario.dir, 'config.json'));
  const input = readJson<InputFile>(join(scenario.dir, 'input.json'));
  const ruleSet = loadRuleSet();

  if (!scenario.hasRawSource) {
    // PRE-BUILT: input.json already carries Work_Items and Flow_Events.
    return {
      items: input.items ?? [],
      events: input.events ?? [],
      history: input.history ?? {},
      reasonCodes: input.reasonCodes ?? {},
      iteration: input.iteration,
      earlierIterations: input.earlierIterations ?? [],
      asOf: input.asOf,
      config,
      capabilities: input.capabilities,
      thresholds: input.thresholds ?? [],
      ruleSet: ruleSet.descriptor,
      ...(input.measureSetVersion ? { measureSetVersion: input.measureSetVersion } : {}),
    };
  }

  // RAW-SOURCE: map raw Jira payloads, then normalise to Work_Items / Flow_Events.
  const fieldIds: FieldIds = input.fieldIds ?? {
    iterationFieldId: config.iterationFieldId,
    flaggedFieldId: config.blockingFieldId,
  };
  const raw = loadRawSource(scenario.dir, sourceDirName);

  const sourceItems: SourceItem[] = raw.issues.map((issue) =>
    mapJiraIssue(issue as Parameters<typeof mapJiraIssue>[0], fieldIds, fixturePseudonymize),
  );
  const sourceHistories: SourceHistory[] = raw.changelogs.map((cl) =>
    mapJiraChangelog(
      cl.sourceId,
      cl.entries as Parameters<typeof mapJiraChangelog>[1],
      fieldIds,
      fixturePseudonymize,
    ),
  );

  const normalized = normalize({ items: sourceItems, histories: sourceHistories, config });

  return {
    items: normalized.workItems,
    events: normalized.flowEvents,
    history: input.history ?? {},
    reasonCodes: input.reasonCodes ?? {},
    iteration: input.iteration,
    earlierIterations: input.earlierIterations ?? [],
    asOf: input.asOf,
    config,
    capabilities: input.capabilities,
    thresholds: input.thresholds ?? [],
    ruleSet: ruleSet.descriptor,
    ...(input.measureSetVersion ? { measureSetVersion: input.measureSetVersion } : {}),
  };
}

/**
 * Builds the {@link EvidenceInput} for a scenario from Work_Items and Flow_Events
 * produced elsewhere (the Connector_Port contract harness, R31.7), so the same
 * `config.json` / `input.json` scalars drive both routes. `history` overrides the
 * file's map when the caller classified it from a Page_Ledger.
 */
export function buildEvidenceInputFrom(
  scenario: Scenario,
  workItems: EvidenceInput['items'],
  flowEvents: EvidenceInput['events'],
  history?: Record<string, HistoryState>,
): EvidenceInput {
  const config = readJson<TeamConfiguration>(join(scenario.dir, 'config.json'));
  const input = readJson<InputFile>(join(scenario.dir, 'input.json'));
  return {
    items: workItems,
    events: flowEvents,
    history: history ?? input.history ?? {},
    reasonCodes: input.reasonCodes ?? {},
    iteration: input.iteration,
    earlierIterations: input.earlierIterations ?? [],
    asOf: input.asOf,
    config,
    capabilities: input.capabilities,
    thresholds: input.thresholds ?? [],
    ruleSet: loadRuleSet().descriptor,
    ...(input.measureSetVersion ? { measureSetVersion: input.measureSetVersion } : {}),
  };
}

/** The rate-limit script a scenario's `input.json` may carry (design: golden fixtures). */
export interface RateLimitStep {
  path: string;
  /** Request cursor the throttle applies to (`null` = first page). */
  cursor: string | null;
  /** Responses served, in order, before the recorded page is served. */
  responses: Array<{ status: 429 | 503; retryAfter: string }>;
}

/** Reads the optional `rateLimitScript` from a scenario's `input.json`. */
export function loadRateLimitScript(scenario: Scenario): RateLimitStep[] {
  const input = readJson<InputFile & { rateLimitScript?: RateLimitStep[] }>(
    join(scenario.dir, 'input.json'),
  );
  return input.rateLimitScript ?? [];
}

/** Reads a JSON file under a scenario directory (e.g. `transport/*.json`). */
export function readScenarioJson<T>(scenario: Scenario, relativePath: string): T {
  return readJson<T>(join(scenario.dir, relativePath));
}

/** Runs the full pipeline for a scenario and returns its {@link EvidenceOutput}. */
export function runScenario(scenario: Scenario, sourceDirName = 'source'): EvidenceOutput {
  return evaluateEvidence(buildEvidenceInput(scenario, sourceDirName));
}

/**
 * Projects an {@link EvidenceOutput} plus the current rule versions onto the
 * {@link ExpectedOutput} shape stored in `expected.json`. Used both to compare
 * (the test) and to write (the recorder), so the two never diverge.
 */
export function toExpected(output: EvidenceOutput): ExpectedOutput {
  const ruleSet = loadRuleSet();
  return {
    measures: output.measures,
    observations: output.observations,
    qualityState: output.qualityState,
    qualityIssues: output.qualityIssues,
    completeness: output.completeness,
    items: output.items,
    ruleResults: output.ruleResults,
    ruleVersions: ruleSet.descriptor.rules,
  };
}

/** Loads a scenario's recorded `expected.json`. */
export function loadExpected(scenario: Scenario): ExpectedOutput {
  return readJson<ExpectedOutput>(join(scenario.dir, 'expected.json'));
}

/** True when a scenario has a recorded `expected.json` to compare against. */
export function hasExpected(scenario: Scenario): boolean {
  return existsSync(join(scenario.dir, 'expected.json'));
}

// ---------------------------------------------------------------------------
// Rule_Version pin check (R31.6)
// ---------------------------------------------------------------------------

/** One rule whose recorded Rule_Version no longer matches the current rule set. */
export interface RuleVersionDrift {
  ruleId: RuleId;
  recorded: string;
  current: string;
}

/**
 * Compares the Rule_Versions recorded in `expected.json` with the current rule
 * set. Returns one entry per rule whose version changed, in rule-ID order. The
 * test turns each into the exact R31.6 failure message. A rule recorded in the
 * fixture but absent from the current rule set, or vice versa, is treated as a
 * change (old / new shown as the literal `absent`) so neither is silently
 * ignored.
 */
export function ruleVersionDrifts(expected: ExpectedOutput): RuleVersionDrift[] {
  const current = loadRuleSet().descriptor.rules;
  const recorded = expected.ruleVersions ?? {};

  const ruleIds = new Set<RuleId>([
    ...(Object.keys(recorded) as RuleId[]),
    ...(Object.keys(current) as RuleId[]),
  ]);

  const drifts: RuleVersionDrift[] = [];
  for (const ruleId of [...ruleIds].sort()) {
    const recordedVersion = recorded[ruleId] ?? 'absent';
    const currentVersion = current[ruleId] ?? 'absent';
    if (recordedVersion !== currentVersion) {
      drifts.push({ ruleId, recorded: recordedVersion, current: currentVersion });
    }
  }
  return drifts;
}

// ---------------------------------------------------------------------------
// Field-by-field diff (R31.2)
// ---------------------------------------------------------------------------

/** One mismatch between actual and expected, located by a dotted field path. */
export interface FieldDiff {
  path: string;
  expected: string;
  actual: string;
}

/** Render a value for a readable, stable diff line. */
function renderValue(value: unknown): string {
  if (value === undefined) return 'undefined';
  return JSON.stringify(value);
}

/** True for plain objects (not arrays, not null) we should recurse into. */
function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Walks `actual` and `expected` in parallel, emitting one {@link FieldDiff} per
 * differing leaf keyed by its dotted path (e.g. `measures[0].numerator.value`),
 * instead of a single deep-equal dump (R31.2). Objects and arrays are recursed
 * so a mismatch names the exact field; a type or length difference is reported
 * at the node where it occurs. The walk is bounded by the structures compared,
 * so it always terminates.
 */
export function diffFields(actual: unknown, expected: unknown, path = ''): FieldDiff[] {
  // Fast path: deep-equal subtrees contribute nothing.
  if (renderValue(actual) === renderValue(expected)) return [];

  const diffs: FieldDiff[] = [];

  if (Array.isArray(actual) && Array.isArray(expected)) {
    const max = Math.max(actual.length, expected.length);
    if (actual.length !== expected.length) {
      diffs.push({
        path: `${path || 'root'}.length`,
        expected: String(expected.length),
        actual: String(actual.length),
      });
    }
    for (let i = 0; i < max; i += 1) {
      diffs.push(...diffFields(actual[i], expected[i], `${path}[${i}]`));
    }
    return diffs;
  }

  if (isPlainObject(actual) && isPlainObject(expected)) {
    const keys = [...new Set([...Object.keys(actual), ...Object.keys(expected)])].sort();
    for (const key of keys) {
      const childPath = path ? `${path}.${key}` : key;
      diffs.push(...diffFields(actual[key], expected[key], childPath));
    }
    return diffs;
  }

  // Leaf (or type) mismatch.
  diffs.push({
    path: path || 'root',
    expected: renderValue(expected),
    actual: renderValue(actual),
  });
  return diffs;
}

/** Format a diff list into a readable multi-line message for a test failure. */
export function formatDiffs(scenarioName: string, diffs: readonly FieldDiff[]): string {
  const lines = diffs.map((d) => `  ${d.path}\n    expected: ${d.expected}\n    actual:   ${d.actual}`);
  return `Fixture ${scenarioName}: ${diffs.length} field(s) differ from expected.json:\n${lines.join('\n')}`;
}

// ---------------------------------------------------------------------------
// Fixture hygiene scan (R31.5)
// ---------------------------------------------------------------------------

/** One hygiene violation found in a fixture file. */
export interface HygieneViolation {
  file: string;
  kind: 'non_example_host' | 'email';
  value: string;
}

/** Matches any `*.atlassian.net` host. */
const ATLASSIAN_HOST_RE = /([a-z0-9-]+)\.atlassian\.net/gi;
/** Matches an email-shaped value. */
const EMAIL_RE = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g;
/** The only permitted Atlassian host in a public fixture (R31.5). */
const ALLOWED_HOST = 'example.atlassian.net';

/**
 * Scans every file under the fixtures tree for synthetic-data violations: any
 * `atlassian.net` host other than `example.atlassian.net`, or any email-shaped
 * value anywhere (R31.5). Returns one violation per offending match so the test
 * can report them all at once. Only files are read; directories are walked.
 */
export function scanFixtureHygiene(root: string = FIXTURES_ROOT): HygieneViolation[] {
  if (!existsSync(root)) return [];
  const violations: HygieneViolation[] = [];
  walkFiles(root, (file) => scanFileHygiene(file, violations));
  return violations;
}

/** Recurse a directory, invoking `onFile` for every file. */
function walkFiles(dir: string, onFile: (file: string) => void): void {
  for (const name of readdirSync(dir).sort()) {
    const full = join(dir, name);
    const stat = statSync(full);
    if (stat.isDirectory()) walkFiles(full, onFile);
    else onFile(full);
  }
}

/** Scan a single fixture file's text for host and email violations (R31.5). */
function scanFileHygiene(file: string, violations: HygieneViolation[]): void {
  // Skip the harness's own TypeScript helpers; only scan fixture data files.
  if (file.endsWith('.ts')) return;

  const text = readFileSync(file, 'utf8');

  for (const match of text.matchAll(ATLASSIAN_HOST_RE)) {
    const host = match[0].toLowerCase();
    if (host !== ALLOWED_HOST) {
      violations.push({ file, kind: 'non_example_host', value: match[0] });
    }
  }

  for (const match of text.matchAll(EMAIL_RE)) {
    // `example.atlassian.net` contains no `@`, so any email match is a violation.
    violations.push({ file, kind: 'email', value: match[0] });
  }
}
