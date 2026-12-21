/**
 * "Start retro from these signals" on the Discussion signals page
 * (flow-experiment-support R22). Synthetic data only.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';

const api = vi.hoisted(() => ({
  get: vi.fn(),
  post: vi.fn(),
  patch: vi.fn(),
  request: vi.fn(),
  del: vi.fn(),
}));

vi.mock('@/lib/hooks/useApi', () => ({
  useApi: () => ({ get: api.get, post: api.post, patch: api.patch, request: api.request, del: api.del }),
}));
vi.mock('next/navigation', () => ({ useRouter: () => ({ push: vi.fn() }), notFound: vi.fn() }));
vi.mock('@/lib/diagnostics/flag', () => ({ isExperimentsEnabled: () => true, isDiagnosticsEnabled: () => true }));
vi.mock('qrcode', () => ({ default: { toDataURL: vi.fn().mockResolvedValue('data:image/png;base64,AAAA') } }));

import { DiscussionSignals } from '@/components/diagnostics/experiments/DiscussionSignals';
import { REQUIRED_COLUMNS, writeCsvRecords } from '@/lib/diagnostics/signals/parseSignalsCsv';

const EXPERIMENT = {
  id: 'exp-1',
  connectionScopeId: 'scope-1',
  name: 'Synthetic trial',
  description: null,
  status: 'running',
  plannedIterationCount: 2,
  startedAt: null,
  createdAt: '2030-01-01T00:00:00.000Z',
  updatedAt: '2030-01-01T00:00:00.000Z',
  iterations: [{ iterationId: 'it-2', period: 'experiment', ordinal: 1 }],
};
const ITERATIONS = [{ id: 'it-2', name: 'Sprint B', state: 'closed', startTime: '2030-01-15T08:00:00.000Z', scopeId: 'S' }];
const SNAPSHOT_LIST = { gapsAvailable: true, snapshots: [{ id: 'snap-2', iterationId: 'it-2', iterationName: 'Sprint B', revision: 1 }] };
const SNAPSHOT = {
  id: 'snap-2',
  iteration: { name: 'Sprint B' },
  workItems: [],
  measureRows: [{ measureKey: 'done_count', data: { id: 'done_count', value: { known: true, value: 7 } } }],
};

const SENTINEL = 'SENTINEL-COMMENT-TEXT-7731';
const HEADER = [...REQUIRED_COLUMNS];
const signalRow = (key: string, category: string) => [
  key,
  category,
  `obs ${SENTINEL}`,
  `question ${SENTINEL}?`,
  `evidence ${SENTINEL}`,
  `gap ${SENTINEL}`,
];
const csvFile = (records: string[][], name = 'SENTINEL-FILE-NAME-5520.csv') =>
  new File([writeCsvRecords(records, '\n')], name, { type: 'text/csv' });

const BUTTON = 'Start retro from these signals';

async function renderPage() {
  render(<DiscussionSignals experimentId="exp-1" />);
  await screen.findByText('Done');
}
async function openFile(records: string[][]) {
  const input = screen.getByLabelText('Open CSV file') as HTMLInputElement;
  fireEvent.change(input, { target: { files: [csvFile(records)] } });
  await screen.findByText(/^Loaded /);
}

const RECORDS = [
  HEADER,
  signalRow('TST-1', 'Carryover'),
  signalRow('TST-2', 'Carryover'),
  signalRow('TST-1', 'Carryover'),
  signalRow('TST-3', 'a category in my own words'),
  signalRow('not a key', 'Cancellation'),
];

beforeEach(() => {
  vi.clearAllMocks();
  vi.stubEnv('NEXT_PUBLIC_RETRO_ENABLED', 'true');
  api.get.mockImplementation(async (url: string) => {
    if (url === '/api/diagnostics/experiments/exp-1') return { status: 200, data: EXPERIMENT };
    if (url === '/api/diagnostics/connection-scopes/scope-1/iterations') return { status: 200, data: ITERATIONS };
    if (url === '/api/diagnostics/connection-scopes/scope-1/snapshots') return { status: 200, data: SNAPSHOT_LIST };
    if (url === '/api/diagnostics/snapshots/snap-2') return { status: 200, data: SNAPSHOT };
    if (url === '/api/diagnostics/connection-scopes') return { status: 200, data: [{ id: 'scope-1', scopeName: 'Synthetic Board', connectionId: 'c' }] };
    return { status: 404, error: { code: 'NOT_FOUND', message: 'Not found.' } };
  });
  api.post.mockResolvedValue({
    status: 201,
    data: { pollId: 'poll-9', boardId: 'board-9', accessToken: 'tok-abc', title: 'Discussion signals — Sprint B', laneCount: 2, cardCount: 3 },
  });
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe('button visibility', () => {
  it('is shown with the explanation once a file is loaded and the retro flag is on', async () => {
    await renderPage();
    expect(screen.queryByRole('button', { name: BUTTON })).not.toBeInTheDocument();
    await openFile(RECORDS);
    expect(screen.getByRole('button', { name: BUTTON })).toBeEnabled();
    expect(
      screen.getByText(
        'Creates a SprintPulse retro board with one column per category and one card per ticket key. Only ticket keys and category names are sent; the signal text stays in this tab.',
      ),
    ).toBeInTheDocument();
  });

  it('is hidden when the retro flag is off, even with a file loaded', async () => {
    vi.stubEnv('NEXT_PUBLIC_RETRO_ENABLED', 'false');
    await renderPage();
    await openFile(RECORDS);
    expect(screen.queryByRole('button', { name: BUTTON })).not.toBeInTheDocument();
    expect(screen.queryByText(/one column per category/)).not.toBeInTheDocument();
  });

  it('is hidden again after Clear', async () => {
    await renderPage();
    await openFile(RECORDS);
    fireEvent.click(screen.getByRole('button', { name: 'Clear' }));
    expect(screen.queryByRole('button', { name: BUTTON })).not.toBeInTheDocument();
  });

  it('is not offered when the file has no valid ticket key', async () => {
    await renderPage();
    await openFile([HEADER, signalRow('', 'Carryover'), signalRow('lowercase-1', 'Carryover')]);
    expect(screen.queryByRole('button', { name: BUTTON })).not.toBeInTheDocument();
    expect(screen.getByText(/no valid ticket keys/)).toBeInTheDocument();
  });
});

describe('creating the retro', () => {
  it('sends only keys, fixed categories, the Iteration id and the Sprint name; none of the file text', async () => {
    const fetchSpy = vi.fn().mockResolvedValue(new Response('{}'));
    vi.stubGlobal('fetch', fetchSpy);
    await renderPage();
    await openFile(RECORDS);
    vi.spyOn(window, 'open').mockReturnValue(null);
    fireEvent.click(screen.getByRole('button', { name: BUTTON }));
    await waitFor(() => expect(api.post).toHaveBeenCalledTimes(1));

    const [url, body] = api.post.mock.calls[0]!;
    expect(url).toBe('/api/diagnostics/experiments/exp-1/discussion-retro');
    expect(body).toEqual({
      iterationId: 'it-2',
      sprintName: 'Sprint B',
      categories: [
        { category: 'Carryover', ticketKeys: ['TST-1', 'TST-2'] },
        { category: 'Other', ticketKeys: ['TST-3'] },
      ],
    });
    const serialised = JSON.stringify(api.post.mock.calls);
    for (const secret of [SENTINEL, 'SENTINEL-FILE-NAME-5520', 'my own words', 'not a key', 'Cancellation']) {
      expect(serialised).not.toContain(secret);
    }
    // No other write path carries anything either.
    for (const fn of [api.patch, api.request, api.del]) expect(fn).not.toHaveBeenCalled();
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('never sends a ticket title: a title sentinel is absent from the request body', async () => {
    const TITLE_SENTINEL = 'SENTINEL-TITLE-TEXT-8802';
    const fetchSpy = vi.fn().mockResolvedValue(new Response('{}'));
    vi.stubGlobal('fetch', fetchSpy);
    await renderPage();
    await openFile([
      ['Ticket key', 'Ticket title', ...HEADER.slice(1)],
      ['TST-1', TITLE_SENTINEL, ...signalRow('TST-1', 'Carryover').slice(1)],
      ['TST-2', `${TITLE_SENTINEL} two`, ...signalRow('TST-2', 'Cancellation').slice(1)],
    ]);
    expect(screen.getByText(TITLE_SENTINEL)).toBeInTheDocument();
    vi.spyOn(window, 'open').mockReturnValue(null);
    fireEvent.click(screen.getByRole('button', { name: BUTTON }));
    await waitFor(() => expect(api.post).toHaveBeenCalledTimes(1));
    expect(api.post.mock.calls[0]![1]).toEqual({
      iterationId: 'it-2',
      sprintName: 'Sprint B',
      categories: [
        { category: 'Carryover', ticketKeys: ['TST-1'] },
        { category: 'Cancellation', ticketKeys: ['TST-2'] },
      ],
    });
    expect(JSON.stringify(api.post.mock.calls)).not.toContain(TITLE_SENTINEL);
    expect(JSON.stringify(api.post.mock.calls)).not.toContain('SENTINEL');
    expect(fetchSpy).not.toHaveBeenCalled();
  });
  it('opens the facilitator page in a new tab and shows the share link and QR code here', async () => {
    await renderPage();
    await openFile(RECORDS);
    const open = vi.spyOn(window, 'open').mockReturnValue(null);
    fireEvent.click(screen.getByRole('button', { name: BUTTON }));

    await screen.findByText(/Retro board created: 2 columns, 3 cards/);
    expect(open).toHaveBeenCalledTimes(1);
    expect(open).toHaveBeenCalledWith('/admin/polls/poll-9/facilitate', '_blank', 'noopener,noreferrer');
    // This tab keeps the file.
    expect(screen.getAllByText(new RegExp(SENTINEL)).length).toBeGreaterThan(0);
    const link = screen.getByRole('link', { name: /Open the retro board/ });
    expect(link).toHaveAttribute('href', '/admin/polls/poll-9/facilitate');
    expect(link).toHaveAttribute('target', '_blank');
    expect(link).toHaveAttribute('rel', expect.stringContaining('noopener'));
    expect(screen.getByLabelText('Poll URL')).toHaveTextContent(`${window.location.origin}/poll/tok-abc`);
    expect(await screen.findByAltText(/QR/i)).toBeInTheDocument();
    // The button is gone so a second click cannot create a duplicate board.
    expect(screen.queryByRole('button', { name: BUTTON })).not.toBeInTheDocument();
  });

  it('shows the error and opens nothing when creation fails', async () => {
    api.post.mockResolvedValue({ status: 403, error: { code: 'FORBIDDEN', message: 'Cannot assign to a team you do not own' } });
    await renderPage();
    await openFile(RECORDS);
    const open = vi.spyOn(window, 'open').mockReturnValue(null);
    fireEvent.click(screen.getByRole('button', { name: BUTTON }));
    expect(await screen.findByRole('alert')).toBeInTheDocument();
    expect(open).not.toHaveBeenCalled();
    expect(screen.getByRole('button', { name: BUTTON })).toBeEnabled();
  });
});
