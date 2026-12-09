/**
 * Snapshot detail anchors used by the Discussion signals drill-down links
 * (flow-experiment-support R22.21): `measure-<measureId>` on each Measure row
 * and `item-<sourceId>` on each Work_Item timeline. Synthetic data only.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';

const snapshot = {
  id: 'snap-1',
  iterationId: 'it-1',
  iteration: { id: 'it-1', name: 'Sprint 1', state: 'active' },
  revision: 1,
  asOf: '2026-01-10T10:00:00.000Z',
  asOfMode: 'active',
  qualityState: 'complete',
  completeness: {
    itemsTotal: 2,
    itemsWithFullHistory: 2,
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
  config: { timezone: 'UTC', statuses: { '20001': { name: 'To Do' }, '20002': { name: 'Doing' } } },
  thresholds: [],
  measures: null,
  measureRows: [
    {
      measureKey: 'carry_over_rate',
      data: {
        id: 'carry_over_rate',
        kind: 'proportion',
        value: { known: true, value: 0.5 },
        numerator: { known: true, value: 1 },
        denominator: { known: true, value: 2 },
        samplePopulationSize: 2,
        sampleSize: 2,
        excludedUnknown: 0,
        unit: 'ratio (0 to 1)',
        qualityState: 'complete',
        confidence: 'normal',
      },
    },
  ],
  qualityIssues: [],
  workItems: [
    { sourceId: 'w1', data: { key: 'TST-1', sourceLink: 'https://example.atlassian.net/browse/TST-1' } },
    { sourceId: 'w2', data: { key: 'TST-2', sourceLink: null } },
  ],
  flowEvents: [
    {
      eventId: 'e2',
      workItemSourceId: 'w1',
      seq: 1,
      data: {
        id: 'e2',
        workItemId: 'w1',
        type: 'status_change',
        at: { utcMs: Date.UTC(2026, 0, 6), sourceOffset: '+00:00' },
        entryId: 'h2',
        position: 1,
        from: '20001',
        to: '20002',
        actor: null,
      },
    },
  ],
  configurationSnapshot: null,
  observations: [],
};

// A stable `get`: a new function per render would reload the page in a loop.
const getSnapshot = vi.hoisted(() => vi.fn());
vi.mock('@/lib/hooks/useApi', () => ({ useApi: () => ({ get: getSnapshot }) }));

import { SnapshotDetail } from '@/components/diagnostics/SnapshotDetail';

const scrollIntoView = vi.fn();

beforeEach(() => {
  getSnapshot.mockImplementation(async (url: string) => {
    if (url === '/api/diagnostics/snapshots/snap-1') return { status: 200, data: snapshot };
    if (url.endsWith('/annotations')) return { status: 200, data: [] };
    return { status: 404, error: { code: 'NOT_FOUND', message: 'Not found' } };
  });
  scrollIntoView.mockReset();
  Element.prototype.scrollIntoView = scrollIntoView;
});
afterEach(() => {
  window.location.hash = '';
});

describe('Snapshot detail anchors', () => {
  it('puts a stable measure anchor on each Measure row', async () => {
    render(<SnapshotDetail snapshotId="snap-1" />);
    await waitFor(() => expect(document.getElementById('measure-carry_over_rate')).not.toBeNull());
    expect(document.getElementById('measure-carry_over_rate')?.tagName).toBe('LI');
  });

  it('puts a stable item anchor on each Work_Item timeline, closed by default', async () => {
    render(<SnapshotDetail snapshotId="snap-1" />);
    const first = await waitFor(() => {
      const el = document.getElementById('item-w1');
      expect(el).not.toBeNull();
      return el as HTMLDetailsElement;
    });
    expect(first.tagName).toBe('DETAILS');
    expect(first.open).toBe(false);
    expect(first).toHaveTextContent('TST-1 (1 event)');
    expect(document.getElementById('item-w2')).toHaveTextContent('TST-2 (0 events)');
    expect(screen.queryByText('To Do → Doing')).toBeNull();
    expect(scrollIntoView).not.toHaveBeenCalled();
  });

  it('opens and scrolls to the timeline named in the URL fragment', async () => {
    window.location.hash = '#item-w1';
    render(<SnapshotDetail snapshotId="snap-1" />);
    await waitFor(() => expect(screen.getByText('To Do → Doing')).toBeInTheDocument());
    expect((document.getElementById('item-w1') as HTMLDetailsElement).open).toBe(true);
    await waitFor(() => expect(scrollIntoView.mock.contexts).toContain(document.getElementById('item-w1')));
  });

  it('scrolls to a measure anchor in the URL fragment', async () => {
    window.location.hash = '#measure-carry_over_rate';
    render(<SnapshotDetail snapshotId="snap-1" />);
    await waitFor(() =>
      expect(scrollIntoView.mock.contexts).toContain(document.getElementById('measure-carry_over_rate')),
    );
  });

  it('gives the Jira link of a timeline a new-tab hint, and none when there is no link', async () => {
    render(<SnapshotDetail snapshotId="snap-1" />);
    await waitFor(() => expect(document.getElementById('item-w1')).not.toBeNull());
    const link = document.querySelector('#item-w1 a') as HTMLAnchorElement;
    expect(link).toHaveAttribute('href', 'https://example.atlassian.net/browse/TST-1');
    expect(link).toHaveAttribute('rel', 'noopener noreferrer');
    expect(link).toHaveTextContent('(opens Jira in a new tab)');
    expect(document.querySelector('#item-w2 a')).toBeNull();
  });
});
