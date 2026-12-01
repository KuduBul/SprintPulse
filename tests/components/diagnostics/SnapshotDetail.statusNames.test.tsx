import { describe, it, expect, vi } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import type { FlowEvent } from '@/lib/diagnostics/core/types';

const snapshot = {
  id: 'snap-1',
  iterationId: 'it-1',
  iteration: { id: 'it-1', name: 'Sprint 1', state: 'active' },
  revision: 1,
  asOf: '2026-01-10T10:00:00.000Z',
  asOfMode: 'active',
  qualityState: 'complete',
  completeness: {
    itemsTotal: 1,
    itemsWithFullHistory: 1,
    itemsWithPartialHistory: 0,
    itemsExcludedPermission: 0,
    itemsExcludedError: 0,
    itemsDeletedOrMoved: 0,
    completenessRatio: 1,
    asOf: Date.UTC(2026, 0, 10),
    frozen: true,
  },
  continuityFlags: [],
  continuityDetail: null,
  config: { timezone: 'UTC', statuses: { '20001': { name: 'In Progress' } } },
  thresholds: [],
  measures: null,
  measureRows: [],
  qualityIssues: [],
  workItems: [{ sourceId: 'w1', data: { key: 'DEMO-1', sourceLink: null } }],
  flowEvents: [
    {
      eventId: 'e1',
      workItemSourceId: 'w1',
      seq: 0,
      data: {
        id: 'e1',
        workItemId: 'w1',
        type: 'status_change',
        at: { utcMs: Date.UTC(2026, 0, 5), sourceOffset: '+00:00' },
        entryId: 'h1',
        position: 0,
        from: '20001',
        to: '20002',
        actor: null,
      },
    },
  ],
  configurationSnapshot: {
    statuses: [
      { id: '20001', name: 'Ignored Duplicate', category: 'indeterminate' },
      { id: '20002', name: 'Done', category: 'done' },
    ],
  },
  observations: [
    {
      ordinal: 0,
      data: {
        rules: [{ id: 'STALE_FLOW', version: '1' }],
        workItemSourceId: 'w1',
        flowEventIds: ['e1'],
        interval: null,
        measureValue: null,
        threshold: 'not_applicable',
        asOf: Date.UTC(2026, 0, 10),
        sourceLinks: [],
        qualityState: 'complete',
        confidence: 'normal',
        qualityIssueCodes: [],
        text: 'Demo observation',
        ranking: { primaryCategory: 'STALE_FLOW', normalizedExcess: 0, confidence: 'normal', tieBreak: 'x' },
      },
    },
  ],
};

vi.mock('@/lib/hooks/useApi', () => ({
  useApi: () => ({ get: async () => ({ data: snapshot, error: null }) }),
}));

import {
  SnapshotDetail,
  buildStatusNameLookup,
  flowEventChange,
} from '@/components/diagnostics/SnapshotDetail';

function statusEvent(from: string | null, to: string | null): FlowEvent {
  return {
    id: 'x',
    workItemId: 'w',
    type: 'status_change',
    at: { utcMs: 1, sourceOffset: '+00:00' },
    entryId: 'h',
    position: 0,
    from,
    to,
    actor: null,
  };
}

describe('status names in the snapshot timeline', () => {
  it('prefers frozen config names, then configurationSnapshot, and ignores blanks', () => {
    const lookup = buildStatusNameLookup({
      config: { statuses: { '1': { name: 'Open' }, '3': { name: '  ' } } },
      configurationSnapshot: { statuses: [{ id: '2', name: 'Done' }, { id: '1', name: 'Other' }, null] },
    });
    expect(lookup('1')).toBe('Open');
    expect(lookup('2')).toBe('Done');
    expect(lookup('3')).toBeUndefined();
    expect(lookup('9')).toBeUndefined();
  });

  it('formats names and falls back to the raw ID', () => {
    const lookup = buildStatusNameLookup({
      config: { statuses: { '1': { name: 'Open' } } },
      configurationSnapshot: null,
    });
    expect(flowEventChange(statusEvent('1', '7'), lookup)).toBe('Open → 7');
    expect(flowEventChange(statusEvent(null, '1'), lookup)).toBe('— → Open');
    expect(flowEventChange(statusEvent('1', '7'))).toBe('1 → 7');
  });

  it('renders names as text in the expanded timeline', async () => {
    render(<SnapshotDetail snapshotId="snap-1" />);
    await waitFor(() => expect(screen.getByText('In Progress → Done')).toBeInTheDocument());
    expect(screen.queryByText('20001 → 20002')).toBeNull();
  });
});
