/**
 * Task 7.1 / 7.4 — Measure_Set_Version 2 wiring in `evaluateEvidence`.
 *
 * Runs the existing synthetic golden scenarios through the composed pipeline
 * with `measureSetVersion: 2` and checks the honest-unknown gating, the
 * `info` severity of CLONE_DETECTION_NOT_RUN, people stripping and determinism.
 * Version 1 output is pinned by the golden test and is not repeated here.
 */
import { describe, expect, it } from 'vitest';
import { buildEvidenceInput, discoverScenarios } from '../../fixtures/diagnostics/harness';
import { evaluateEvidence } from '@/lib/diagnostics/core/index';
import { detectClones } from '@/lib/diagnostics/core/cloneDetection';
import { computeSnapshotQualityState } from '@/lib/diagnostics/core/qualityState';
import { QUALITY_ISSUE_LABELS, MEASURE_LABELS } from '@/lib/diagnostics/core/templates';
import type { EvidenceInput, EvidenceOutput } from '@/lib/diagnostics/core/types';

function input(name: string, patch: Partial<EvidenceInput> = {}): EvidenceInput {
  const scenario = discoverScenarios().find((s) => s.name === name);
  if (!scenario) throw new Error(`missing fixture ${name}`);
  return { ...buildEvidenceInput(scenario), measureSetVersion: 2, ...patch };
}

function measure(out: EvidenceOutput, id: string) {
  const m = out.measures.find((x) => x.id === id);
  if (!m) throw new Error(`measure ${id} missing`);
  return m;
}

describe('Measure_Set_Version 2 wiring', () => {
  it('returns the Version 2 set, without completion_count, and the new Snapshot fields', () => {
    const out = evaluateEvidence(input('blocked-detour'));
    const ids = out.measures.map((m) => m.id);
    expect(ids).not.toContain('completion_count');
    for (const id of [
      'committed_count',
      'done_count',
      'cancelled_count',
      'commitment_completion_rate',
      'scope_added_count',
      'scope_removed_count',
      'scope_added_share',
      'scope_removed_share',
      'wip_count',
      'wip_series',
      'item_age',
      'cycle_time',
      'lead_time',
    ]) {
      expect(ids).toContain(id);
    }
    expect(out.measureSetVersion).toBe(2);
    expect(out.populationInfo?.size).toBe(out.completeness.itemsTotal);
  });

  it('keeps Version 1 output free of the new fields', () => {
    const out = evaluateEvidence(input('blocked-detour', { measureSetVersion: 1 }));
    expect(out.measures.map((m) => m.id)).toContain('completion_count');
    expect(out.measureSetVersion).toBeUndefined();
    expect(out.blockingSignal).toBeUndefined();
    expect(out.populationInfo).toBeUndefined();
  });

  it('is unknown, not zero, for blocking Measures when no blocking was recorded', () => {
    const base = input('created-in-active');
    const out = evaluateEvidence({ ...base, events: base.events.filter((e) => e.type !== 'blocking_change') });
    // This scenario has no blocked-status entry either, so the signal is absent.
    expect(out.blockingSignal).toBe('absent');
    const blocking = measure(out, 'blocking_incidence_per_10');
    expect(blocking.value).toEqual({ known: false, reason: 'BLOCKING_SIGNAL_ABSENT' });
    expect(blocking.confidence).toBe('unknown');
    expect(out.qualityIssues.map((i) => i.code)).toContain('BLOCKING_SIGNAL_ABSENT');
    expect(out.observations.some((o) => o.rules.some((r) => r.id === 'CURRENTLY_BLOCKED' || r.id === 'REPEATEDLY_BLOCKED'))).toBe(false);
    for (const r of out.ruleResults.filter((x) => x.ruleId === 'CURRENTLY_BLOCKED' || x.ruleId === 'REPEATEDLY_BLOCKED')) {
      expect(r.result).toEqual({ known: false, reason: 'BLOCKING_SIGNAL_ABSENT' });
    }
    for (const item of out.items) {
      expect(item.values.blockingIncidentCount).toEqual({ known: false, reason: 'BLOCKING_SIGNAL_ABSENT' });
    }
  });

  it('shows a real zero once blockingRecordedSince covers the Iteration', () => {
    const base = input('created-in-active');
    const config = { ...base.config, blockingRecordedSince: '2000-01-01' };
    const out = evaluateEvidence({ ...base, config, events: base.events.filter((e) => e.type !== 'blocking_change') });
    expect(out.blockingSignal).toBe('recorded');
    expect(measure(out, 'blocking_incidence_per_10').value.known).toBe(true);
    expect(out.qualityIssues.map((i) => i.code)).not.toContain('BLOCKING_SIGNAL_ABSENT');
  });

  it('only names staged Measures in Quality_Issues, so publication references resolve', () => {
    for (const scenario of discoverScenarios()) {
      const out = evaluateEvidence({ ...buildEvidenceInput(scenario), measureSetVersion: 2 });
      const ids = new Set(out.measures.map((m) => m.id));
      for (const issue of out.qualityIssues) {
        for (const id of issue.affectedMeasures) expect(ids.has(id), `${scenario.name}: ${issue.code} -> ${id}`).toBe(true);
      }
    }
  });

  it('does not summarise whole-Measure unknowns as EXCLUDED_UNKNOWN', () => {
    const base = input('created-in-active');
    const out = evaluateEvidence({ ...base, events: base.events.filter((e) => e.type !== 'blocking_change') });
    const excluded = out.qualityIssues.find((i) => i.code === 'EXCLUDED_UNKNOWN');
    expect(excluded?.affectedMeasures ?? []).not.toContain('blocking_incidence_per_10');
    expect(excluded?.affectedMeasures ?? []).not.toContain('wip_count');
  });

  it('is unknown with BACKLOG_NOT_CONFIGURED for age and cycle time when no backlog is set', () => {
    const out = evaluateEvidence(input('blocked-detour'));
    for (const id of ['item_age', 'cycle_time', 'wip_count', 'wip_series']) {
      expect(measure(out, id).value).toEqual({ known: false, reason: 'BACKLOG_NOT_CONFIGURED' });
    }
  });

  it('is unchanged by assignee or classification inputs, and persists neither in item results', () => {
    const base = input('blocked-detour');
    const withPeople: EvidenceInput = {
      ...base,
      items: base.items.map((i) => ({
        ...i,
        assignee: { ref: 'synthetic-account-1', displayName: 'Person A' },
        classificationInputs: { labels: ['secret-label'], components: ['secret-component'], priority: 'secret-priority' },
      })),
    };
    const a = evaluateEvidence(base);
    const b = evaluateEvidence(withPeople);
    expect(b).toEqual(a);
    const serialised = JSON.stringify(b);
    for (const word of ['Person A', 'synthetic-account-1', 'secret-label', 'secret-component', 'secret-priority']) {
      expect(serialised).not.toContain(word);
    }
  });

  it('is deterministic and unchanged by input order', () => {
    const base = input('blocked-detour');
    const a = evaluateEvidence(base);
    const b = evaluateEvidence({ ...base, items: [...base.items].reverse(), events: [...base.events].reverse() });
    expect(b).toEqual(a);
  });
});

describe('CLONE_DETECTION_NOT_RUN severity', () => {
  it('is informational and never lowers the Snapshot Quality_State', () => {
    const { issues } = detectClones([{}, {}], { cloneWarning: { minItems: 10, minShare: 0.2 } }, { linksRetrieved: false });
    expect(issues).toHaveLength(1);
    expect(issues[0]).toMatchObject({ code: 'CLONE_DETECTION_NOT_RUN', severity: 'info' });
    const state = computeSnapshotQualityState({
      completeness: {
        itemsTotal: 2,
        completenessRatio: 1,
      } as never,
      minCompleteness: 0.9,
      usedCapabilities: { entries: [] },
      usedCapabilityIds: [],
      issues,
      validation: { iterationMetadataOk: true, configValid: true, ledgerIntegrityOk: true },
    });
    expect(state).toBe('complete');
  });
});

describe('closed label maps', () => {
  it('has a label for every Version 2 Quality_Issue code and Measure', () => {
    for (const code of ['BLOCKING_SIGNAL_ABSENT', 'BULK_CLONED_ITEMS', 'CLONE_DETECTION_NOT_RUN', 'ITEM_TYPE_MISSING', 'SERIES_TRUNCATED']) {
      expect(Object.hasOwn(QUALITY_ISSUE_LABELS, code)).toBe(true);
    }
    const out = evaluateEvidence(input('blocked-detour'));
    for (const m of out.measures) expect(Object.hasOwn(MEASURE_LABELS, m.id), m.id).toBe(true);
  });
});
