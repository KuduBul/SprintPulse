/**
 * Golden fixture re-recorder (task 10.1, R31.6).
 *
 * Re-records every scenario's `expected.json` by running the SAME pipeline the
 * golden test uses (via the shared harness), so recording can never drift from
 * what the test checks. Recording is a deliberate, reviewed act: the script
 * REFUSES to write anything unless it is run with the environment variable
 * `RECORD_GOLDEN=1`. Without it, it prints what it would re-record and exits
 * non-zero, so it is safe to run by accident and the recorded diff is always a
 * conscious change committed on purpose.
 *
 * This is a plain Node entry point (no `npm run` wrapper, per the design) — run
 * it with tsx so the TypeScript + `@/` aliases resolve:
 *
 *   # dry run (default): refuses to overwrite, lists scenarios
 *   npx tsx tests/fixtures/diagnostics/record.ts
 *
 *   # actually re-record (deliberate):
 *   RECORD_GOLDEN=1 npx tsx tests/fixtures/diagnostics/record.ts
 *
 *   # re-record a single scenario:
 *   RECORD_GOLDEN=1 npx tsx tests/fixtures/diagnostics/record.ts blocked-detour
 *
 * The script writes only `expected.json`; it never touches `config.json`,
 * `input.json` or any `source/*.json`. Output is stable, pretty-printed JSON
 * with a trailing newline so re-recording produces a clean, reviewable diff.
 */
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { discoverScenarios, runScenario, toExpected, type Scenario } from './harness';
import { discoverComparisonScenarios, runComparisonScenario } from './comparisonHarness';

/** Serialise an expected output to stable, diff-friendly JSON. */
function serialize(expected: unknown): string {
  return `${JSON.stringify(expected, null, 2)}\n`;
}

/** Write one scenario's `expected.json`, returning the path written. */
function record(scenario: Scenario): string {
  const expected = toExpected(runScenario(scenario));
  const path = join(scenario.dir, 'expected.json');
  writeFileSync(path, serialize(expected), 'utf8');
  return path;
}

function main(): void {
  const recordEnabled = process.env.RECORD_GOLDEN === '1';
  const onlyName = process.argv[2];
  let scenarios = discoverScenarios();
  if (onlyName) scenarios = scenarios.filter((s) => s.name === onlyName);
  // Comparison fixtures (flow-experiment-support R21.3): same rules, own harness.
  let comparisons = discoverComparisonScenarios();
  if (onlyName) comparisons = comparisons.filter((s) => s.name === onlyName);
  if (scenarios.length === 0 && comparisons.length === 0) {
    const scope = onlyName ? ` matching "${onlyName}"` : '';
    console.log(`No golden fixture scenarios found${scope} under tests/fixtures/diagnostics/.`);
    return;
  }
  if (!recordEnabled) {
    // Refuse to overwrite unless explicitly asked (R31.6: recording is deliberate).
    console.error(
      'Refusing to overwrite expected.json: re-recording is a deliberate act.\n' +
        'Set RECORD_GOLDEN=1 to re-record. Would re-record:',
    );
    for (const s of [...scenarios, ...comparisons]) console.error(`  - ${s.name}`);
    process.exitCode = 1;
    return;
  }
  for (const scenario of scenarios) {
    const path = record(scenario);
    console.log(`Recorded ${path}`);
  }
  for (const scenario of comparisons) {
    const path = join(scenario.dir, 'expected.json');
    writeFileSync(path, serialize(runComparisonScenario(scenario)), 'utf8');
    console.log(`Recorded ${path}`);
  }
  console.log(`Re-recorded ${scenarios.length + comparisons.length} scenario(s).`);
}
main();
