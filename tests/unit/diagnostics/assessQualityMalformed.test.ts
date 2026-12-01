import { describe, it, expect } from 'vitest';
import { assessQuality } from '@/lib/services/snapshotService';
import type { EvidenceOutput } from '@/lib/diagnostics/core/types';

const boardConfig = {
  columns: [{ name: 'Col', statusIds: ['1'] }],
  statuses: [],
  scopeFilter: { id: '1', query: null },
} as never;

function core(): EvidenceOutput {
  return { qualityState: 'complete', qualityIssues: [] } as unknown as EvidenceOutput;
}

describe('assessQuality — malformed records are never silent', () => {
  it('adds MALFORMED_RECORDS and degrades a complete Snapshot', () => {
    const out = assessQuality({
      core: core(),
      supplementaryCapReached: false,
      boardConfig,
      malformed: [
        { kind: 'item', sourceId: 'X-1', reason: 'UNPARSEABLE_TIMESTAMP' },
        { kind: 'history', sourceId: 'X-2', entryId: 'e1', reason: 'UNPARSEABLE_TIMESTAMP' },
      ],
    });
    const issue = out.qualityIssues.find((i) => i.code === 'MALFORMED_RECORDS');
    expect(issue).toBeDefined();
    expect(issue!.affectedItemCount).toBe(1);
    expect(issue!.remediation).toContain('1 work item(s) and 1 history entry');
    expect(out.qualityState).toBe('degraded');
  });

  it('adds nothing when every record was readable', () => {
    const out = assessQuality({
      core: core(),
      supplementaryCapReached: false,
      boardConfig,
      malformed: [],
    });
    expect(out.qualityIssues).toHaveLength(0);
    expect(out.qualityState).toBe('complete');
  });
});
