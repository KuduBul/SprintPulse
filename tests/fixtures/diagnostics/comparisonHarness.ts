/**
 * Golden comparison fixture harness (flow-experiment-support task 22.1; R21.3, R21.4).
 *
 * A comparison fixture lives at `tests/fixtures/diagnostics/<name>/` and holds:
 *   - `comparison.json`  — the period layout: which sub-scenario is which Iteration;
 *   - `iterations/<id>/` — one ordinary scenario per Iteration (config.json,
 *                          input.json, source/*.json), run through the SAME
 *                          pipeline as every other golden fixture;
 *   - `expected.json`    — the recorded comparison, with the pinned versions.
 *
 * Each Iteration's output is turned into the plain summary the Comparison_Service
 * would build from a published Snapshot, then fed to the pure `buildComparison`.
 * Synthetic data only (R31.5). Pure: no clock, no database.
 */
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { buildComparison, type ComparisonColumnInput, type ComparisonResult } from '@/lib/diagnostics/core/comparison';
import { canonicalDefinition, definitionHash } from '@/lib/diagnostics/core/definitionHash';
import { MEASURE_SET_VERSION_2 } from '@/lib/diagnostics/core/measures';
import { PROHIBITED_TERMS_VERSION } from '@/lib/diagnostics/core/prohibitedTerms';
import { loadRuleSet } from '@/lib/diagnostics/core/ruleSet';
import type { TeamConfiguration } from '@/lib/diagnostics/core/types';
import { withDefaults } from '@/lib/validators/diagnostics';
import { FIXTURES_ROOT, runScenario, type Scenario } from './harness';

export interface ComparisonSpec {
  description: string;
  includeInProgress: boolean;
  iterations: { dir: string; period: 'baseline' | 'experiment'; ordinal: number }[];
}

/** What `expected.json` of a comparison fixture holds. */
export interface ComparisonExpected {
  /** Versions the comparison was recorded with (R21.4). */
  pins: {
    measureSetVersion: number;
    prohibitedTermsVersion: string;
    ruleSetVersion: string;
    ruleVersions: Record<string, string>;
  };
  comparison: ComparisonResult;
}

export interface ComparisonScenario {
  name: string;
  dir: string;
}

function readJson<T>(path: string): T {
  return JSON.parse(readFileSync(path, 'utf8')) as T;
}

/** Fixture directories that hold a `comparison.json`. */
export function discoverComparisonScenarios(): ComparisonScenario[] {
  if (!existsSync(FIXTURES_ROOT)) return [];
  return readdirSync(FIXTURES_ROOT)
    .sort()
    .map((name) => ({ name, dir: join(FIXTURES_ROOT, name) }))
    .filter((s) => statSync(s.dir).isDirectory() && existsSync(join(s.dir, 'comparison.json')));
}

/** Runs every Iteration through the pipeline and builds the comparison. */
export function runComparisonScenario(scenario: ComparisonScenario): ComparisonExpected {
  const spec = readJson<ComparisonSpec>(join(scenario.dir, 'comparison.json'));
  const columns: ComparisonColumnInput[] = spec.iterations.map((entry) => {
    const dir = join(scenario.dir, entry.dir);
    const iterationScenario: Scenario = { name: `${scenario.name}/${entry.dir}`, dir, hasRawSource: true };
    const output = runScenario(iterationScenario);
    const config = withDefaults(
      readJson<TeamConfiguration>(join(dir, 'config.json')) as unknown as Parameters<typeof withDefaults>[0],
    );
    const input = readJson<{ asOf: number; iteration: { id: string; name: string; state: string; startTime?: string; endTime?: string } }>(
      join(dir, 'input.json'),
    );
    return {
      iterationId: input.iteration.id,
      iterationName: input.iteration.name,
      period: entry.period,
      ordinal: entry.ordinal,
      startTime: input.iteration.startTime ?? null,
      endTime: input.iteration.endTime ?? null,
      snapshot: {
        snapshotId: `snapshot-${input.iteration.id}`,
        revision: 1,
        asOf: new Date(input.asOf).toISOString(),
        measureSetVersion: MEASURE_SET_VERSION_2,
        definitionHash: definitionHash(config, MEASURE_SET_VERSION_2),
        definition: canonicalDefinition(config, MEASURE_SET_VERSION_2) as Record<string, unknown>,
        thresholdSignature: '[]',
        blockingSignal: output.blockingSignal ?? null,
        closeLagHours: output.closeLagHours ?? null,
        cloneWarning: output.qualityIssues.some((q) => q.code === 'BULK_CLONED_ITEMS'),
        qualityState: output.qualityState,
        inProgress: input.iteration.state === 'active',
        measures: output.measures,
      },
    };
  });
  const ruleSet = loadRuleSet();
  return {
    pins: {
      measureSetVersion: MEASURE_SET_VERSION_2,
      prohibitedTermsVersion: PROHIBITED_TERMS_VERSION,
      ruleSetVersion: ruleSet.version,
      ruleVersions: ruleSet.descriptor.rules as Record<string, string>,
    },
    comparison: buildComparison(columns, { includeInProgress: spec.includeInProgress }),
  };
}

export function loadComparisonExpected(scenario: ComparisonScenario): ComparisonExpected {
  return readJson<ComparisonExpected>(join(scenario.dir, 'expected.json'));
}

export function hasComparisonExpected(scenario: ComparisonScenario): boolean {
  return existsSync(join(scenario.dir, 'expected.json'));
}

/** Versions that differ between the recorded pins and the current ones (R21.4). */
export function comparisonPinDrifts(
  recorded: ComparisonExpected['pins'],
  current: ComparisonExpected['pins'],
): { what: string; recorded: string; current: string }[] {
  const drifts: { what: string; recorded: string; current: string }[] = [];
  const check = (what: string, a: unknown, b: unknown): void => {
    if (String(a) !== String(b)) drifts.push({ what, recorded: String(a), current: String(b) });
  };
  check('Measure_Set_Version', recorded.measureSetVersion, current.measureSetVersion);
  check('prohibited-term list version', recorded.prohibitedTermsVersion, current.prohibitedTermsVersion);
  check('rule set version', recorded.ruleSetVersion, current.ruleSetVersion);
  const ids = new Set([...Object.keys(recorded.ruleVersions), ...Object.keys(current.ruleVersions)]);
  for (const id of [...ids].sort()) {
    check(`rule ${id}`, recorded.ruleVersions[id] ?? 'absent', current.ruleVersions[id] ?? 'absent');
  }
  return drifts;
}
