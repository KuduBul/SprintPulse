/**
 * pulled-after-sprint-end (task 27.3, R31.1, R31.4, R9.4, R9.5, R8.11).
 *
 * The fixture holds two payload sets for one Iteration: `source/` captured after
 * the Iteration closed (it contains Flow_Events later than the completion time)
 * and `source-at-completion/` captured at the completion time. Evaluated at
 * As_Of_Time = completion time, both must produce equal outputs.
 */
import { describe, expect, it } from 'vitest';

import {
  buildEvidenceInput,
  diffFields,
  discoverScenarios,
  formatDiffs,
  runScenario,
  toExpected,
} from '../../fixtures/diagnostics/harness';

const scenario = discoverScenarios().find((s) => s.name === 'pulled-after-sprint-end');
if (!scenario) throw new Error('pulled-after-sprint-end fixture not found');

describe('pulled-after-sprint-end', () => {
  it('has events after the completion time only in the later payload set', () => {
    const later = buildEvidenceInput(scenario);
    const atCompletion = buildEvidenceInput(scenario, 'source-at-completion');
    expect(later.asOf).toBe(atCompletion.asOf);
    expect(later.events.some((e) => e.at.utcMs > later.asOf)).toBe(true);
    expect(atCompletion.events.some((e) => e.at.utcMs > atCompletion.asOf)).toBe(false);
  });

  it('produces equal Measures, Observations, Quality_State and Completeness_Record', () => {
    const later = toExpected(runScenario(scenario));
    const atCompletion = toExpected(runScenario(scenario, 'source-at-completion'));
    const diffs = diffFields(later, atCompletion);
    if (diffs.length > 0) throw new Error(formatDiffs('pulled-after-sprint-end', diffs));
    expect(later).toEqual(atCompletion);
  });

  it('excludes an item added after the As_Of_Time from items_total and every Measure (R8.11)', () => {
    const later = runScenario(scenario);
    expect(later.items.map((i) => i.sourceId)).not.toContain('10003');
    expect(later.completeness.itemsTotal).toBe(4);
  });
});
