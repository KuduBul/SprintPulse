/**
 * Component tests for the backfill progress screen and the rebuild action
 * (flow-experiment-support tasks 15.3, 16.1). Synthetic data only.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';

const api = vi.hoisted(() => ({ get: vi.fn(), post: vi.fn(), push: vi.fn() }));
vi.mock('@/lib/hooks/useApi', () => ({ useApi: () => ({ get: api.get, post: api.post }) }));
vi.mock('next/navigation', () => ({ useRouter: () => ({ push: api.push }) }));

import { BackfillProgress } from '@/components/diagnostics/experiments/BackfillProgress';
import { RebuildAction } from '@/components/diagnostics/experiments/RebuildAction';
import { PHRASES } from '@/components/diagnostics/experiments/phrases';

const counts = { total: 4, byEndpoint: { search_jql: 4 } };
const entry = (n: number, extra: Record<string, unknown> = {}) => ({
  iterationId: `900${n}`,
  state: 'pending',
  ...extra,
});
const run = (status: string, entries: unknown[], current: unknown = null, currentIndex = 0) => ({
  id: 'run-1',
  connectionScopeId: 'scope-1',
  status,
  total: entries.length,
  currentIndex,
  entries,
  createdAt: '2030-01-01T00:00:00.000Z',
  finishedAt: status === 'running' ? null : '2030-01-01T00:05:00.000Z',
  current,
});
const job = (extra: Record<string, unknown> = {}) => ({
  iterationId: '9001',
  jobId: 'job-1',
  state: 'running',
  phase: 'SEARCH',
  pagesCompleted: 2,
  itemsRetrieved: 40,
  resumeAt: null,
  waitReason: null,
  requestCounts: counts,
  ...extra,
});

beforeEach(() => {
  api.get.mockReset().mockImplementation(async (url: string) => {
    if (url.endsWith('/iterations')) {
      return {
        status: 200,
        data: [
          { id: '9001', name: 'Iteration 1' },
          { id: '9002', name: 'Iteration 2' },
        ],
      };
    }
    return { status: 200, data: run('running', [entry(1), entry(2)]) };
  });
  api.post.mockReset();
  api.push.mockReset();
});

describe('BackfillProgress', () => {
  it('steps until the run finishes, announces each outcome, then stops stepping', async () => {
    api.post
      .mockResolvedValueOnce({
        status: 200,
        data: run('running', [entry(1, { state: 'running', jobId: 'job-1' }), entry(2)], job()),
      })
      .mockResolvedValueOnce({
        status: 200,
        data: run(
          'running',
          [entry(1, { state: 'completed', jobId: 'job-1', snapshotId: 'snap-1', requests: 4 }), entry(2)],
          null,
          1,
        ),
      })
      .mockResolvedValueOnce({
        status: 200,
        data: run(
          'completed',
          [
            entry(1, { state: 'completed', jobId: 'job-1', snapshotId: 'snap-1', requests: 4 }),
            entry(2, { state: 'failed', reasonCode: 'JOB_FAILED', requests: 1 }),
          ],
          null,
          2,
        ),
      });

    render(<BackfillProgress backfillId="run-1" />);
    expect(await screen.findByText('Iteration 1', { exact: false })).toBeInTheDocument();

    await waitFor(
      () => expect(screen.queryByRole('button', { name: 'Cancel backfill' })).not.toBeInTheDocument(),
      { timeout: 4000 },
    );
    expect(api.post).toHaveBeenCalledTimes(3);
    expect(api.post).toHaveBeenCalledWith('/api/diagnostics/backfills/run-1/step');
    // A failed Iteration is text, with its reason, and did not stop the run.
    const table = screen.getByRole('table');
    expect(within(table).getByText('Failed')).toBeInTheDocument();
    expect(within(table).getByText('JOB_FAILED')).toBeInTheDocument();
    expect(within(table).getByRole('link', { name: 'View snapshot' })).toHaveAttribute(
      'href',
      '/admin/diagnostics/snapshots/snap-1',
    );
    expect(screen.getAllByRole('status').map((n) => n.textContent).join(' ')).toContain(
      'The backfill finished: 1 of 2 Iterations completed.',
    );
    // Terminal: no further step is scheduled.
    await new Promise((resolve) => setTimeout(resolve, 600));
    expect(api.post).toHaveBeenCalledTimes(3);
    // No cancel control once finished.
    expect(screen.queryByRole('button', { name: 'Cancel backfill' })).not.toBeInTheDocument();
  });

  it('shows the rate-limit wait as text with a countdown and does not step before resumeAt', async () => {
    const resumeAt = new Date(Date.now() + 30_000).toISOString();
    api.post.mockResolvedValue({
      status: 200,
      data: run(
        'running',
        [entry(1, { state: 'running', jobId: 'job-1' }), entry(2)],
        job({ state: 'waiting_rate_limit', resumeAt, waitReason: 'RATE' }),
      ),
    });
    render(<BackfillProgress backfillId="run-1" />);
    expect(await screen.findByText(/Retrying in 30 seconds|Retrying in 29 seconds/)).toBeInTheDocument();
    expect(screen.getByText(/reason: RATE/)).toBeInTheDocument();
    await new Promise((resolve) => setTimeout(resolve, 700));
    expect(api.post).toHaveBeenCalledTimes(1);
  });

  it('cancels from a keyboard-operable button', async () => {
    api.post.mockImplementation(async (url: string) =>
      url.endsWith('/cancel')
        ? {
            status: 200,
            data: run('cancelled', [entry(1, { state: 'cancelled', reasonCode: 'RUN_CANCELLED' }), entry(2, { state: 'cancelled' })], null, 2),
          }
        : {
            status: 200,
            data: run('running', [entry(1, { state: 'running', jobId: 'job-1' }), entry(2)], job({ state: 'waiting_rate_limit', resumeAt: new Date(Date.now() + 60_000).toISOString() })),
          },
    );
    render(<BackfillProgress backfillId="run-1" />);
    const cancel = await screen.findByRole('button', { name: 'Cancel backfill' });
    expect(cancel.tagName).toBe('BUTTON');
    fireEvent.click(cancel);
    await waitFor(() => expect(screen.getAllByText('Cancelled').length).toBeGreaterThan(0));
    expect(api.post).toHaveBeenCalledWith('/api/diagnostics/backfills/run-1/cancel');
    expect(screen.getAllByRole('status').map((n) => n.textContent).join(' ')).toContain(
      'The backfill was cancelled.',
    );
  });

  it('shows a missing run as the same plain error', async () => {
    api.get.mockResolvedValue({ status: 404, error: { code: 'NOT_FOUND', message: 'Resource not found' } });
    render(<BackfillProgress backfillId="run-1" />);
    expect(await screen.findByRole('alert')).toHaveTextContent('Resource not found');
    expect(api.post).not.toHaveBeenCalled();
  });
});

describe('RebuildAction', () => {
  const props = { snapshotId: 'snap-1', connectionScopeId: 'scope-1', iterationId: '9001' };

  it('restages and opens the job progress page', async () => {
    api.post.mockResolvedValue({ status: 202, data: { jobId: 'job-7' } });
    render(<RebuildAction {...props} />);
    fireEvent.click(screen.getByRole('button', { name: PHRASES.rebuildWithCurrentDefinitions }));
    await waitFor(() => expect(api.push).toHaveBeenCalledWith('/admin/diagnostics/jobs/job-7'));
    expect(api.post).toHaveBeenCalledWith('/api/diagnostics/snapshots/snap-1/restage');
  });

  it('says a re-pull is required, with the reason, and offers it', async () => {
    api.post.mockResolvedValueOnce({
      status: 409,
      error: {
        code: 'RESTAGE_UNAVAILABLE',
        message: 'A re-pull is required: the stored source data has been removed.',
        details: { reason: 'PAYLOADS_PURGED' },
      },
    });
    render(<RebuildAction {...props} />);
    fireEvent.click(screen.getByRole('button', { name: PHRASES.rebuildWithCurrentDefinitions }));
    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent('The stored source data for this snapshot has been removed.');
    expect(alert).toHaveTextContent('A re-pull from the source is required.');

    api.post.mockResolvedValueOnce({ status: 202, data: { jobId: 'job-8' } });
    fireEvent.click(screen.getByRole('button', { name: 'Re-pull from the source' }));
    await waitFor(() => expect(api.push).toHaveBeenCalledWith('/admin/diagnostics/jobs/job-8'));
    expect(api.post).toHaveBeenLastCalledWith('/api/diagnostics/connection-scopes/scope-1/refresh', {
      iterationId: '9001',
      repull: true,
    });
  });
});
