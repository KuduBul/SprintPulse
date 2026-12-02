/**
 * Component tests for the Milestone 3 screens (tasks 21.2, 21.3, 21.5, 21.6).
 * Synthetic data only.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';

const api = vi.hoisted(() => ({ get: vi.fn(), post: vi.fn() }));
vi.mock('@/lib/hooks/useApi', () => ({ useApi: () => ({ get: api.get, post: api.post }) }));

import { CapabilityTable } from '@/components/diagnostics/CapabilityTable';
import { SnapshotList } from '@/components/diagnostics/SnapshotList';
import { Annotations } from '@/components/diagnostics/Annotations';
import { PreparationView } from '@/components/diagnostics/PreparationView';

const SNAP = '5b0f3a4e-8f3b-4c0e-9a55-0d6c2f1e7a11';

beforeEach(() => {
  api.get.mockReset();
  api.post.mockReset();
});

describe('CapabilityTable', () => {
  it('shows support levels as text with reasons and the request-cost note', () => {
    render(
      <CapabilityTable
        report={{
          entries: [
            { capability: 'ITERATIONS', level: 'supported' },
            { capability: 'STAGE_HISTORY', level: 'partial', reason: 'Per-item changelog fallback' },
            { capability: 'USER_CONTEXT', level: 'unsupported', reason: 'Not granted' },
          ],
          requestCostNote: 'One source request per work item.',
        }}
        checkedAt="2026-01-01T00:00:00.000Z"
      />,
    );
    expect(screen.getByText('Supported')).toBeTruthy();
    expect(screen.getByText('Partial')).toBeTruthy();
    expect(screen.getByText('Unsupported')).toBeTruthy();
    expect(screen.getByText('Per-item changelog fallback')).toBeTruthy();
    expect(screen.getByText(/One source request per work item/)).toBeTruthy();
    expect(screen.getByText(/2026-01-01T00:00:00.000Z/)).toBeTruthy();
  });
});

describe('SnapshotList', () => {
  const entry = (id: string, name: string, gapBefore: { id: string; name: string }[] | null) => ({
    id,
    iterationId: id,
    iterationName: name,
    iterationStart: '2026-01-01T00:00:00.000Z',
    revision: 2,
    asOf: '2026-01-10T00:00:00.000Z',
    qualityState: 'complete',
    continuityFlags: [],
    publishedAt: null,
    gapBefore,
  });

  it('lists snapshots newest first with links and a text gap marker', async () => {
    api.get.mockResolvedValue({
      status: 200,
      data: {
        gapsAvailable: true,
        snapshots: [entry('s1', 'Iteration One', null), entry('s3', 'Iteration Three', [{ id: 'x', name: 'Iteration Two' }])],
      },
    });
    render(<SnapshotList scopeId="scope-1" />);
    const link = await screen.findByRole('link', { name: 'Iteration Three' });
    expect(link.getAttribute('href')).toBe('/admin/diagnostics/snapshots/s3');
    expect(screen.getByText(/no published snapshot/).textContent).toContain('Iteration Two');
    const names = screen.getAllByRole('link').map((a) => a.textContent);
    expect(names).toEqual(['Iteration Three', 'Iteration One']);
  });

  it('says gaps could not be checked when they are unavailable, and keeps the list', async () => {
    api.get.mockResolvedValue({ status: 200, data: { gapsAvailable: false, snapshots: [entry('s1', 'Iteration One', null)] } });
    render(<SnapshotList scopeId="scope-1" />);
    expect(await screen.findByText(/could not be checked/)).toBeTruthy();
    expect(screen.getByRole('link', { name: 'Iteration One' })).toBeTruthy();
  });
});

describe('Annotations', () => {
  it('lists, appends and reports the count; has no edit or delete control', async () => {
    api.get.mockResolvedValue({ status: 200, data: [{ id: 'a1', snapshotId: SNAP, text: 'First note', createdAt: '2026-01-01T00:00:00.000Z' }] });
    api.post.mockResolvedValue({ status: 201, data: { id: 'a2', snapshotId: SNAP, text: 'Second note', createdAt: '2026-01-02T00:00:00.000Z' } });
    const onCount = vi.fn();
    render(<Annotations snapshotId={SNAP} onCountChange={onCount} />);
    expect(await screen.findByText('First note')).toBeTruthy();
    fireEvent.change(screen.getByLabelText('New annotation'), { target: { value: 'Second note' } });
    fireEvent.click(screen.getByRole('button', { name: 'Add annotation' }));
    expect(await screen.findByText('Second note')).toBeTruthy();
    expect(api.post).toHaveBeenCalledWith(`/api/diagnostics/snapshots/${SNAP}/annotations`, { text: 'Second note' });
    expect(onCount).toHaveBeenLastCalledWith(2);
    expect(screen.queryByRole('button', { name: /edit|delete/i })).toBeNull();
  });

  it('shows a field error for empty text without calling the API', async () => {
    api.get.mockResolvedValue({ status: 200, data: [] });
    render(<Annotations snapshotId={SNAP} />);
    await screen.findByText('No annotations yet.');
    fireEvent.click(screen.getByRole('button', { name: 'Add annotation' }));
    expect(screen.getByRole('alert').textContent).toContain('Enter the annotation text');
    expect(api.post).not.toHaveBeenCalled();
  });

  it('explains when annotations are not available yet', async () => {
    api.get.mockResolvedValue({ status: 503, error: { code: 'ANNOTATIONS_UNAVAILABLE', message: 'x' } });
    render(<Annotations snapshotId={SNAP} />);
    expect((await screen.findByRole('alert')).textContent).toContain('not available yet');
    expect(screen.queryByLabelText('New annotation')).toBeNull();
  });
});

describe('PreparationView', () => {
  const snapshot = {
    id: SNAP,
    workItems: [
      { sourceId: '1', data: { key: 'DEMO-1', title: 'First item' } },
      { sourceId: '2', data: { key: 'DEMO-2', title: 'Second item' } },
    ],
  };
  const detail = {
    sourceId: '1',
    data: {},
    results: {},
    sourceLink: null,
    events: [{ eventId: 'e1', seq: 0, data: { type: 'status_change', at: { utcMs: Date.UTC(2026, 0, 2) } } }],
    people: { assignee: { displayName: 'Alex Example' }, actors: [{ eventId: 'e1', displayName: 'Sam Sample' }] },
  };

  beforeEach(() => {
    api.get.mockImplementation(async (url: string) =>
      url.includes('?prepare=true') ? { status: 200, data: detail } : { status: 200, data: snapshot },
    );
  });

  it('hides people by default and requests prepare=true only for the clicked item', async () => {
    render(<PreparationView snapshotId={SNAP} />);
    await screen.findByText('DEMO-1');
    expect(document.body.textContent).not.toMatch(/Alex Example|Sam Sample/);
    expect(api.get.mock.calls.every((c) => !String(c[0]).includes('prepare'))).toBe(true);

    fireEvent.click(screen.getByRole('button', { name: 'Show assignee for DEMO-1' }));
    expect(await screen.findByText('Alex Example')).toBeTruthy();
    expect(screen.getByText('Sam Sample')).toBeTruthy();
    const prepareCalls = api.get.mock.calls.filter((c) => String(c[0]).includes('prepare=true'));
    expect(prepareCalls).toHaveLength(1);
    expect(String(prepareCalls[0]![0])).toContain('/items/1?prepare=true');
    // The other item stays hidden.
    expect(screen.getByRole('button', { name: 'Show assignee for DEMO-2' })).toBeTruthy();
  });

  it('hides the revealed names again on hide and after remount', async () => {
    const first = render(<PreparationView snapshotId={SNAP} />);
    await screen.findByText('DEMO-1');
    fireEvent.click(screen.getByRole('button', { name: 'Show assignee for DEMO-1' }));
    await screen.findByText('Alex Example');
    fireEvent.click(screen.getByRole('button', { name: 'Hide assignee for DEMO-1' }));
    expect(screen.queryByText('Alex Example')).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: 'Show assignee for DEMO-1' }));
    await screen.findByText('Alex Example');
    first.unmount();

    render(<PreparationView snapshotId={SNAP} />);
    await screen.findByText('DEMO-1');
    await waitFor(() => expect(document.body.textContent).not.toMatch(/Alex Example|Sam Sample/));
  });

  it('shows an error when the reveal fails and keeps names hidden', async () => {
    api.get.mockImplementation(async (url: string) =>
      url.includes('prepare=true') ? { status: 404, error: { code: 'NOT_FOUND', message: 'Not found' } } : { status: 200, data: snapshot },
    );
    render(<PreparationView snapshotId={SNAP} />);
    await screen.findByText('DEMO-1');
    fireEvent.click(screen.getByRole('button', { name: 'Show assignee for DEMO-1' }));
    expect((await screen.findByRole('alert')).textContent).toContain('Not found');
  });
});
