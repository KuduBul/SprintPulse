// Feature: jira-evidence-engine, Property 3: Capability report from granted scopes
// Validates: Requirements 2.6, 5.3
import { describe, it, expect } from 'vitest';
import fc from 'fast-check';
import {
  CAPABILITY_REQUIRED_SCOPES,
  CONNECT_APP_REQUEST_COST_NOTE,
  deriveCapabilitiesFromScopes,
  deriveConnectAppCapabilityReport,
} from '@/lib/diagnostics/connectors/capabilities';
import { JIRA_OAUTH_SCOPES } from '@/lib/diagnostics/connectors/jira/scopes';
import { ALL_CAPABILITIES } from '@/lib/diagnostics/core/types';

const COST_NOTE = '1 request per work item for history';
const grantedArb = fc.subarray<string>([...JIRA_OAUTH_SCOPES]);

describe('Property 3: Capability report from granted scopes', () => {
  it('derives one ordered entry per capability with scope-named unsupported reasons', () => {
    fc.assert(
      fc.property(grantedArb, (granted) => {
        const report = deriveCapabilitiesFromScopes(granted, COST_NOTE);
        expect(report.entries.map((e) => e.capability)).toEqual([...ALL_CAPABILITIES]);
        expect(report.requestCostNote).toBe(COST_NOTE);

        for (const entry of report.entries) {
          const missing = CAPABILITY_REQUIRED_SCOPES[entry.capability].filter(
            (s) => !granted.includes(s),
          );
          if (missing.length > 0) {
            expect(entry.level).toBe('unsupported');
            for (const scope of missing) expect(entry.reason ?? '').toContain(scope);
          } else {
            expect(entry.level).not.toBe('unsupported');
          }
          if (entry.level !== 'supported') expect((entry.reason ?? '').length).toBeGreaterThan(0);
        }
      }),
      { numRuns: 100 },
    );
  });

  it('is unsupported only for capabilities that need a scope when nothing is granted', () => {
    const report = deriveCapabilitiesFromScopes([], COST_NOTE);
    for (const e of report.entries) {
      const needs = CAPABILITY_REQUIRED_SCOPES[e.capability].length > 0;
      expect(e.level).toBe(needs ? 'unsupported' : 'supported');
    }
  });

  it('Connect-app report marks history capabilities partial with the request-cost note', () => {
    const report = deriveConnectAppCapabilityReport();
    expect(report.entries.map((e) => e.capability)).toEqual([...ALL_CAPABILITIES]);
    expect(report.requestCostNote).toBe(CONNECT_APP_REQUEST_COST_NOTE);
    for (const e of report.entries) {
      const isHistory = ['STAGE_HISTORY', 'ITERATION_HISTORY', 'BLOCKING_HISTORY'].includes(
        e.capability,
      );
      expect(e.level).toBe(isHistory ? 'partial' : 'supported');
      if (isHistory) expect(e.reason).toMatch(/per-issue changelog/);
    }
  });
});
