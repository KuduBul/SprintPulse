/**
 * Component tests for the Discussion signals page (flow-experiment-support R22).
 * Synthetic data only: example hosts, keys such as TST-1, "Person Sentinel".
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';

const api = vi.hoisted(() => ({
  get: vi.fn(),
  post: vi.fn(),
  patch: vi.fn(),
  request: vi.fn(),
  del: vi.fn(),
  notFound: vi.fn(() => {
    throw new Error('NEXT_NOT_FOUND');
  }),
  experimentsEnabled: vi.fn(() => true),
}));

vi.mock('@/lib/hooks/useApi', () => ({
  useApi: () => ({ get: api.get, post: api.post, patch: api.patch, request: api.request, del: api.del }),
}));
vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: vi.fn() }),
  notFound: api.notFound,
}));
vi.mock('@/lib/diagnostics/flag', () => ({
  isExperimentsEnabled: api.experimentsEnabled,
  isDiagnosticsEnabled: () => true,
}));

import { DiscussionSignals } from '@/components/diagnostics/experiments/DiscussionSignals';
import { ExperimentNav } from '@/components/diagnostics/experiments/ExperimentNav';
import { REQUIRED_COLUMNS, SUMMARY_COLUMNS, writeCsvRecords } from '@/lib/diagnostics/signals/parseSignalsCsv';

/**
 * Link names are compared without whitespace. jsdom 29 drops the space at the edge of an
 * inline `sr-only` span when it computes the name ("TST-1(opens Jira…"); browsers keep it.
 */
const spaceless = (expected: string) => (name: string) =>
  name.replace(/\s+/g, '') === expected.replace(/\s+/g, '');

const BOARD_NAME = 'Synthetic Board';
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
  iterations: [
    { iterationId: 'it-1', period: 'baseline', ordinal: 1 },
    { iterationId: 'it-2', period: 'experiment', ordinal: 1 },
    { iterationId: 'it-3', period: 'experiment', ordinal: 2 },
  ],
};
const ITERATIONS = [
  { id: 'it-1', name: 'Sprint A', state: 'closed', startTime: '2030-01-01T08:00:00.000Z', scopeId: 'S' },
  { id: 'it-2', name: 'Sprint B', state: 'closed', startTime: '2030-01-15T08:00:00.000Z', scopeId: 'S' },
  { id: 'it-3', name: 'Sprint C', state: 'closed', startTime: '2030-01-29T08:00:00.000Z', scopeId: 'S' },
];
const SNAPSHOT_LIST = {
  gapsAvailable: true,
  snapshots: [
    // Sprint C (the most recent experiment Iteration) has no published snapshot.
    { id: 'snap-2', iterationId: 'it-2', iterationName: 'Sprint B', revision: 1 },
    { id: 'snap-2b', iterationId: 'it-2', iterationName: 'Sprint B', revision: 2 },
    { id: 'snap-1', iterationId: 'it-1', iterationName: 'Sprint A', revision: 1 },
  ],
};
const measure = (id: string, value: number | null) => ({
  measureKey: id,
  data: { id, value: value === null ? { known: false, reason: 'NO_SAMPLE' } : { known: true, value } },
});
const SNAPSHOT = {
  id: 'snap-2b',
  iteration: { name: 'Sprint B' },
  workItems: [
    { sourceId: '10001', data: { key: 'TST-1', sourceLink: 'https://example.atlassian.net/browse/TST-1' } },
    { sourceId: '10002', data: { key: 'TST-2', sourceLink: 'https://example.atlassian.net/browse/TST-2' } },
  ],
  measureRows: [
    measure('committed_count', 12),
    measure('done_count', 7),
    measure('cancelled_count', 1),
    measure('scope_added_count', null),
    measure('carry_over_rate', 0.4),
    measure('status_age', 3),
  ],
};
// Sprint C has no snapshot; Sprint A uses the baseline snapshot.

const HEADER = [...REQUIRED_COLUMNS];
const signalRow = (key: string, category: string, extra: Partial<Record<'obs' | 'q' | 'e' | 'g', string>> = {}) => [
  key,
  category,
  extra.obs ?? `Observation for ${key}`,
  extra.q ?? `Question for ${key}?`,
  extra.e ?? `Evidence for ${key}`,
  extra.g ?? `Gap for ${key}`,
];
const csvFile = (records: string[][], name = 'Signals.csv') =>
  new File([writeCsvRecords(records, '\n')], name, { type: 'text/csv' });

function installApi(overrides: Record<string, unknown> = {}) {
  api.get.mockImplementation(async (url: string) => {
    if (url in overrides) return overrides[url];
    if (url === '/api/diagnostics/experiments/exp-1') return { status: 200, data: EXPERIMENT };
    if (url === '/api/diagnostics/connection-scopes/scope-1/iterations') return { status: 200, data: ITERATIONS };
    if (url === '/api/diagnostics/connection-scopes/scope-1/snapshots') return { status: 200, data: SNAPSHOT_LIST };
    if (url === '/api/diagnostics/snapshots/snap-2b') return { status: 200, data: SNAPSHOT };
    if (url === '/api/diagnostics/connection-scopes') {
      return { status: 200, data: [{ id: 'scope-1', scopeName: BOARD_NAME, connectionId: 'conn-1' }] };
    }
    return { status: 404, error: { code: 'NOT_FOUND', message: 'Not found.' } };
  });
}

const SPRINT_ID = { 'Sprint A': 'it-1', 'Sprint B': 'it-2', 'Sprint C': 'it-3' } as const;

/** Renders the page on a Sprint, waits for its snapshot state, then opens the CSV. */
async function open(records: string[][], name?: string, sprint: keyof typeof SPRINT_ID = 'Sprint B') {
  render(<DiscussionSignals experimentId="exp-1" />);
  const select = await screen.findByLabelText('Sprint');
  fireEvent.change(select, { target: { value: SPRINT_ID[sprint] } });
  if (sprint === 'Sprint B') await screen.findByText('Done');
  if (sprint === 'Sprint C') await screen.findByText(/No published snapshot exists for this Sprint yet/);
  const input = screen.getByLabelText('Open CSV file') as HTMLInputElement;
  fireEvent.change(input, { target: { files: [csvFile(records, name)] } });
}

beforeEach(() => {
  vi.clearAllMocks();
  api.experimentsEnabled.mockReturnValue(true);
  installApi();
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('page frame', () => {
  it('defaults to the most recent experiment Iteration, experiment period first', async () => {
    render(<DiscussionSignals experimentId="exp-1" />);
    const select = (await screen.findByLabelText('Sprint')) as HTMLSelectElement;
    const groups = Array.from(select.querySelectorAll('optgroup')).map((g) => [
      g.label,
      Array.from(g.querySelectorAll('option')).map((o) => o.textContent),
    ]);
    expect(groups).toEqual([
      ['Experiment period', ['Sprint C', 'Sprint B']],
      ['Baseline period', ['Sprint A']],
    ]);
    expect(select.value).toBe('it-3');
  });

  it('says there is no snapshot for a Sprint and links to the board page', async () => {
    render(<DiscussionSignals experimentId="exp-1" />);
    expect(await screen.findByText(/No published snapshot exists for this Sprint yet/)).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Open the board page' })).toHaveAttribute(
      'href',
      '/admin/diagnostics/scopes/scope-1',
    );
  });

  it('shows the latest revision summary with links to Snapshot, Comparison and Coverage', async () => {
    render(<DiscussionSignals experimentId="exp-1" />);
    await screen.findByLabelText('Sprint');
    fireEvent.change(screen.getByLabelText('Sprint'), { target: { value: 'it-2' } });
    const summary = await screen.findByText('Done');
    const list = summary.closest('dl') as HTMLElement;
    expect(within(list).getByText('Committed').nextSibling).toHaveTextContent('12');
    expect(within(list).getByText('Done').nextSibling).toHaveTextContent('7');
    expect(within(list).getByText('Cancelled').nextSibling).toHaveTextContent('1');
    expect(within(list).getByText('Scope added').nextSibling).toHaveTextContent('Unknown');
    expect(within(list).getByText('Scope removed').nextSibling).toHaveTextContent('Not computed in this snapshot');
    expect(screen.getByRole('link', { name: 'Open the snapshot' })).toHaveAttribute(
      'href',
      '/admin/diagnostics/snapshots/snap-2b',
    );
    expect(screen.getByRole('link', { name: 'Comparison' })).toHaveAttribute(
      'href',
      '/admin/diagnostics/experiments/exp-1/comparison',
    );
    expect(screen.getByRole('link', { name: 'Coverage' })).toHaveAttribute(
      'href',
      '/admin/diagnostics/experiments/exp-1/coverage',
    );
  });

  it('explains an experiment with no assigned Iterations and links to Setup', async () => {
    installApi({ '/api/diagnostics/experiments/exp-1': { status: 200, data: { ...EXPERIMENT, iterations: [] } } });
    render(<DiscussionSignals experimentId="exp-1" />);
    expect(await screen.findByText(/No Iterations are assigned to this experiment yet/)).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Go to Setup' })).toHaveAttribute(
      'href',
      '/admin/diagnostics/experiments/exp-1',
    );
    expect(screen.queryByLabelText('Open CSV file')).toBeNull();
  });

  it('shows a load failure with a retry', async () => {
    installApi({
      '/api/diagnostics/experiments/exp-1': { status: 500, error: { code: 'INTERNAL', message: 'Load failed.' } },
    });
    render(<DiscussionSignals experimentId="exp-1" />);
    expect(await screen.findByRole('alert')).toHaveTextContent('Load failed.');
    expect(screen.getByRole('button', { name: 'Retry' })).toBeInTheDocument();
  });

  it('labels the file input and accepts CSV only', async () => {
    render(<DiscussionSignals experimentId="exp-1" />);
    const input = await screen.findByLabelText('Open CSV file');
    expect(input).toHaveAttribute('type', 'file');
    expect(input).toHaveAttribute('accept', '.csv,text/csv');
  });
});

describe('loading a file', () => {
  const records = [
    HEADER,
    signalRow('TST-1', 'Carryover'),
    signalRow('TST-2', 'Carryover'),
    signalRow('TST-1', 'Stalled in status'),
    signalRow('TST-9', 'Cancellation'),
    signalRow('TST-2', 'Mystery category'),
  ];

  it('groups signals by category in the fixed order with counts, and announces the result', async () => {
    await open(records, 'Synthetic signals.csv');
    const status = await screen.findByText(/^Loaded Synthetic signals\.csv/);
    expect(status).toHaveTextContent(
      'Loaded Synthetic signals.csv: 5 signals across 3 tickets. Not saved — reloading the page clears it.',
    );
    await waitFor(() => expect(document.activeElement).toBe(status));
    expect(status.closest('[role="status"]')).toHaveAttribute('aria-live', 'polite');

    const headings = screen.getAllByRole('heading', { level: 4 }).map((h) => h.textContent);
    expect(headings).toEqual(['Carryover (2)', 'Stalled in status (1)', 'Cancellation (1)', 'Other (1)']);

    const table = screen.getByRole('table', { name: /Carryover: 2 signals/ });
    expect(within(table).getAllByRole('columnheader').map((h) => h.textContent)).toEqual([
      'Ticket',
      'Factual observation',
      'Discussion question',
      'Evidence',
      'Data gap',
    ]);
    expect(within(table).getByText('Observation for TST-1')).toBeInTheDocument();
    expect(within(table).getByText('Gap for TST-2')).toBeInTheDocument();
  });

  it('keeps an unknown category under Other and shows the original value', async () => {
    await open(records);
    await screen.findByText(/^Loaded /);
    const other = screen.getByRole('table', { name: /Other: 1 signal/ });
    expect(within(other).getByText('Category in the file: Mystery category')).toBeInTheDocument();
  });

  it('renders formula-leading values as plain text', async () => {
    await open([HEADER, signalRow('TST-1', 'Carryover', { obs: '=HYPERLINK("x")', q: '+q', e: '-e', g: '@g' })]);
    const table = await screen.findByRole('table', { name: /Carryover/ });
    for (const text of ['=HYPERLINK("x")', '+q', '-e', '@g']) {
      expect(within(table).getByText(text)).toBeInTheDocument();
    }
  });

  it('does not interpret markup in values', async () => {
    await open([HEADER, signalRow('TST-1', 'Carryover', { obs: '<img src=x alt="bad"><b>bold</b>' })]);
    const table = await screen.findByRole('table', { name: /Carryover/ });
    expect(within(table).getByText('<img src=x alt="bad"><b>bold</b>')).toBeInTheDocument();
    expect(table.querySelector('img, b')).toBeNull();
  });

  it('filters by category and by text', async () => {
    await open(records);
    await screen.findByText(/^Loaded /);
    fireEvent.change(screen.getByLabelText('Category'), { target: { value: 'Cancellation' } });
    expect(screen.getAllByRole('heading', { level: 4 }).map((h) => h.textContent)).toEqual(['Cancellation (1)']);
    expect(screen.getByText('Showing 1 of 5 signals.')).toBeInTheDocument();

    fireEvent.change(screen.getByLabelText('Category'), { target: { value: 'all' } });
    fireEvent.change(screen.getByLabelText('Search signals'), { target: { value: 'gap for tst-2' } });
    expect(screen.getAllByRole('heading', { level: 4 }).map((h) => h.textContent)).toEqual([
      'Carryover (1)',
      'Other (1)',
    ]);
    fireEvent.change(screen.getByLabelText('Search signals'), { target: { value: 'no such text' } });
    expect(screen.getByText('No signals match the category and search.')).toBeInTheDocument();
  });

  it('clears the rows and returns focus to the file input', async () => {
    await open(records);
    await screen.findByText(/^Loaded /);
    fireEvent.click(screen.getByRole('button', { name: 'Clear' }));
    expect(screen.queryByText(/^Loaded /)).toBeNull();
    expect(screen.queryByText('Observation for TST-1')).toBeNull();
    expect(document.activeElement).toBe(screen.getByLabelText('Open CSV file'));
  });

  it('says so for a header-only file', async () => {
    await open([HEADER]);
    expect(await screen.findByText(/^Loaded Signals\.csv: 0 signals across 0 tickets/)).toBeInTheDocument();
    expect(screen.getByText('The file has a header row and no signals.')).toBeInTheDocument();
  });
});

describe('errors', () => {
  it('names the missing column and renders no rows', async () => {
    await open([
      ['Ticket key', 'Signal category', 'Factual observation', 'Discussion question', 'Evidence fields or values'],
      ['TST-1', 'Carryover', 'Observation text', 'Question text', 'Evidence text'],
    ]);
    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent('"Uncertainty or data gap"');
    expect(screen.queryByText('Observation text')).toBeNull();
    expect(screen.queryByRole('table')).toBeNull();
    expect(screen.queryByText(/^Loaded /)).toBeNull();
  });

  it('refuses more than 2,000 data rows', async () => {
    const many = Array.from({ length: 2001 }, (_, i) => signalRow(`TST-${i + 1}`, 'Carryover'));
    await open([HEADER, ...many]);
    expect(await screen.findByRole('alert')).toHaveTextContent('more than 2,000 data rows');
    expect(screen.queryByRole('table')).toBeNull();
  });

  it('refuses a field over 4,000 characters without quoting it', async () => {
    await open([HEADER, signalRow('TST-1', 'Carryover', { obs: 'Z'.repeat(4001) })]);
    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent('longer than 4,000 characters');
    expect(alert.textContent).not.toContain('ZZZ');
  });

  it('refuses a file over 2 MB from its size, before reading it', async () => {
    render(<DiscussionSignals experimentId="exp-1" />);
    const input = await screen.findByLabelText('Open CSV file');
    const big = new File(['x'], 'big.csv', { type: 'text/csv' });
    Object.defineProperty(big, 'size', { value: 2 * 1024 * 1024 + 1 });
    const readSpy = vi.spyOn(FileReader.prototype, 'readAsText');
    fireEvent.change(input, { target: { files: [big] } });
    expect(await screen.findByRole('alert')).toHaveTextContent('larger than 2 MB');
    expect(readSpy).not.toHaveBeenCalled();
  });

  it('clears earlier rows when a later file is refused', async () => {
    await open([HEADER, signalRow('TST-1', 'Carryover')]);
    await screen.findByText(/^Loaded /);
    fireEvent.change(screen.getByLabelText('Open CSV file'), {
      target: { files: [csvFile([['Ticket key'], ['TST-1']])] },
    });
    expect(await screen.findByRole('alert')).toBeInTheDocument();
    expect(screen.queryByText('Observation for TST-1')).toBeNull();
  });
});

describe('people', () => {
  it('ignores an extra Assignee column and never renders its values', async () => {
    const NAME = 'Person Sentinel Alpha';
    await open([
      [...HEADER, 'Assignee'],
      [...signalRow('TST-1', 'Carryover'), NAME],
      [...signalRow('TST-2', 'Cancellation'), NAME],
    ]);
    await screen.findByText(/^Loaded /);
    expect(screen.getByText('Columns ignored and not shown: Assignee.')).toBeInTheDocument();
    expect(document.body.textContent).not.toContain(NAME);
    expect(document.body.innerHTML).not.toContain(NAME);
    expect(screen.queryByRole('columnheader', { name: 'Assignee' })).toBeNull();
  });
});

describe('drill-down links', () => {
  it('links a ticket in the snapshot to Jira, its timeline, its measure and the preparation page', async () => {
    await open([HEADER, signalRow('TST-1', 'Carryover')]);
    const table = await screen.findByRole('table', { name: /Carryover/ });
    const jira = within(table).getByRole('link', { name: spaceless('TST-1 (opens Jira in a new tab)') });
    expect(jira).toHaveAttribute('href', 'https://example.atlassian.net/browse/TST-1');
    expect(jira).toHaveAttribute('target', '_blank');
    expect(jira).toHaveAttribute('rel', 'noopener noreferrer');
    expect(within(table).getByRole('link', { name: spaceless('Timeline for TST-1 (opens in a new tab)') })).toHaveAttribute(
      'href',
      '/admin/diagnostics/snapshots/snap-2b#item-10001',
    );
    expect(within(table).getByRole('link', { name: spaceless('Measure for TST-1 (opens in a new tab)') })).toHaveAttribute(
      'href',
      '/admin/diagnostics/snapshots/snap-2b#measure-carry_over_rate',
    );
    // drill-down links open in a new tab so the signals tab (and its file) stays put
    for (const name of ['Timeline', 'Measure', 'Prepare']) {
      const link = within(table).getByRole('link', { name: spaceless(`${name} for TST-1 (opens in a new tab)`) });
      expect(link).toHaveAttribute('target', '_blank');
      expect(link).toHaveAttribute('rel', 'noopener noreferrer');
    }
    expect(within(table).getByRole('link', { name: spaceless('Prepare for TST-1 (opens in a new tab)') })).toHaveAttribute(
      'href',
      '/admin/diagnostics/snapshots/snap-2b/prepare',
    );
    expect(within(table).queryByText("Not in this Sprint's data")).toBeNull();
  });

  it('uses the category→measure map and leaves out a measure the snapshot lacks or the map omits', async () => {
    await open([
      HEADER,
      signalRow('TST-1', 'Stalled in status'),
      signalRow('TST-2', 'Unstarted work'), // never_started_share is not in this snapshot
      signalRow('TST-1', 'Work split or cloning'), // no mapped measure
    ]);
    const stalled = await screen.findByRole('table', { name: /Stalled in status/ });
    expect(within(stalled).getByRole('link', { name: spaceless('Measure for TST-1 (opens in a new tab)') })).toHaveAttribute(
      'href',
      '/admin/diagnostics/snapshots/snap-2b#measure-status_age',
    );
    const unstarted = screen.getByRole('table', { name: /Unstarted work/ });
    expect(within(unstarted).queryByRole('link', { name: /Measure for/ })).toBeNull();
    expect(within(unstarted).getByRole('link', { name: spaceless('Timeline for TST-2 (opens in a new tab)') })).toBeInTheDocument();
    const split = screen.getByRole('table', { name: /Work split or cloning/ });
    expect(within(split).queryByRole('link', { name: /Measure for/ })).toBeNull();
  });

  it("says a valid key that is not in the Snapshot is not in this Sprint's data, with only a Jira link", async () => {
    await open([HEADER, signalRow('TST-9', 'Cancellation')]);
    const table = await screen.findByRole('table', { name: /Cancellation/ });
    expect(within(table).getByText("Not in this Sprint's data")).toBeInTheDocument();
    expect(within(table).getByRole('link', { name: spaceless('TST-9 (opens Jira in a new tab)') })).toHaveAttribute(
      'href',
      'https://example.atlassian.net/browse/TST-9',
    );
    expect(within(table).getAllByRole('link')).toHaveLength(1);
  });

  it('shows an invalid key as plain text with a note and no links', async () => {
    await open([HEADER, signalRow('not a key', 'Carryover'), signalRow('tst-1', 'Cancellation')]);
    const table = await screen.findByRole('table', { name: /Carryover/ });
    expect(within(table).getByText('not a key')).toBeInTheDocument();
    expect(within(table).getByText('Not a valid ticket key, so no links are offered.')).toBeInTheDocument();
    expect(within(table).queryByRole('link')).toBeNull();
    const lower = screen.getByRole('table', { name: /Cancellation/ });
    expect(within(lower).queryByRole('link')).toBeNull();
  });

  it('offers no links, and says why, for a Sprint without a snapshot', async () => {
    await open([HEADER, signalRow('TST-1', 'Carryover')], undefined, 'Sprint C');
    const table = await screen.findByRole('table', { name: /Carryover/ });
    expect(within(table).queryByRole('link')).toBeNull();
    expect(within(table).getByText(/No snapshot data for this Sprint/)).toBeInTheDocument();
  });
});

describe('Rovo prompt', () => {
  it('copies the prompt with the Sprint and board names filled in', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true });
    render(<DiscussionSignals experimentId="exp-1" />);
    await screen.findByLabelText('Sprint');
    await waitFor(() => expect(screen.getByLabelText('Rovo prompt text')).toHaveTextContent(BOARD_NAME));
    fireEvent.click(screen.getByRole('button', { name: 'Copy prompt' }));
    await waitFor(() => expect(writeText).toHaveBeenCalledTimes(1));
    const text = writeText.mock.calls[0]?.[0] as string;
    expect(text).toContain('for the Synthetic Board team for Sprint C.');
    expect(text).not.toContain('{sprintName}');
    expect(text).not.toContain('{teamName}');
    expect(await screen.findByText('Prompt copied.')).toBeInTheDocument();
  });

  it('shows the prompt in a collapsible details element and follows the chosen Sprint', async () => {
    render(<DiscussionSignals experimentId="exp-1" />);
    await screen.findByLabelText('Sprint');
    const details = screen.getByText('Show the Rovo prompt').closest('details') as HTMLDetailsElement;
    expect(details.open).toBe(false);
    fireEvent.change(screen.getByLabelText('Sprint'), { target: { value: 'it-1' } });
    await waitFor(() => expect(screen.getByLabelText('Rovo prompt text')).toHaveTextContent('team for Sprint A.'));
  });

  it('says when copying is not available', async () => {
    Object.defineProperty(navigator, 'clipboard', {
      value: { writeText: vi.fn().mockRejectedValue(new Error('denied')) },
      configurable: true,
    });
    render(<DiscussionSignals experimentId="exp-1" />);
    await screen.findByLabelText('Sprint');
    fireEvent.click(screen.getByRole('button', { name: 'Copy prompt' }));
    expect(await screen.findByText(/Copying is not available here/)).toBeInTheDocument();
  });
});

const ACTIVE_ITERATIONS = ITERATIONS.map((it) => (it.id === 'it-3' ? { ...it, state: 'active' } : it));

describe('prompt variants (R22.34, R22.35, R25)', () => {
  const MID = 'Mid-Sprint check';
  const SUMMARY = 'Retrospective summary';

  it('defaults to Mid-Sprint check for an active Sprint and to Retrospective summary for a closed one', async () => {
    installApi({ '/api/diagnostics/connection-scopes/scope-1/iterations': { status: 200, data: ACTIVE_ITERATIONS } });
    render(<DiscussionSignals experimentId="exp-1" />);
    await screen.findByLabelText('Sprint');
    // Sprint C is active
    expect(screen.getByRole('radio', { name: MID })).toBeChecked();
    expect(screen.getByRole('radio', { name: SUMMARY })).not.toBeChecked();
    expect(screen.getByLabelText('Rovo prompt text')).toHaveTextContent('mid-Sprint check for Sprint C');
    fireEvent.change(screen.getByLabelText('Sprint'), { target: { value: 'it-2' } });
    await waitFor(() => expect(screen.getByRole('radio', { name: SUMMARY })).toBeChecked());
    expect(screen.getByLabelText('Rovo prompt text')).toHaveTextContent(
      'retrospective discussion signals summary for the Synthetic Board team for Sprint B.',
    );
  });

  it('falls back to Retrospective summary when the Iteration state is unknown', async () => {
    installApi({ '/api/diagnostics/connection-scopes/scope-1/iterations': { status: 500, error: { code: 'X', message: 'no' } } });
    render(<DiscussionSignals experimentId="exp-1" />);
    await screen.findByLabelText('Sprint');
    expect(screen.getByRole('radio', { name: SUMMARY })).toBeChecked();
  });

  it('defaults to Retrospective summary for an active Sprint whose Snapshot was measured at the retro point', async () => {
    const list = {
      gapsAvailable: true,
      snapshots: [
        { id: 'snap-2r', iterationId: 'it-2', iterationName: 'Sprint B', revision: 1, asOf: '2030-01-17T09:00:00.000Z', asOfMode: 'retro_point', timezone: 'Africa/Johannesburg' },
      ],
    };
    const activeB = ITERATIONS.map((it) => (it.id === 'it-2' ? { ...it, state: 'active' } : it));
    installApi({
      '/api/diagnostics/connection-scopes/scope-1/iterations': { status: 200, data: activeB },
      '/api/diagnostics/connection-scopes/scope-1/snapshots': { status: 200, data: list },
      '/api/diagnostics/snapshots/snap-2r': { status: 200, data: { ...SNAPSHOT, id: 'snap-2r' } },
    });
    render(<DiscussionSignals experimentId="exp-1" />);
    fireEvent.change(await screen.findByLabelText('Sprint'), { target: { value: 'it-2' } });
    await screen.findByText(/^Measured /);
    expect(screen.getByRole('radio', { name: SUMMARY })).toBeChecked();
    // A completion-mode Snapshot of the same active Sprint keeps the mid-Sprint default.
    installApi({
      '/api/diagnostics/connection-scopes/scope-1/iterations': { status: 200, data: activeB },
      '/api/diagnostics/connection-scopes/scope-1/snapshots': {
        status: 200,
        data: { gapsAvailable: true, snapshots: [{ ...list.snapshots[0], id: 'snap-2b', asOfMode: 'now' }] },
      },
    });
    cleanup();
    render(<DiscussionSignals experimentId="exp-1" />);
    fireEvent.change(await screen.findByLabelText('Sprint'), { target: { value: 'it-2' } });
    await screen.findByText(/^Measured /);
    expect(screen.getByRole('radio', { name: MID })).toBeChecked();
  });

  it('resets a manual choice when the Sprint changes', async () => {
    render(<DiscussionSignals experimentId="exp-1" />);
    await screen.findByLabelText('Sprint');
    fireEvent.click(screen.getByRole('radio', { name: MID }));
    expect(screen.getByRole('radio', { name: MID })).toBeChecked();
    fireEvent.change(screen.getByLabelText('Sprint'), { target: { value: 'it-1' } });
    await waitFor(() => expect(screen.getByRole('radio', { name: SUMMARY })).toBeChecked());
  });

  it('copies the retrospective summary prompt with the names and the as-of line filled in', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true });
    const list = {
      gapsAvailable: true,
      snapshots: [
        { id: 'snap-2r', iterationId: 'it-2', iterationName: 'Sprint B', revision: 1, asOf: '2030-01-17T09:00:00.000Z', asOfMode: 'retro_point', timezone: 'Africa/Johannesburg' },
      ],
    };
    installApi({
      '/api/diagnostics/connection-scopes/scope-1/snapshots': { status: 200, data: list },
      '/api/diagnostics/snapshots/snap-2r': { status: 200, data: { ...SNAPSHOT, id: 'snap-2r' } },
    });
    render(<DiscussionSignals experimentId="exp-1" />);
    fireEvent.change(await screen.findByLabelText('Sprint'), { target: { value: 'it-2' } });
    await screen.findByText(/^Measured /);
    expect(screen.getByRole('radio', { name: SUMMARY })).toBeChecked();
    fireEvent.click(screen.getByRole('button', { name: 'Copy prompt' }));
    await waitFor(() => expect(writeText).toHaveBeenCalledTimes(1));
    const text = writeText.mock.calls[0]?.[0] as string;
    expect(text).toContain('for the Synthetic Board team for Sprint B.');
    expect(text).toContain('Use the state of the tickets as at Thu 17 Jan 2030 11:00 (Africa/Johannesburg) (business time) and ignore later changes.');
    expect(text).toContain('"Signal","Evidence","Question for the team"');
    expect(text).not.toMatch(/\{(sprintName|teamName)\}/);
  });

  it('copies the chosen template filled in and the details follow the choice', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true });
    render(<DiscussionSignals experimentId="exp-1" />);
    await screen.findByLabelText('Sprint');
    await waitFor(() => expect(screen.getByLabelText('Rovo prompt text')).toHaveTextContent(BOARD_NAME));
    fireEvent.click(screen.getByRole('radio', { name: 'Mid-Sprint check' }));
    expect(screen.getByLabelText('Rovo prompt text')).toHaveTextContent('Do not predict whether a ticket will reach Done.');
    fireEvent.click(screen.getByRole('button', { name: 'Copy prompt' }));
    await waitFor(() => expect(writeText).toHaveBeenCalledTimes(1));
    const text = writeText.mock.calls[0]?.[0] as string;
    expect(text).toContain('Sprint C with the Synthetic Board team');
    expect(text).toContain('part-way through the Sprint');
    expect(text).toContain('have not yet reached');
    expect(text).toContain('"Ticket key","Ticket title","Signal category"');
    expect(text).toContain("Ticket title: the ticket's current Jira summary, copied exactly");
    expect(text).not.toMatch(/\{(sprintName|teamName)\}/);
  });
});

type ClipboardCall = { types: string[]; html: string; plain: string };

function readBlob(blob: Blob): Promise<string> {
  return new Promise((resolve) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result));
    reader.readAsText(blob);
  });
}

function stubClipboardItem() {
  class FakeClipboardItem {
    constructor(public readonly data: Record<string, Blob>) {}
  }
  vi.stubGlobal('ClipboardItem', FakeClipboardItem);
}

async function readCall(item: unknown): Promise<ClipboardCall> {
  const data = (item as { data: Record<string, Blob> }).data;
  const html = data['text/html'];
  const plain = data['text/plain'];
  return {
    types: Object.keys(data),
    html: html ? await readBlob(html) : '',
    plain: plain ? await readBlob(plain) : '',
  };
}

const EMAIL_ROWS = [
  [...HEADER, 'Assignee'],
  [...signalRow('TST-1', 'Carryover', { obs: '<script>x</script> & more' }), 'Person Sentinel Delta'],
  [...signalRow('TST-2', 'Cancellation'), 'Person Sentinel Delta'],
];

describe('Copy as email (R22.36 to R22.41)', () => {
  it('is offered only after a file is loaded and says it uses the current selection', async () => {
    render(<DiscussionSignals experimentId="exp-1" />);
    await screen.findByLabelText('Sprint');
    expect(screen.queryByRole('button', { name: 'Copy as email' })).toBeNull();
    fireEvent.change(await screen.findByLabelText('Open CSV file'), { target: { files: [csvFile([HEADER, signalRow('TST-1', 'Carryover')])] } });
    expect(await screen.findByRole('button', { name: 'Copy as email' })).toBeInTheDocument();
    expect(screen.getByText(/uses the signals currently shown/)).toBeInTheDocument();
    expect(screen.getByLabelText('Email subject')).toHaveAttribute('readonly');
    expect(screen.getByLabelText('Email subject')).toHaveValue(
      `Discussion signals — Sprint C — ${new Date().toISOString().slice(0, 10)}`,
    );
  });

  it('writes text/html and text/plain with clipboard.write, from the filtered rows', async () => {
    stubClipboardItem();
    const write = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', { value: { write, writeText: vi.fn() }, configurable: true });
    await open(EMAIL_ROWS);
    await screen.findByText(/^Loaded /);
    fireEvent.change(screen.getByLabelText('Category'), { target: { value: 'Carryover' } });
    fireEvent.click(screen.getByRole('button', { name: 'Copy as email' }));
    await waitFor(() => expect(write).toHaveBeenCalledTimes(1));
    const items = write.mock.calls[0]?.[0] as unknown[];
    expect(items).toHaveLength(1);
    const call = await readCall(items[0]);
    expect(call.types.sort()).toEqual(['text/html', 'text/plain']);
    expect(call.html).toContain('&lt;script&gt;x&lt;/script&gt; &amp; more');
    expect(call.html).not.toContain('<script');
    expect(call.html).toContain('<a href="https://example.atlassian.net/browse/TST-1"');
    expect(call.plain).toContain('Carryover (1)');
    expect(call.plain).not.toContain('TST-2');
    expect(call.html).not.toContain('TST-2');
    for (const out of [call.html, call.plain]) expect(out).not.toContain('Person Sentinel Delta');
    expect(await screen.findByText(/Email copied with formatting/)).toBeInTheDocument();
  });

  it('falls back to writeText(plain) when ClipboardItem is unavailable', async () => {
    vi.stubGlobal('ClipboardItem', undefined);
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', { value: { writeText, write: vi.fn() }, configurable: true });
    await open(EMAIL_ROWS);
    await screen.findByText(/^Loaded /);
    fireEvent.click(screen.getByRole('button', { name: 'Copy as email' }));
    await waitFor(() => expect(writeText).toHaveBeenCalledTimes(1));
    expect(writeText.mock.calls[0]?.[0]).toContain('Carryover (1)');
    expect(await screen.findByText(/Email copied as plain text/)).toBeInTheDocument();
  });

  it('falls back to plain text when the rich write is rejected', async () => {
    stubClipboardItem();
    const write = vi.fn().mockRejectedValue(new Error('denied'));
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', { value: { write, writeText }, configurable: true });
    await open(EMAIL_ROWS);
    await screen.findByText(/^Loaded /);
    fireEvent.click(screen.getByRole('button', { name: 'Copy as email' }));
    await waitFor(() => expect(writeText).toHaveBeenCalledTimes(1));
    expect(await screen.findByText(/Formatting could not be copied/)).toBeInTheDocument();
  });

  it('shows the plain text in a read-only textarea when the clipboard is unavailable', async () => {
    Object.defineProperty(navigator, 'clipboard', { value: undefined, configurable: true });
    await open(EMAIL_ROWS);
    await screen.findByText(/^Loaded /);
    fireEvent.click(screen.getByRole('button', { name: 'Copy as email' }));
    const box = (await screen.findByLabelText('Email text to copy by hand')) as HTMLTextAreaElement;
    expect(box).toHaveAttribute('readonly');
    expect(box.value).toContain('Carryover (1)');
    expect(screen.getByText(/select all the text/)).toBeInTheDocument();
    expect(await screen.findByText(/Copying is not available here/)).toBeInTheDocument();
  });

  it('shows the textarea when every clipboard write fails', async () => {
    stubClipboardItem();
    const fail = vi.fn().mockRejectedValue(new Error('denied'));
    Object.defineProperty(navigator, 'clipboard', { value: { write: fail, writeText: fail }, configurable: true });
    await open(EMAIL_ROWS);
    await screen.findByText(/^Loaded /);
    fireEvent.click(screen.getByRole('button', { name: 'Copy as email' }));
    expect(await screen.findByLabelText('Email text to copy by hand')).toBeInTheDocument();
    expect(await screen.findByText(/Copying failed/)).toBeInTheDocument();
  });

  it('copies the subject with its own button', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true });
    await open(EMAIL_ROWS);
    await screen.findByText(/^Loaded /);
    fireEvent.click(screen.getByRole('button', { name: 'Copy subject' }));
    await waitFor(() => expect(writeText).toHaveBeenCalledTimes(1));
    expect(writeText.mock.calls[0]?.[0]).toMatch(/^Discussion signals — Sprint B — \d{4}-\d{2}-\d{2}$/);
    expect(await screen.findByText('Subject copied.')).toBeInTheDocument();
  });

  it('previews the PLAIN-TEXT version in a read-only textarea', async () => {
    await open(EMAIL_ROWS);
    await screen.findByText(/^Loaded /);
    fireEvent.click(screen.getByRole('button', { name: 'Preview email' }));
    const box = screen.getByLabelText('Email preview (plain text version)') as HTMLTextAreaElement;
    expect(box).toHaveAttribute('readonly');
    expect(box.value).toContain('Factual observation: <script>x</script> & more');
    expect(box.value).not.toContain('&lt;');
    expect(document.body.innerHTML).not.toContain('<script>x');
  });
});

describe('the file never leaves the browser (R22.1 to R22.3)', () => {
  const SENTINEL = 'SENTINEL-COMMENT-TEXT-7731';
  const FILE_NAME = 'SENTINEL-FILE-NAME-5520.csv';

  it('makes no request carrying file data and writes nothing to storage, cookies or logs', async () => {
    const fetchSpy = vi.fn().mockResolvedValue(new Response('{}'));
    vi.stubGlobal('fetch', fetchSpy);
    const setItem = vi.spyOn(Storage.prototype, 'setItem');
    // Replace both stores outright so a write through either object is seen.
    const storeWrites = vi.fn();
    const fakeStore = { setItem: storeWrites, getItem: vi.fn(() => null), removeItem: vi.fn(), clear: vi.fn() };
    vi.stubGlobal('localStorage', fakeStore);
    vi.stubGlobal('sessionStorage', fakeStore);
    const beacon = vi.fn();
    Object.defineProperty(navigator, 'sendBeacon', { value: beacon, configurable: true });
    const consoleSpies = (['log', 'info', 'warn', 'error', 'debug'] as const).map((m) =>
      vi.spyOn(console, m).mockImplementation(() => undefined),
    );
    const idbOpen = vi.fn();
    vi.stubGlobal('indexedDB', { open: idbOpen });

    await open(
      [
        [...HEADER, 'Assignee'],
        [...signalRow('TST-1', 'Carryover', { obs: SENTINEL, e: `evidence ${SENTINEL}` }), 'Person Sentinel Beta'],
      ],
      FILE_NAME,
    );
    expect(await screen.findByText(new RegExp(`^Loaded ${FILE_NAME}`))).toBeInTheDocument();
    expect(screen.getByText(SENTINEL)).toBeInTheDocument();

    // Every call made through the API hook: URL and any body.
    const calls = [api.get, api.post, api.patch, api.request, api.del].flatMap((fn) => fn.mock.calls);
    expect(calls.length).toBeGreaterThan(0);
    const serialised = JSON.stringify(calls);
    for (const secret of [SENTINEL, FILE_NAME, 'Person Sentinel Beta', 'Carryover']) {
      expect(serialised).not.toContain(secret);
    }
    // Only GETs are made.
    for (const fn of [api.post, api.patch, api.request, api.del]) expect(fn).not.toHaveBeenCalled();

    // Direct network paths.
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(beacon).not.toHaveBeenCalled();
    // Storage, cookies, IndexedDB.
    expect(setItem).not.toHaveBeenCalled();
    expect(storeWrites).not.toHaveBeenCalled();
    expect(document.cookie).toBe('');
    expect(idbOpen).not.toHaveBeenCalled();
    // Logs.
    for (const spy of consoleSpies) expect(JSON.stringify(spy.mock.calls)).not.toContain(SENTINEL);
  });

  it('Copy as email, Copy subject and Preview email make no request and write no storage or log', async () => {
    stubClipboardItem();
    const write = vi.fn().mockResolvedValue(undefined);
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', { value: { write, writeText }, configurable: true });
    const fetchSpy = vi.fn().mockResolvedValue(new Response('{}'));
    vi.stubGlobal('fetch', fetchSpy);
    const setItem = vi.spyOn(Storage.prototype, 'setItem');
    const storeWrites = vi.fn();
    const fakeStore = { setItem: storeWrites, getItem: vi.fn(() => null), removeItem: vi.fn(), clear: vi.fn() };
    vi.stubGlobal('localStorage', fakeStore);
    vi.stubGlobal('sessionStorage', fakeStore);
    const beacon = vi.fn();
    Object.defineProperty(navigator, 'sendBeacon', { value: beacon, configurable: true });
    const consoleSpies = (['log', 'info', 'warn', 'error', 'debug'] as const).map((m) =>
      vi.spyOn(console, m).mockImplementation(() => undefined),
    );
    const idbOpen = vi.fn();
    vi.stubGlobal('indexedDB', { open: idbOpen });

    await open([HEADER, signalRow('TST-1', 'Carryover', { obs: SENTINEL })], FILE_NAME);
    await screen.findByText(SENTINEL);
    const getCallsBefore = api.get.mock.calls.length;
    fireEvent.click(screen.getByRole('button', { name: 'Preview email' }));
    fireEvent.click(screen.getByRole('button', { name: 'Copy subject' }));
    fireEvent.click(screen.getByRole('button', { name: 'Copy as email' }));
    await waitFor(() => expect(write).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(writeText).toHaveBeenCalledTimes(1));

    // Only the clipboard received the text; no further API call was made.
    expect(api.get.mock.calls.length).toBe(getCallsBefore);
    const calls = [api.get, api.post, api.patch, api.request, api.del].flatMap((fn) => fn.mock.calls);
    expect(JSON.stringify(calls)).not.toContain(SENTINEL);
    for (const fn of [api.post, api.patch, api.request, api.del]) expect(fn).not.toHaveBeenCalled();
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(beacon).not.toHaveBeenCalled();
    expect(setItem).not.toHaveBeenCalled();
    expect(storeWrites).not.toHaveBeenCalled();
    expect(document.cookie).toBe('');
    expect(idbOpen).not.toHaveBeenCalled();
    for (const spy of consoleSpies) expect(JSON.stringify(spy.mock.calls)).not.toContain(SENTINEL);
  });

  it('holds nothing after Clear', async () => {
    await open([HEADER, signalRow('TST-1', 'Carryover', { obs: SENTINEL })], FILE_NAME);
    await screen.findByText(SENTINEL);
    fireEvent.click(screen.getByRole('button', { name: 'Clear' }));
    expect(document.body.textContent).not.toContain(SENTINEL);
    expect(document.body.textContent).not.toContain(FILE_NAME);
  });
});

describe('ExperimentNav', () => {
  it('lists the four pages, marks the current one and links the others', () => {
    render(<ExperimentNav experimentId="exp-1" current="signals" />);
    const nav = screen.getByRole('navigation', { name: 'Experiment sections' });
    expect(within(nav).getByText('Discussion signals')).toHaveAttribute('aria-current', 'page');
    expect(within(nav).getByRole('link', { name: 'Setup' })).toHaveAttribute(
      'href',
      '/admin/diagnostics/experiments/exp-1',
    );
    expect(within(nav).getByRole('link', { name: 'Comparison' })).toHaveAttribute(
      'href',
      '/admin/diagnostics/experiments/exp-1/comparison',
    );
    expect(within(nav).getByRole('link', { name: 'Coverage' })).toHaveAttribute(
      'href',
      '/admin/diagnostics/experiments/exp-1/coverage',
    );
    expect(within(nav).queryByRole('link', { name: 'Discussion signals' })).toBeNull();
  });

  it('links Discussion signals from the other pages', () => {
    render(<ExperimentNav experimentId="exp-1" current="setup" />);
    expect(screen.getByRole('link', { name: 'Discussion signals' })).toHaveAttribute(
      'href',
      '/admin/diagnostics/experiments/exp-1/signals',
    );
    expect(screen.getByText('Setup')).toHaveAttribute('aria-current', 'page');
  });
});

describe('route page', () => {
  it('is a plain not-found with the experiments flag off', async () => {
    api.experimentsEnabled.mockReturnValue(false);
    const page = await import('@/app/admin/diagnostics/experiments/[experimentId]/signals/page');
    await expect(
      Promise.resolve().then(() => page.default({ params: Promise.resolve({ experimentId: 'e' }) })),
    ).rejects.toThrow('NEXT_NOT_FOUND');
  });

  it('renders the breadcrumb, nav and page with the flag on', async () => {
    const page = await import('@/app/admin/diagnostics/experiments/[experimentId]/signals/page');
    const element = await page.default({ params: Promise.resolve({ experimentId: 'exp-1' }) });
    render(element);
    expect(screen.getByRole('navigation', { name: 'Breadcrumb' })).toBeInTheDocument();
    expect(screen.getByRole('navigation', { name: 'Experiment sections' })).toBeInTheDocument();
    expect(await screen.findByLabelText('Sprint')).toBeInTheDocument();
  });
});

describe('retro point Snapshot (R23)', () => {
  it('prefers the retro-point Snapshot, shows when it was measured and adds the as-of line to the prompt', async () => {
    const list = {
      gapsAvailable: true,
      snapshots: [
        { id: 'snap-2b', iterationId: 'it-2', iterationName: 'Sprint B', revision: 2, asOf: '2030-01-20T10:00:00.000Z', asOfMode: 'completion', timezone: 'Africa/Johannesburg' },
        { id: 'snap-2r', iterationId: 'it-2', iterationName: 'Sprint B', revision: 1, asOf: '2030-01-17T09:00:00.000Z', asOfMode: 'retro_point', timezone: 'Africa/Johannesburg' },
      ],
    };
    installApi({
      '/api/diagnostics/connection-scopes/scope-1/snapshots': { status: 200, data: list },
      '/api/diagnostics/snapshots/snap-2r': { status: 200, data: { ...SNAPSHOT, id: 'snap-2r' } },
    });
    render(<DiscussionSignals experimentId="exp-1" />);
    fireEvent.change(await screen.findByLabelText('Sprint'), { target: { value: 'it-2' } });
    expect(await screen.findByText('Measured Thu 17 Jan 2030 11:00 (Africa/Johannesburg)')).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Open the snapshot' })).toHaveAttribute('href', '/admin/diagnostics/snapshots/snap-2r');
    await waitFor(() =>
      expect(screen.getByLabelText('Rovo prompt text')).toHaveTextContent(
        'Use the state of the tickets as at Thu 17 Jan 2030 11:00 (Africa/Johannesburg) (business time) and ignore later changes.',
      ),
    );
  });
});

// ---------------------------------------------------------------------------
// Ticket titles (R24) and the retrospective summary file (R25)
// ---------------------------------------------------------------------------

const TITLE_HEADER = [
  'Ticket key',
  'Ticket title',
  'Signal category',
  'Factual observation',
  'Discussion question',
  'Evidence fields or values',
  'Uncertainty or data gap',
];
const titledRow = (key: string, title: string, category: string) => [
  key,
  title,
  category,
  `Observation for ${key}`,
  `Question for ${key}?`,
  `Evidence for ${key}`,
  `Gap for ${key}`,
];
const SUMMARY_HEADER = [...SUMMARY_COLUMNS];
const point = (n: number, evidence = `Evidence ${n}`) => [`Signal ${n}`, evidence, `Question ${n}?`];

describe('ticket titles (R24)', () => {
  it('shows the title as the link text, with the key as tooltip and in the screen-reader text', async () => {
    await open([TITLE_HEADER, titledRow('TST-1', 'Synthetic title one', 'Carryover')]);
    const table = await screen.findByRole('table', { name: /Carryover/ });
    const link = within(table).getByRole('link', { name: spaceless('Synthetic title one (TST-1), opens Jira in a new tab') });
    expect(link).toHaveAttribute('href', 'https://example.atlassian.net/browse/TST-1');
    expect(link).toHaveAttribute('title', 'TST-1');
    expect(link).toHaveAttribute('target', '_blank');
    expect(link).toHaveAttribute('rel', 'noopener noreferrer');
    expect(link.firstChild?.textContent).toBe('Synthetic title one');
    expect(link.querySelector('.sr-only')).toHaveTextContent('(TST-1), opens Jira in a new tab');
    expect(link).toHaveClass('diag-signals__title-link');
    // The key is not visible text of its own.
    expect(within(table).queryByText('TST-1')).toBeNull();
    // The other links are still keyed by the key and named by the title.
    expect(within(table).getByRole('link', { name: spaceless('Timeline for Synthetic title one (opens in a new tab)') })).toHaveAttribute(
      'href',
      '/admin/diagnostics/snapshots/snap-2b#item-10001',
    );
    expect(within(table).getByRole('link', { name: spaceless('Measure for Synthetic title one (opens in a new tab)') })).toBeInTheDocument();
    expect(within(table).getByRole('link', { name: spaceless('Prepare for Synthetic title one (opens in a new tab)') })).toBeInTheDocument();
    expect(screen.queryByText(/Columns ignored/)).toBeNull();
  });

  it('falls back to the key when the title is blank or the column is missing', async () => {
    await open([TITLE_HEADER, titledRow('TST-1', '', 'Carryover'), titledRow('TST-2', 'Synthetic title two', 'Carryover')]);
    const table = await screen.findByRole('table', { name: /Carryover/ });
    const keyLink = within(table).getByRole('link', { name: spaceless('TST-1 (opens Jira in a new tab)') });
    expect(keyLink).not.toHaveAttribute('title');
    expect(keyLink).not.toHaveClass('diag-signals__title-link');
    expect(within(table).getByRole('link', { name: /^Synthetic title two\s*\(TST-2\)/ })).toBeInTheDocument();
  });

  it('shows a title as plain text with the usual notes when the key is invalid or no Jira site is known', async () => {
    await open([TITLE_HEADER, titledRow('not a key', 'Synthetic title bad', 'Carryover')]);
    const table = await screen.findByRole('table', { name: /Carryover/ });
    expect(within(table).getByText('Synthetic title bad')).toBeInTheDocument();
    expect(within(table).getByText('Not a valid ticket key, so no links are offered.')).toBeInTheDocument();
    expect(within(table).queryByRole('link')).toBeNull();
  });

  it('shows a title without links for a Sprint with no snapshot', async () => {
    await open([TITLE_HEADER, titledRow('TST-1', 'Synthetic title one', 'Carryover')], undefined, 'Sprint C');
    const table = await screen.findByRole('table', { name: /Carryover/ });
    expect(within(table).getByText('Synthetic title one')).toBeInTheDocument();
    expect(within(table).queryByRole('link')).toBeNull();
    expect(within(table).getByText(/No snapshot data for this Sprint/)).toBeInTheDocument();
  });

  it('finds a signal by its title in the text search', async () => {
    await open([TITLE_HEADER, titledRow('TST-1', 'Alpha title', 'Carryover'), titledRow('TST-2', 'Beta title', 'Carryover')]);
    await screen.findByText(/^Loaded /);
    fireEvent.change(screen.getByLabelText('Search signals'), { target: { value: 'beta title' } });
    const table = screen.getByRole('table', { name: /Carryover: 1 signal/ });
    expect(within(table).getByText('Beta title')).toBeInTheDocument();
  });

  it('puts the title, as escaped link text, in the email and falls back to the key without one', async () => {
    stubClipboardItem();
    const write = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', { value: { write, writeText: vi.fn() }, configurable: true });
    await open([
      TITLE_HEADER,
      titledRow('TST-1', 'Title <b>& "quoted"', 'Carryover'),
      titledRow('TST-2', '', 'Carryover'),
    ]);
    await screen.findByText(/^Loaded /);
    fireEvent.click(screen.getByRole('button', { name: 'Copy as email' }));
    await waitFor(() => expect(write).toHaveBeenCalledTimes(1));
    const call = await readCall((write.mock.calls[0]?.[0] as unknown[])[0]);
    expect(call.html).toContain('style="color:#0b57d0;">Title &lt;b&gt;&amp; &quot;quoted&quot;</a>');
    expect(call.html).not.toContain('<b>');
    expect(call.html).toContain('>TST-2</a>');
    expect(call.plain).toContain('Ticket: Title <b>& "quoted" (https://example.atlassian.net/browse/TST-1)');
    expect(call.plain).toContain('Ticket: TST-2 (https://example.atlassian.net/browse/TST-2)');
  });
});

describe('retrospective summary file (R25)', () => {
  const SUMMARY_RECORDS = [
    [...SUMMARY_HEADER, ''],
    [...point(1, 'TST-1 (finished late) and TST-9 (not in data) were closed after cut-off'), ''],
    [...point(2), ''],
  ];

  it('loads a three-column file with an empty fourth column and announces it', async () => {
    await open(SUMMARY_RECORDS, 'Synthetic summary.csv');
    const status = await screen.findByText(/^Loaded Synthetic summary\.csv/);
    expect(status).toHaveTextContent('Loaded Synthetic summary.csv: 2 discussion points. Not saved. Reloading clears it.');
    await waitFor(() => expect(document.activeElement).toBe(status));
    expect(status.closest('[role="status"]')).toHaveAttribute('aria-live', 'polite');
    expect(screen.queryByText(/Columns ignored/)).toBeNull();
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('shows one Discussion points table with a caption, scoped headers and a scroll region', async () => {
    await open(SUMMARY_RECORDS);
    const table = await screen.findByRole('table', { name: /Discussion points/ });
    expect(screen.getAllByRole('table')).toHaveLength(1);
    expect(within(table).getAllByRole('columnheader').map((h) => [h.textContent, h.getAttribute('scope')])).toEqual([
      ['Signal', 'col'],
      ['Evidence', 'col'],
      ['Question for the team', 'col'],
    ]);
    expect(table.querySelector('caption')).toHaveTextContent('Discussion points: 2 points');
    expect(within(table).getByText('Signal 2')).toBeInTheDocument();
    expect(within(table).getByText('Question 2?')).toBeInTheDocument();
    const region = table.closest('[role="region"]');
    expect(region).toHaveAttribute('tabindex', '0');
    expect(region).toHaveAccessibleName('Discussion points');
    expect(screen.getByRole('heading', { level: 3, name: 'Discussion points' })).toBeInTheDocument();
  });

  it('has no category grouping, category filter or Start retro button, even with the retro flag on', async () => {
    vi.stubEnv('NEXT_PUBLIC_RETRO_ENABLED', 'true');
    await open(SUMMARY_RECORDS);
    await screen.findByText(/^Loaded /);
    expect(screen.queryByLabelText('Category')).toBeNull();
    expect(screen.queryAllByRole('heading', { level: 4 })).toHaveLength(0);
    expect(screen.queryByRole('button', { name: 'Start retro from these signals' })).toBeNull();
    expect(screen.queryByText(/one column per category/)).toBeNull();
    vi.unstubAllEnvs();
  });

  it('links Evidence keys with the Jira link and the screen-reader text', async () => {
    await open([SUMMARY_HEADER, ['Sig', 'TST-1 (finished late) then TST-9 and lower-1', 'Question?']]);
    const table = await screen.findByRole('table', { name: /Discussion points/ });
    const first = within(table).getByRole('link', { name: spaceless('TST-1 (opens Jira in a new tab)') });
    expect(first).toHaveAttribute('href', 'https://example.atlassian.net/browse/TST-1');
    expect(first).toHaveAttribute('target', '_blank');
    expect(first).toHaveAttribute('rel', 'noopener noreferrer');
    expect(within(table).getByRole('link', { name: spaceless('TST-9 (opens Jira in a new tab)') })).toHaveAttribute(
      'href',
      'https://example.atlassian.net/browse/TST-9',
    );
    expect(within(table).getAllByRole('link')).toHaveLength(2);
    const cell = first.closest('td') as HTMLElement;
    expect(cell.textContent).toBe('TST-1 (opens Jira in a new tab) (finished late) then TST-9 (opens Jira in a new tab) and lower-1');
  });

  it('leaves keys as plain text when no Jira origin is available', async () => {
    await open([SUMMARY_HEADER, ['Sig', 'TST-1 closed late', 'Question?']], undefined, 'Sprint C');
    const table = await screen.findByRole('table', { name: /Discussion points/ });
    expect(within(table).getByText('TST-1 closed late')).toBeInTheDocument();
    expect(within(table).queryByRole('link')).toBeNull();
  });

  it('renders markup and formula-leading text as plain text', async () => {
    await open([SUMMARY_HEADER, ['=SUM(1)', '<img src=x alt="bad"> <b>x</b>', '@q']]);
    const table = await screen.findByRole('table', { name: /Discussion points/ });
    expect(within(table).getByText('=SUM(1)')).toBeInTheDocument();
    expect(within(table).getByText('<img src=x alt="bad"> <b>x</b>')).toBeInTheDocument();
    expect(within(table).getByText('@q')).toBeInTheDocument();
    expect(table.querySelector('img, b')).toBeNull();
  });

  it('filters by text, says when nothing matches, and Clear removes the points', async () => {
    await open(SUMMARY_RECORDS);
    await screen.findByText(/^Loaded /);
    fireEvent.change(screen.getByLabelText('Search discussion points'), { target: { value: 'question 2' } });
    expect(screen.getByText('Showing 1 of 2 discussion points.')).toBeInTheDocument();
    expect(screen.queryByText('Signal 1')).toBeNull();
    fireEvent.change(screen.getByLabelText('Search discussion points'), { target: { value: 'nothing like this' } });
    expect(screen.getByText('No discussion points match the search.')).toBeInTheDocument();
    expect(screen.queryByRole('table')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Clear' }));
    expect(screen.queryByText(/^Loaded /)).toBeNull();
    expect(document.activeElement).toBe(screen.getByLabelText('Open CSV file'));
  });

  it('says so for a header-only summary file', async () => {
    await open([SUMMARY_HEADER]);
    expect(await screen.findByText(/^Loaded Signals\.csv: 0 discussion points\./)).toBeInTheDocument();
    expect(screen.getByText('The file has a header row and no discussion points.')).toBeInTheDocument();
  });

  it('names the missing columns of both formats for a file that is neither', async () => {
    await open([['Foo', 'Bar'], ['a', 'b']]);
    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent('"Question for the team"');
    expect(alert).toHaveTextContent('"Ticket key"');
    expect(screen.queryByRole('table')).toBeNull();
  });

  it('refuses more than 200 data rows', async () => {
    await open([SUMMARY_HEADER, ...Array.from({ length: 201 }, (_, i) => point(i))]);
    expect(await screen.findByRole('alert')).toHaveTextContent('more than 200 data rows');
    expect(screen.queryByRole('table')).toBeNull();
  });

  it('replaces a loaded ticket file when a summary file is opened, and the reverse', async () => {
    await open([HEADER, signalRow('TST-1', 'Carryover')]);
    await screen.findByText(/signals? across/);
    fireEvent.change(screen.getByLabelText('Open CSV file'), { target: { files: [csvFile(SUMMARY_RECORDS)] } });
    await screen.findByText(/discussion points\. Not saved/);
    expect(screen.queryByText('Observation for TST-1')).toBeNull();
    fireEvent.change(screen.getByLabelText('Open CSV file'), { target: { files: [csvFile([HEADER, signalRow('TST-1', 'Carryover')])] } });
    await screen.findByText(/signals? across/);
    expect(screen.queryByText('Signal 2')).toBeNull();
  });

  describe('Copy as email', () => {
    it('offers the summary subject, copies html and plain text, and respects the search', async () => {
      stubClipboardItem();
      const write = vi.fn().mockResolvedValue(undefined);
      const writeText = vi.fn().mockResolvedValue(undefined);
      Object.defineProperty(navigator, 'clipboard', { value: { write, writeText }, configurable: true });
      await open([
        SUMMARY_HEADER,
        ['Signal <one>', 'TST-1 & more', 'Question one?'],
        ['Signal two', 'Evidence two', 'Question two?'],
      ]);
      await screen.findByText(/^Loaded /);
      const date = new Date().toISOString().slice(0, 10);
      expect(screen.getByLabelText('Email subject')).toHaveValue(`Retrospective discussion points — Sprint B — ${date}`);
      expect(screen.getByText(/uses the discussion points currently shown/)).toBeInTheDocument();
      fireEvent.change(screen.getByLabelText('Search discussion points'), { target: { value: 'signal <one' } });
      fireEvent.click(screen.getByRole('button', { name: 'Copy subject' }));
      await waitFor(() => expect(writeText).toHaveBeenCalledTimes(1));
      expect(writeText.mock.calls[0]?.[0]).toBe(`Retrospective discussion points — Sprint B — ${date}`);
      fireEvent.click(screen.getByRole('button', { name: 'Copy as email' }));
      await waitFor(() => expect(write).toHaveBeenCalledTimes(1));
      const call = await readCall((write.mock.calls[0]?.[0] as unknown[])[0]);
      expect(call.types.sort()).toEqual(['text/html', 'text/plain']);
      expect(call.html).toContain('Signal &lt;one&gt;');
      expect(call.html).toContain('<a href="https://example.atlassian.net/browse/TST-1"');
      expect(call.html).toContain('&amp; more');
      expect(call.html).not.toContain('Signal two');
      expect(call.plain).toContain('Signal: Signal <one>');
      expect(call.plain).toContain('Question for the team: Question one?');
      expect(call.plain).not.toContain('Signal two');
      expect(call.plain).toContain('These are factual prompts for discussion, not conclusions; generated from Jira data.');
      expect(await screen.findByText(/Email copied with formatting/)).toBeInTheDocument();
    });

    it('previews the plain text and uses the same clipboard fallbacks', async () => {
      await open(SUMMARY_RECORDS);
      await screen.findByText(/^Loaded /);
      fireEvent.click(screen.getByRole('button', { name: 'Preview email' }));
      const box = screen.getByLabelText('Email preview (plain text version)') as HTMLTextAreaElement;
      expect(box.value).toContain('Signal: Signal 1');
      expect(box.value).not.toContain('<a ');
      // No clipboard at all: the text appears for copying by hand.
      Object.defineProperty(navigator, 'clipboard', { value: undefined, configurable: true });
      fireEvent.click(screen.getByRole('button', { name: 'Copy as email' }));
      expect(((await screen.findByLabelText('Email text to copy by hand')) as HTMLTextAreaElement).value).toContain(
        'Question for the team: Question 1?',
      );
      // writeText fallback when ClipboardItem is unavailable.
      vi.stubGlobal('ClipboardItem', undefined);
      const writeText = vi.fn().mockResolvedValue(undefined);
      Object.defineProperty(navigator, 'clipboard', { value: { writeText, write: vi.fn() }, configurable: true });
      fireEvent.click(screen.getByRole('button', { name: 'Copy as email' }));
      await waitFor(() => expect(writeText).toHaveBeenCalledTimes(1));
      expect(await screen.findByText(/Email copied as plain text/)).toBeInTheDocument();
    });
  });
});

describe('summary, titles and linked keys never leave the browser (R22.1 to R22.3, R24, R25)', () => {
  const SENTINEL = 'SENTINEL-SUMMARY-TEXT-4419';
  const TITLE_SENTINEL = 'SENTINEL-TITLE-TEXT-8802';
  const FILE_NAME = 'SENTINEL-SUMMARY-FILE-3307.csv';

  function watchEverything() {
    const fetchSpy = vi.fn().mockResolvedValue(new Response('{}'));
    vi.stubGlobal('fetch', fetchSpy);
    const setItem = vi.spyOn(Storage.prototype, 'setItem');
    const storeWrites = vi.fn();
    const fakeStore = { setItem: storeWrites, getItem: vi.fn(() => null), removeItem: vi.fn(), clear: vi.fn() };
    vi.stubGlobal('localStorage', fakeStore);
    vi.stubGlobal('sessionStorage', fakeStore);
    const beacon = vi.fn();
    Object.defineProperty(navigator, 'sendBeacon', { value: beacon, configurable: true });
    const consoleSpies = (['log', 'info', 'warn', 'error', 'debug'] as const).map((m) =>
      vi.spyOn(console, m).mockImplementation(() => undefined),
    );
    const idbOpen = vi.fn();
    vi.stubGlobal('indexedDB', { open: idbOpen });
    return (secrets: string[]) => {
      const calls = [api.get, api.post, api.patch, api.request, api.del].flatMap((fn) => fn.mock.calls);
      const serialised = JSON.stringify(calls);
      for (const secret of secrets) expect(serialised).not.toContain(secret);
      for (const fn of [api.post, api.patch, api.request, api.del]) expect(fn).not.toHaveBeenCalled();
      expect(fetchSpy).not.toHaveBeenCalled();
      expect(beacon).not.toHaveBeenCalled();
      expect(setItem).not.toHaveBeenCalled();
      expect(storeWrites).not.toHaveBeenCalled();
      expect(document.cookie).toBe('');
      expect(idbOpen).not.toHaveBeenCalled();
      for (const spy of consoleSpies) {
        for (const secret of secrets) expect(JSON.stringify(spy.mock.calls)).not.toContain(secret);
      }
    };
  }

  it('loading a summary file, linked keys, search, subject, preview and Copy as email make no request, storage write or log', async () => {
    stubClipboardItem();
    const write = vi.fn().mockResolvedValue(undefined);
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', { value: { write, writeText }, configurable: true });
    const verify = watchEverything();
    await open([SUMMARY_HEADER, [`Signal ${SENTINEL}`, `TST-1 evidence ${SENTINEL}`, `Question ${SENTINEL}?`]], FILE_NAME);
    expect(await screen.findByText(new RegExp(`^Loaded ${FILE_NAME}`))).toBeInTheDocument();
    expect(screen.getByRole('link', { name: spaceless('TST-1 (opens Jira in a new tab)') })).toBeInTheDocument();
    fireEvent.change(screen.getByLabelText('Search discussion points'), { target: { value: SENTINEL.toLowerCase() } });
    const getCallsBefore = api.get.mock.calls.length;
    fireEvent.click(screen.getByRole('button', { name: 'Preview email' }));
    fireEvent.click(screen.getByRole('button', { name: 'Copy subject' }));
    fireEvent.click(screen.getByRole('button', { name: 'Copy as email' }));
    await waitFor(() => expect(write).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(writeText).toHaveBeenCalledTimes(1));
    expect(api.get.mock.calls.length).toBe(getCallsBefore);
    verify([SENTINEL, FILE_NAME, 'Signal', 'Question']);
  });

  it('loading a titled file, Copy as email and linked titles make no request, storage write or log', async () => {
    stubClipboardItem();
    const write = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', { value: { write, writeText: vi.fn() }, configurable: true });
    const verify = watchEverything();
    await open([TITLE_HEADER, titledRow('TST-1', TITLE_SENTINEL, 'Carryover')], FILE_NAME);
    expect(await screen.findByRole('link', { name: new RegExp(`^${TITLE_SENTINEL}\\s*\\(TST-1\\)`) })).toBeInTheDocument();
    const getCallsBefore = api.get.mock.calls.length;
    fireEvent.click(screen.getByRole('button', { name: 'Preview email' }));
    fireEvent.click(screen.getByRole('button', { name: 'Copy as email' }));
    await waitFor(() => expect(write).toHaveBeenCalledTimes(1));
    expect(api.get.mock.calls.length).toBe(getCallsBefore);
    verify([TITLE_SENTINEL, FILE_NAME]);
  });

  it('holds nothing after Clear', async () => {
    await open([SUMMARY_HEADER, [`Signal ${SENTINEL}`, 'e', 'q']], FILE_NAME);
    await screen.findByText(`Signal ${SENTINEL}`);
    fireEvent.click(screen.getByRole('button', { name: 'Clear' }));
    expect(document.body.textContent).not.toContain(SENTINEL);
    expect(document.body.textContent).not.toContain(FILE_NAME);
  });
});

describe('Copy discussion points (R25)', () => {
  const RECORDS = [
    SUMMARY_HEADER,
    ['Scope added mid-sprint', 'TST-1 and TST-2 were added after the start', 'What led to the additions?'],
    ['Carryover', 'TST-3 rolled over from the previous Sprint', 'Which items rolled over, and why?'],
  ];

  it('is offered only for a summary file, not for a signals file', async () => {
    await open([HEADER, signalRow('TST-1', 'Carryover')]);
    await screen.findByText(/^Loaded /);
    expect(screen.queryByRole('button', { name: 'Copy discussion points' })).toBeNull();
  });

  it('copies one "Signal: Question" line per point, without the evidence, and says how many', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true });
    await open(RECORDS);
    await screen.findByText(/^Loaded /);
    fireEvent.click(screen.getByRole('button', { name: 'Copy discussion points' }));
    await waitFor(() => expect(writeText).toHaveBeenCalledTimes(1));
    expect(writeText.mock.calls[0]?.[0]).toBe(
      'Scope added mid-sprint: What led to the additions?\nCarryover: Which items rolled over, and why?',
    );
    expect(writeText.mock.calls[0]?.[0]).not.toContain('TST-1');
    expect(await screen.findByText('2 discussion points copied, one per line.')).toBeInTheDocument();
  });

  it('copies only the points the search currently shows', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true });
    await open(RECORDS);
    await screen.findByText(/^Loaded /);
    fireEvent.change(screen.getByLabelText('Search discussion points'), { target: { value: 'carryover' } });
    fireEvent.click(screen.getByRole('button', { name: 'Copy discussion points' }));
    await waitFor(() => expect(writeText).toHaveBeenCalledTimes(1));
    expect(writeText.mock.calls[0]?.[0]).toBe('Carryover: Which items rolled over, and why?');
    expect(await screen.findByText('1 discussion point copied, one per line.')).toBeInTheDocument();
  });

  it('copies lane titles: the signal names only, as many as a retro has lanes', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true });
    await open(RECORDS);
    await screen.findByText(/^Loaded /);
    fireEvent.click(screen.getByRole('button', { name: 'Copy as lane titles' }));
    await waitFor(() => expect(writeText).toHaveBeenCalledTimes(1));
    expect(writeText.mock.calls[0]?.[0]).toBe('Scope added mid-sprint\nCarryover');
    expect(await screen.findByText('2 lane titles copied, one per line.')).toBeInTheDocument();
  });

  it('says so when there is nothing to copy', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true });
    await open(RECORDS);
    await screen.findByText(/^Loaded /);
    fireEvent.change(screen.getByLabelText('Search discussion points'), { target: { value: 'nothing matches this' } });
    fireEvent.click(screen.getByRole('button', { name: 'Copy discussion points' }));
    expect(await screen.findByText('There are no discussion points to copy.')).toBeInTheDocument();
    expect(writeText).not.toHaveBeenCalled();
  });

  it('shows the lines in a read-only box when the clipboard refuses', async () => {
    Object.defineProperty(navigator, 'clipboard', {
      value: { writeText: vi.fn().mockRejectedValue(new Error('denied')) },
      configurable: true,
    });
    await open(RECORDS);
    await screen.findByText(/^Loaded /);
    fireEvent.click(screen.getByRole('button', { name: 'Copy discussion points' }));
    const box = (await screen.findByLabelText('Discussion points to copy by hand')) as HTMLTextAreaElement;
    expect(box).toHaveAttribute('readonly');
    expect(box.value).toContain('Carryover: Which items rolled over, and why?');
    expect(await screen.findByText(/Copying failed/)).toBeInTheDocument();
  });

  it('copying makes no request and writes no storage or log', async () => {
    const SECRET = 'SENTINEL-POINTS-TEXT-5521';
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true });
    const fetchSpy = vi.fn().mockResolvedValue(new Response('{}'));
    vi.stubGlobal('fetch', fetchSpy);
    const setItem = vi.spyOn(Storage.prototype, 'setItem');
    const logSpies = (['log', 'info', 'warn', 'error', 'debug'] as const).map((m) =>
      vi.spyOn(console, m).mockImplementation(() => undefined),
    );
    await open([SUMMARY_HEADER, [`Signal ${SECRET}`, 'evidence', `Question ${SECRET}?`]]);
    await screen.findByText(/^Loaded /);
    const getCallsBefore = api.get.mock.calls.length;
    fireEvent.click(screen.getByRole('button', { name: 'Copy discussion points' }));
    await waitFor(() => expect(writeText).toHaveBeenCalledTimes(1));
    expect(api.get.mock.calls.length).toBe(getCallsBefore);
    for (const fn of [api.post, api.patch, api.request, api.del]) expect(fn).not.toHaveBeenCalled();
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(setItem).not.toHaveBeenCalled();
    for (const spy of logSpies) expect(JSON.stringify(spy.mock.calls)).not.toContain(SECRET);
  });
});
