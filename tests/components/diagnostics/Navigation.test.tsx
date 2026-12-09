/**
 * Navigation component tests for Delivery Diagnostics: no screen is a dead end.
 * Breadcrumbs render accessibly, a failed or cancelled job offers "Back to
 * board" and "Try again", and load errors link back to the parent screen.
 * Synthetic data only.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';

const api = vi.hoisted(() => ({ get: vi.fn(), post: vi.fn(), push: vi.fn() }));
vi.mock('@/lib/hooks/useApi', () => ({ useApi: () => ({ get: api.get, post: api.post }) }));
vi.mock('next/navigation', () => ({ useRouter: () => ({ push: api.push }) }));

import { Breadcrumbs, boardCrumbs, experimentCrumbs, withCurrent } from '@/components/diagnostics/Breadcrumbs';
import { JobProgress } from '@/components/diagnostics/JobProgress';
import { ConnectionDetail } from '@/components/diagnostics/ConnectionDetail';
import { ConnectionsList } from '@/components/diagnostics/ConnectionsList';
import { SnapshotDetail } from '@/components/diagnostics/SnapshotDetail';
import { PreparationView } from '@/components/diagnostics/PreparationView';
import { ExperimentList } from '@/components/diagnostics/experiments/ExperimentList';
import { CoveragePanel } from '@/components/diagnostics/experiments/CoveragePanel';
import { ComparisonView } from '@/components/diagnostics/experiments/ComparisonView';
import { BackfillProgress } from '@/components/diagnostics/experiments/BackfillProgress';

const SCOPE = 'scope-1';
const SCOPES = [
  { id: SCOPE, connectionId: 'conn-1', scopeId: '42', scopeName: 'Team Alpha board' },
];

const jobDto = (state: string, extra: Record<string, unknown> = {}) => ({
  jobId: 'job-1',
  state,
  phase: 'SEARCH',
  pagesCompleted: 1,
  itemsRetrieved: 3,
  resumeAt: null,
  waitReason: null,
  failureReason: state === 'failed' ? 'JOB_TIMEOUT' : null,
  requestCounts: { total: 1, byEndpoint: { search_jql: 1 } },
  cancelRequested: false,
  snapshotId: state === 'completed' ? 'snap-1' : null,
  connectionScopeId: SCOPE,
  iterationId: '9001',
  ...extra,
});

/** Route GETs by URL: the scope list answers the breadcrumb lookup. */
function mockGets(byUrl: Record<string, unknown>) {
  api.get.mockImplementation(async (url: string) => {
    if (url === '/api/diagnostics/connection-scopes') return { status: 200, data: SCOPES };
    if (url in byUrl) return byUrl[url];
    return { status: 404, error: { code: 'NOT_FOUND', message: 'Not found' } };
  });
}

const notFound = { status: 404, error: { code: 'NOT_FOUND', message: 'It is not there.' } };

beforeEach(() => {
  api.get.mockReset();
  api.post.mockReset();
  api.push.mockReset();
});

describe('Breadcrumbs', () => {
  it('renders a labelled ordered list, links before the last item, aria-current on the last', () => {
    render(
      <Breadcrumbs
        items={withCurrent(boardCrumbs(SCOPE, { connectionId: 'conn-1', boardName: 'Team Alpha board' }), 'Mapping')}
      />,
    );
    const nav = screen.getByRole('navigation', { name: 'Breadcrumb' });
    const list = within(nav).getByRole('list');
    expect(list.tagName).toBe('OL');
    const items = within(list).getAllByRole('listitem');
    expect(items.map((li) => li.textContent)).toEqual([
      'Diagnostics',
      'Connections',
      'Connection',
      'Team Alpha board',
      'Mapping',
    ]);
    expect(within(nav).getByRole('link', { name: 'Team Alpha board' })).toHaveAttribute(
      'href',
      `/admin/diagnostics/scopes/${SCOPE}`,
    );
    expect(within(nav).getByRole('link', { name: 'Connection' })).toHaveAttribute(
      'href',
      '/admin/diagnostics/connections/conn-1',
    );
    const current = within(nav).getByText('Mapping');
    expect(current).toHaveAttribute('aria-current', 'page');
    expect(current.closest('a')).toBeNull();
    expect(nav.querySelectorAll('[aria-current]')).toHaveLength(1);
  });

  it('falls back to generic labels when the board name is unknown', () => {
    render(<Breadcrumbs items={boardCrumbs(SCOPE, { connectionId: null, boardName: null })} />);
    const nav = screen.getByRole('navigation', { name: 'Breadcrumb' });
    expect(within(nav).queryByText('Connection')).toBeNull();
    expect(within(nav).getByText('Board')).toBeInTheDocument();
  });
});

describe('JobProgress next steps', () => {
  it('failed job shows Back to board and Try again; Try again re-pulls the same Sprint and opens the new job', async () => {
    mockGets({ '/api/diagnostics/jobs/job-1': { status: 200, data: jobDto('failed') } });
    api.post.mockResolvedValueOnce({ status: 202, data: { jobId: 'job-2' } });
    render(<JobProgress jobId="job-1" />);

    const back = await screen.findByRole('link', { name: 'Back to board' });
    expect(back).toHaveAttribute('href', `/admin/diagnostics/scopes/${SCOPE}`);
    // The breadcrumb resolves the human board name.
    expect(await screen.findByRole('link', { name: 'Team Alpha board' })).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
    await waitFor(() => expect(api.push).toHaveBeenCalledWith('/admin/diagnostics/jobs/job-2'));
    expect(api.post).toHaveBeenCalledWith(`/api/diagnostics/connection-scopes/${SCOPE}/refresh`, {
      iterationId: '9001',
      repull: true,
    });
  });

  it('cancelled job offers the same two next steps', async () => {
    mockGets({ '/api/diagnostics/jobs/job-1': { status: 200, data: jobDto('cancelled') } });
    render(<JobProgress jobId="job-1" />);
    expect(await screen.findByRole('link', { name: 'Back to board' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Try again' })).toBeInTheDocument();
  });

  it('completed job offers View snapshot and Back to board', async () => {
    mockGets({ '/api/diagnostics/jobs/job-1': { status: 200, data: jobDto('completed') } });
    render(<JobProgress jobId="job-1" />);
    expect(await screen.findByRole('link', { name: 'View snapshot' })).toHaveAttribute(
      'href',
      '/admin/diagnostics/snapshots/snap-1',
    );
    expect(screen.getByRole('link', { name: 'Back to board' })).toHaveAttribute(
      'href',
      `/admin/diagnostics/scopes/${SCOPE}`,
    );
    expect(screen.queryByRole('button', { name: 'Try again' })).toBeNull();
  });

  it('shows the error from a failed re-pull and stays on the page', async () => {
    mockGets({ '/api/diagnostics/jobs/job-1': { status: 200, data: jobDto('failed') } });
    api.post.mockResolvedValueOnce({
      status: 409,
      error: { code: 'CONNECTION_NOT_READY', message: 'x' },
    });
    render(<JobProgress jobId="job-1" />);
    fireEvent.click(await screen.findByRole('button', { name: 'Try again' }));
    expect(await screen.findByText(/Could not start a new refresh/)).toBeInTheDocument();
    expect(api.push).not.toHaveBeenCalled();
    expect(screen.getByRole('button', { name: 'Try again' })).not.toBeDisabled();
  });

  it('a job that cannot be loaded offers Retry and a link back', async () => {
    mockGets({ '/api/diagnostics/jobs/job-1': notFound });
    render(<JobProgress jobId="job-1" />);
    expect(await screen.findByRole('alert')).toHaveTextContent('It is not there.');
    expect(screen.getByRole('button', { name: 'Retry' })).toBeInTheDocument();
    expect(screen.getAllByRole('link', { name: 'Back to connections' })[0]).toHaveAttribute(
      'href',
      '/admin/diagnostics/connections',
    );
  });
});

describe('load errors link back to the parent screen', () => {
  it('connection detail', async () => {
    mockGets({ '/api/diagnostics/connections/conn-1': notFound });
    render(<ConnectionDetail connectionId="conn-1" />);
    expect(await screen.findByRole('alert')).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Back to connections' })).toHaveAttribute(
      'href',
      '/admin/diagnostics/connections',
    );
    expect(screen.getByRole('navigation', { name: 'Breadcrumb' })).toBeInTheDocument();
  });

  it('connections list links back to Diagnostics home', async () => {
    mockGets({ '/api/diagnostics/connections': notFound });
    render(<ConnectionsList oauthResult={null} />);
    expect(await screen.findByRole('link', { name: 'Back to Diagnostics home' })).toHaveAttribute(
      'href',
      '/admin/diagnostics',
    );
  });

  it('snapshot detail', async () => {
    mockGets({ '/api/diagnostics/snapshots/snap-1': notFound });
    render(<SnapshotDetail snapshotId="snap-1" />);
    expect(await screen.findByRole('link', { name: 'Back to connections' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Retry' })).toBeInTheDocument();
  });

  it('preparation view links back to the snapshot', async () => {
    mockGets({ '/api/diagnostics/snapshots/snap-1': notFound });
    render(<PreparationView snapshotId="snap-1" />);
    expect(await screen.findByRole('link', { name: 'Back to snapshot' })).toHaveAttribute(
      'href',
      '/admin/diagnostics/snapshots/snap-1',
    );
  });

  it('experiment list rows and experiment breadcrumbs land on Discussion signals', async () => {
    mockGets({
      '/api/diagnostics/experiments': {
        status: 200,
        data: [
          {
            id: 'exp-1',
            connectionScopeId: SCOPE,
            name: 'Synthetic trial',
            description: null,
            status: 'running',
            plannedIterationCount: 3,
            startedAt: null,
            createdAt: '2030-01-01T00:00:00.000Z',
            updatedAt: '2030-01-01T00:00:00.000Z',
          },
        ],
      },
    });
    const list = render(<ExperimentList />);
    expect(await screen.findByRole('link', { name: 'Synthetic trial' })).toHaveAttribute(
      'href',
      '/admin/diagnostics/experiments/exp-1/signals',
    );
    list.unmount();
    render(<Breadcrumbs items={withCurrent(experimentCrumbs('exp-1'), 'Setup')} />);
    const nav = screen.getByRole('navigation', { name: 'Breadcrumb' });
    expect(within(nav).getByRole('link', { name: 'Experiment' })).toHaveAttribute(
      'href',
      '/admin/diagnostics/experiments/exp-1/signals',
    );
  });
  it('experiment list links back to Diagnostics home', async () => {
    mockGets({ '/api/diagnostics/experiments': notFound });
    render(<ExperimentList />);
    expect(await screen.findByRole('link', { name: 'Back to Diagnostics home' })).toBeInTheDocument();
  });

  it('coverage and comparison link back to the experiment', async () => {
    mockGets({
      '/api/diagnostics/experiments/exp-1/coverage': notFound,
      '/api/diagnostics/experiments/exp-1/comparison': notFound,
    });
    const first = render(<CoveragePanel experimentId="exp-1" />);
    expect(await screen.findByRole('link', { name: 'Back to experiment' })).toHaveAttribute(
      'href',
      '/admin/diagnostics/experiments/exp-1/signals',
    );
    first.unmount();
    api.get.mockImplementation(async () => notFound);
    render(<ComparisonView experimentId="exp-1" />);
    expect(await screen.findByRole('link', { name: 'Back to experiment' })).toBeInTheDocument();
  });
});

describe('BackfillProgress next steps', () => {
  const finished = (status: string) => ({
    id: 'run-1',
    connectionScopeId: SCOPE,
    status,
    total: 0,
    currentIndex: 0,
    entries: [],
    createdAt: '2030-01-01T00:00:00.000Z',
    finishedAt: '2030-01-01T00:05:00.000Z',
    current: null,
  });

  it.each(['completed', 'failed'])('a %s run links back to the experiment and the board', async (status) => {
    api.get.mockImplementation(async (url: string) =>
      url.endsWith('/iterations')
        ? { status: 200, data: [] }
        : { status: 200, data: finished(status) },
    );
    render(<BackfillProgress backfillId="run-1" experimentId="exp-1" />);
    expect(await screen.findByRole('link', { name: 'Back to experiment' })).toHaveAttribute(
      'href',
      '/admin/diagnostics/experiments/exp-1',
    );
    expect(screen.getByRole('link', { name: 'Back to board' })).toHaveAttribute(
      'href',
      `/admin/diagnostics/scopes/${SCOPE}`,
    );
  });

  it('falls back to the experiments list when the experiment is unknown, and on load errors', async () => {
    api.get.mockImplementation(async () => notFound);
    render(<BackfillProgress backfillId="run-1" />);
    expect(await screen.findByRole('link', { name: 'Back to experiments' })).toHaveAttribute(
      'href',
      '/admin/diagnostics/experiments',
    );
  });
});
