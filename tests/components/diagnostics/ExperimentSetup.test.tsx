/**
 * Component tests for the experiment setup screen (flow-experiment-support
 * tasks 14.5, 14.6). Synthetic data only.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';

const api = vi.hoisted(() => ({
  get: vi.fn(),
  post: vi.fn(),
  patch: vi.fn(),
  request: vi.fn(),
  push: vi.fn(),
}));
vi.mock('@/lib/hooks/useApi', () => ({
  useApi: () => ({ get: api.get, post: api.post, patch: api.patch, request: api.request }),
}));
vi.mock('next/navigation', () => ({ useRouter: () => ({ push: api.push }) }));

import { ExperimentSetup } from '@/components/diagnostics/experiments/ExperimentSetup';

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
  iterations: [{ iterationId: '9003', period: 'experiment', ordinal: 1 }],
};
const ITERATIONS = [
  { id: '9001', name: 'Iteration 1', state: 'closed', startTime: '2030-01-01T08:00:00.000Z', scopeId: 'S' },
  { id: '9002', name: 'Iteration 2', state: 'closed', startTime: '2030-01-15T08:00:00.000Z', scopeId: 'S' },
  { id: '9003', name: 'Iteration 3', state: 'active', startTime: '2030-01-29T08:00:00.000Z', scopeId: 'S' },
];
const DEFINITIONS = {
  status: 200,
  data: { connectionScopeId: 'scope-1', version: 2, definitions: {}, statuses: [], timezone: 'UTC' },
};

beforeEach(() => {
  api.push.mockReset();
  api.post.mockReset();
  api.request.mockReset().mockResolvedValue({ status: 200, data: DEFINITIONS.data });
  api.patch.mockReset().mockImplementation(async (_url: string, body: { status?: string }) => ({
    status: 200,
    data: { ...EXPERIMENT, status: body.status ?? 'draft' },
  }));
  api.get.mockReset().mockImplementation(async (url: string) => {
    if (url === '/api/diagnostics/experiments/exp-1') return { status: 200, data: EXPERIMENT };
    if (url.endsWith('/iterations')) return { status: 200, data: ITERATIONS };
    if (url.endsWith('/definitions')) return DEFINITIONS;
    throw new Error(`unexpected GET ${url}`);
  });
});

async function renderSetup() {
  render(<ExperimentSetup experimentId="exp-1" />);
  await screen.findByRole('heading', { name: 'Synthetic trial' });
  await screen.findByLabelText('Iteration 1');
}

describe('ExperimentSetup', () => {
  it('lists every Iteration with a period control and only offers Baseline for closed ones', async () => {
    await renderSetup();
    const closed = screen.getByLabelText('Iteration 1') as HTMLSelectElement;
    const active = screen.getByLabelText('Iteration 3') as HTMLSelectElement;
    const baselineOf = (select: HTMLSelectElement) =>
      Array.from(select.options).find((o) => o.value === 'baseline');
    expect(baselineOf(closed)?.disabled).toBe(false);
    expect(baselineOf(active)?.disabled).toBe(true);
    expect(active.value).toBe('experiment');
  });

  it('saves the assignments through the replace route', async () => {
    api.request.mockResolvedValue({
      status: 200,
      data: {
        ...EXPERIMENT,
        iterations: [
          { iterationId: '9001', period: 'baseline', ordinal: 1 },
          { iterationId: '9003', period: 'experiment', ordinal: 1 },
        ],
      },
    });
    await renderSetup();
    fireEvent.change(screen.getByLabelText('Iteration 1'), { target: { value: 'baseline' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save assignments' }));
    await waitFor(() => expect(api.request).toHaveBeenCalledTimes(1));
    const [url, init] = api.request.mock.calls[0] ?? [];
    expect(url).toBe('/api/diagnostics/experiments/exp-1/iterations');
    expect(init.method).toBe('PUT');
    expect(JSON.parse(init.body).assignments).toEqual(
      expect.arrayContaining([
        { iterationId: '9001', period: 'baseline' },
        { iterationId: '9003', period: 'experiment' },
      ]),
    );
  });

  it('shows the rule the server names when an assignment is refused', async () => {
    api.request.mockResolvedValue({
      status: 400,
      error: {
        code: 'EXPERIMENT_RULE_VIOLATED',
        message: 'Iteration 9002 starts on or before a baseline Iteration.',
        details: { rule: 'BASELINE_BEFORE_EXPERIMENT', iterationId: '9002' },
      },
    });
    await renderSetup();
    fireEvent.click(screen.getByRole('button', { name: 'Save assignments' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('starts on or before a baseline');
  });

  it('offers blockingRecordedSince, never applying it, when the status moves to Running', async () => {
    await renderSetup();
    fireEvent.change(screen.getByLabelText('Experiment status'), { target: { value: 'running' } });
    fireEvent.click(screen.getByRole('button', { name: 'Update status' }));

    const dialog = await screen.findByRole('dialog', { name: 'Record blocking from a start date?' });
    // Default: the first experiment Iteration's start date.
    expect(screen.getByLabelText('Blocking recorded since')).toHaveValue('2030-01-29');
    expect(dialog).toBeInTheDocument();
    expect(api.patch).toHaveBeenCalledWith('/api/diagnostics/experiments/exp-1', { status: 'running' });
    // Nothing is saved until the Facilitator accepts.
    expect(api.request).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole('button', { name: 'Decline' }));
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(api.request).not.toHaveBeenCalled();
    // Focus returns to the status control (the button is disabled once the status is saved).
    await waitFor(() => expect(screen.getByLabelText('Experiment status')).toHaveFocus());
  });

  it('makes no offer for a status other than Running', async () => {
    await renderSetup();
    fireEvent.change(screen.getByLabelText('Experiment status'), { target: { value: 'abandoned' } });
    fireEvent.click(screen.getByRole('button', { name: 'Update status' }));
    await waitFor(() => expect(api.patch).toHaveBeenCalledTimes(1));
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(api.get).not.toHaveBeenCalledWith(expect.stringMatching(/definitions$/));
  });

  it('estimates before a backfill and says when the cost is unknown', async () => {
    api.post.mockResolvedValue({ status: 200, data: { requests: 'unknown', basedOnJobs: 0 } });
    await renderSetup();
    fireEvent.click(screen.getByLabelText(/Iteration 1 \(starts/));
    fireEvent.click(screen.getByRole('button', { name: 'Estimate requests' }));
    expect(await screen.findByText(/Estimated source requests: unknown/)).toBeInTheDocument();
    expect(api.post).toHaveBeenCalledWith('/api/diagnostics/backfills/estimate', {
      connectionScopeId: 'scope-1',
      iterationIds: ['9001'],
    });
  });

  it('starts a backfill and opens its progress page; a second active run links to the first', async () => {
    api.post.mockResolvedValueOnce({
      status: 409,
      error: {
        code: 'BACKFILL_RULE_VIOLATED',
        message: 'A backfill is already running for this board.',
        details: { rule: 'ACTIVE_RUN_EXISTS', backfillRunId: 'run-9' },
      },
    });
    await renderSetup();
    fireEvent.click(screen.getByLabelText(/Iteration 1 \(starts/));
    fireEvent.click(screen.getByRole('button', { name: 'Start backfill' }));
    const link = await screen.findByRole('link', { name: 'Open the running backfill' });
    expect(link).toHaveAttribute('href', '/admin/diagnostics/backfills/run-9?experimentId=exp-1');

    api.post.mockResolvedValueOnce({ status: 201, data: { id: 'run-10' } });
    fireEvent.click(screen.getByRole('button', { name: 'Start backfill' }));
    await waitFor(() => expect(api.push).toHaveBeenCalledWith('/admin/diagnostics/backfills/run-10?experimentId=exp-1'));
  });

  it('asks for a fresh pull from Jira when the box is ticked (off by default)', async () => {
    api.post.mockResolvedValue({ status: 201, data: { id: 'run-11' } });
    await renderSetup();
    fireEvent.click(screen.getByLabelText(/Iteration 1 \(starts/));
    expect(screen.getByLabelText('Pull fresh from Jira, even if a snapshot already exists')).not.toBeChecked();
    fireEvent.click(screen.getByLabelText('Pull fresh from Jira, even if a snapshot already exists'));
    fireEvent.click(screen.getByRole('button', { name: 'Start backfill' }));
    await waitFor(() =>
      expect(api.post).toHaveBeenLastCalledWith('/api/diagnostics/backfills', {
        connectionScopeId: 'scope-1',
        iterationIds: ['9001'],
        repull: true,
      }),
    );
  });
});
