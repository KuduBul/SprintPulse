/**
 * Hardening tests for the experiment screens (flow-experiment-support tasks
 * 24.1, 24.2): focus management, live-region behaviour, and the complete set
 * of error and empty states. Synthetic data only.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';

const api = vi.hoisted(() => ({
  get: vi.fn(),
  post: vi.fn(),
  patch: vi.fn(),
  request: vi.fn(),
  push: vi.fn(),
  notFound: vi.fn(() => {
    throw new Error('NEXT_NOT_FOUND');
  }),
  experimentsEnabled: vi.fn(() => false),
}));
vi.mock('@/lib/hooks/useApi', () => ({
  useApi: () => ({ get: api.get, post: api.post, patch: api.patch, request: api.request }),
}));
vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: api.push }),
  notFound: api.notFound,
}));
vi.mock('@/lib/diagnostics/flag', () => ({
  isExperimentsEnabled: api.experimentsEnabled,
  isDiagnosticsEnabled: () => true,
}));

import { BackfillProgress } from '@/components/diagnostics/experiments/BackfillProgress';
import { RebuildAction } from '@/components/diagnostics/experiments/RebuildAction';
import { ExperimentSetup } from '@/components/diagnostics/experiments/ExperimentSetup';
import { ExperimentList } from '@/components/diagnostics/experiments/ExperimentList';

const EXPERIMENT = {
  id: 'exp-1',
  connectionScopeId: 'scope-1',
  name: 'Synthetic trial',
  description: null,
  status: 'draft',
  plannedIterationCount: 3,
  startedAt: null,
  createdAt: '2030-01-01T00:00:00.000Z',
  updatedAt: '2030-01-01T00:00:00.000Z',
  iterations: [],
};
const ITERATIONS = [
  { id: '9001', name: 'Iteration 1', state: 'closed', startTime: '2030-01-01T08:00:00.000Z', scopeId: 'S' },
];

const entry = (n: number, extra: Record<string, unknown> = {}) => ({
  iterationId: `900${n}`,
  state: 'pending',
  ...extra,
});
const run = (status: string, entries: unknown[], current: unknown = null) => ({
  id: 'run-1',
  connectionScopeId: 'scope-1',
  status,
  total: entries.length,
  currentIndex: 0,
  entries,
  createdAt: '2030-01-01T00:00:00.000Z',
  finishedAt: status === 'running' ? null : '2030-01-01T00:05:00.000Z',
  current,
});
const waitingJob = (resumeAt: string) => ({
  iterationId: '9001',
  jobId: 'job-1',
  state: 'waiting_rate_limit',
  phase: 'SEARCH',
  pagesCompleted: 1,
  itemsRetrieved: 10,
  resumeAt,
  waitReason: 'RATE',
  requestCounts: { total: 2, byEndpoint: {} },
});

beforeEach(() => {
  api.get.mockReset();
  api.post.mockReset();
  api.patch.mockReset();
  api.request.mockReset();
  api.push.mockReset();
  api.notFound.mockClear();
  api.experimentsEnabled.mockReset().mockReturnValue(false);
});
afterEach(() => vi.useRealTimers());

function mockSetupApi() {
  api.get.mockImplementation(async (url: string) => {
    if (url === '/api/diagnostics/experiments/exp-1') return { status: 200, data: EXPERIMENT };
    if (url.endsWith('/iterations')) return { status: 200, data: ITERATIONS };
    return { status: 200, data: {} };
  });
}

describe('24.1 focus management', () => {
  it('RebuildAction returns focus to the re-pull button when a restage is unavailable', async () => {
    api.post.mockResolvedValue({
      status: 409,
      error: { code: 'RESTAGE_UNAVAILABLE', message: 'Unavailable', details: { reason: 'PAYLOADS_PURGED' } },
    });
    render(<RebuildAction snapshotId="snap-1" connectionScopeId="scope-1" iterationId="9001" />);
    fireEvent.click(screen.getByRole('button', { name: /rebuild/i }));
    const repull = await screen.findByRole('button', { name: 'Re-pull from the source' });
    await waitFor(() => expect(repull).toHaveFocus());
  });

  it('RebuildAction returns focus to the rebuild button after a plain failure', async () => {
    api.post.mockResolvedValue({ status: 500, error: { code: 'INTERNAL', message: 'Server error' } });
    render(<RebuildAction snapshotId="snap-1" connectionScopeId="scope-1" iterationId="9001" />);
    const rebuild = screen.getByRole('button', { name: /rebuild/i });
    fireEvent.click(rebuild);
    await screen.findByRole('alert');
    await waitFor(() => expect(rebuild).toHaveFocus());
  });

  it('BackfillProgress moves focus to the heading when cancel removes the button', async () => {
    const resumeAt = new Date(Date.now() + 60_000).toISOString();
    api.get.mockImplementation(async (url: string) =>
      url.endsWith('/iterations')
        ? { status: 200, data: [{ id: '9001', name: 'Iteration 1' }] }
        : { status: 200, data: run('running', [entry(1, { state: 'running', jobId: 'job-1' })], waitingJob(resumeAt)) },
    );
    api.post.mockImplementation(async (url: string) =>
      url.endsWith('/cancel')
        ? { status: 200, data: run('cancelled', [entry(1, { state: 'cancelled', reasonCode: 'RUN_CANCELLED' })]) }
        : { status: 200, data: run('running', [entry(1, { state: 'running', jobId: 'job-1' })], waitingJob(resumeAt)) },
    );
    render(<BackfillProgress backfillId="run-1" />);
    fireEvent.click(await screen.findByRole('button', { name: 'Cancel backfill' }));
    await waitFor(() =>
      expect(screen.queryByRole('button', { name: 'Cancel backfill' })).not.toBeInTheDocument(),
    );
    expect(screen.getByRole('heading', { name: 'Backfill' })).toHaveFocus();
  });

  it('ExperimentSetup moves focus into the delete confirmation and back on keep', async () => {
    mockSetupApi();
    render(<ExperimentSetup experimentId="exp-1" />);
    fireEvent.click(await screen.findByRole('button', { name: 'Delete experiment' }));
    const keep = await screen.findByRole('button', { name: 'Keep experiment' });
    await waitFor(() => expect(keep).toHaveFocus());
    fireEvent.click(keep);
    const del = await screen.findByRole('button', { name: 'Delete experiment' });
    await waitFor(() => expect(del).toHaveFocus());
  });
});

describe('24.1 live regions', () => {
  it('does not put the per-second rate-wait countdown in a live region', async () => {
    const resumeAt = new Date(Date.now() + 30_000).toISOString();
    api.get.mockImplementation(async (url: string) =>
      url.endsWith('/iterations')
        ? { status: 200, data: [{ id: '9001', name: 'Iteration 1' }] }
        : { status: 200, data: run('running', [entry(1, { state: 'running', jobId: 'job-1' })], waitingJob(resumeAt)) },
    );
    api.post.mockResolvedValue({
      status: 200,
      data: run('running', [entry(1, { state: 'running', jobId: 'job-1' })], waitingJob(resumeAt)),
    });
    render(<BackfillProgress backfillId="run-1" />);
    const countdown = await screen.findByText(/Retrying in (30|29) seconds/);
    expect(countdown.closest('[role="status"]')).toBeNull();
    expect(countdown).toHaveAttribute('aria-hidden', 'true');
    // The calm announcement is text for assistive technology and does not tick.
    expect(screen.getByText(/Jira asked us to wait before the next request/)).toHaveAttribute('role', 'status');
  });
});

describe('24.2 error and empty states', () => {
  it('shows an unhealthy connection refusal on backfill start as text, without leaving the page', async () => {
    mockSetupApi();
    api.post.mockResolvedValue({
      status: 409,
      error: {
        code: 'CONNECTION_NOT_READY',
        message: 'The connection is not healthy. Run the health check again.',
      },
    });
    render(<ExperimentSetup experimentId="exp-1" />);
    fireEvent.click(await screen.findByLabelText(/Iteration 1 \(starts/));
    fireEvent.click(screen.getByRole('button', { name: 'Start backfill' }));
    const alert = await screen.findByText(/connection is not healthy/i);
    expect(alert.closest('[role="alert"]')).not.toBeNull();
    expect(api.push).not.toHaveBeenCalled();
  });

  it('shows a setup load error with a retry and a way back', async () => {
    api.get.mockResolvedValue({ status: 500, error: { code: 'INTERNAL', message: 'Could not load.' } });
    render(<ExperimentSetup experimentId="exp-1" />);
    expect(await screen.findByRole('alert')).toHaveTextContent('Could not load.');
    expect(screen.getByRole('button', { name: 'Retry' })).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Back to experiments' })).toBeInTheDocument();
  });

  it('shows an empty experiments list with the way forward', async () => {
    api.get.mockResolvedValue({ status: 200, data: [] });
    render(<ExperimentList />);
    expect(await screen.findByText(/There are no experiments yet/)).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'New experiment' })).toBeInTheDocument();
  });

  it('shows an experiments list failure with a retry', async () => {
    api.get.mockResolvedValue({ status: 500, error: { code: 'INTERNAL', message: 'List failed.' } });
    render(<ExperimentList />);
    expect(await screen.findByRole('alert')).toHaveTextContent('List failed.');
    expect(screen.getByRole('button', { name: 'Retry' })).toBeInTheDocument();
  });
});

describe('24.2 flag off', () => {
  const pages: Array<[string, () => Promise<{ default: (props: never) => unknown }>, object]> = [
    ['list', () => import('@/app/admin/diagnostics/experiments/page'), {}],
    ['new', () => import('@/app/admin/diagnostics/experiments/new/page'), {}],
    [
      'setup',
      () => import('@/app/admin/diagnostics/experiments/[experimentId]/page'),
      { params: Promise.resolve({ experimentId: 'e' }) },
    ],
    [
      'comparison',
      () => import('@/app/admin/diagnostics/experiments/[experimentId]/comparison/page'),
      { params: Promise.resolve({ experimentId: 'e' }) },
    ],
    [
      'signals',
      () => import('@/app/admin/diagnostics/experiments/[experimentId]/signals/page'),
      { params: Promise.resolve({ experimentId: 'e' }) },
    ],
    [
      'coverage',
      () => import('@/app/admin/diagnostics/experiments/[experimentId]/coverage/page'),
      { params: Promise.resolve({ experimentId: 'e' }) },
    ],
    [
      'backfill',
      () => import('@/app/admin/diagnostics/backfills/[backfillId]/page'),
      { params: Promise.resolve({ backfillId: 'b' }) },
    ],
    [
      'definitions',
      () => import('@/app/admin/diagnostics/scopes/[scopeId]/definitions/page'),
      { params: Promise.resolve({ scopeId: 's' }) },
    ],
  ];

  it.each(pages)('the %s page is a plain not-found with DIAGNOSTICS_EXPERIMENTS_ENABLED off', async (_name, load, props) => {
    const page = await load();
    await expect(Promise.resolve().then(() => page.default(props as never))).rejects.toThrow('NEXT_NOT_FOUND');
    expect(api.notFound).toHaveBeenCalledTimes(1);
  });
});
