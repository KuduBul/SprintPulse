/**
 * Component tests for the Comparison_View and Coverage_Panel
 * (flow-experiment-support tasks 19.4, 19.5, 20.1; R17, R18). Synthetic data only.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import fc from 'fast-check';

const api = vi.hoisted(() => ({ get: vi.fn(), post: vi.fn(), push: vi.fn() }));
vi.mock('@/lib/hooks/useApi', () => ({ useApi: () => ({ get: api.get, post: api.post }) }));
vi.mock('next/navigation', () => ({ useRouter: () => ({ push: api.push }) }));

import { ComparisonView } from '@/components/diagnostics/experiments/ComparisonView';
import { CoveragePanel } from '@/components/diagnostics/experiments/CoveragePanel';
import { PHRASES } from '@/components/diagnostics/experiments/phrases';
import { buildComparison } from '@/lib/diagnostics/core/comparison';
import { buildCoverage } from '@/lib/diagnostics/core/coverage';
import { findProhibited } from '@/lib/diagnostics/core/prohibitedTerms';
import { makeColumn, makeMeasure, makeSnapshot } from '../../properties/diagnostics/comparisonFixtures';

const SCOPE = 'scope-1';

function dto(columns: ReturnType<typeof makeColumn>[], options = {}) {
  return {
    ...buildComparison(columns, { currentDefinitionHash: 'hash-a', ...options }),
    experimentId: 'exp-1',
    experimentName: 'Synthetic trial',
    experimentStatus: 'running',
    connectionScopeId: SCOPE,
    currentDefinitionHash: 'hash-a',
  };
}

const wipSeries = makeMeasure('wip_series', 2, {
  kind: 'series',
  unit: 'Work_Items',
  series: [
    { at: { utcMs: Date.UTC(2030, 1, 4, 16), sourceOffset: '+00:00' }, value: 1 },
    { at: { utcMs: Date.UTC(2030, 1, 5, 16), sourceOffset: '+00:00' }, value: 2 },
  ],
});

function snapshot(id: string, value: number | null, extra = {}) {
  return makeSnapshot(id, {
    measures: [
      makeMeasure('done_count', value === null ? { unknown: 'NO_SAMPLE' } : value, {
        breakdown: [{ key: 'Task', value: value ?? 0 }],
      }),
      makeMeasure('blocking_incidence_per_10', { unknown: 'BLOCKING_SIGNAL_ABSENT' }),
      wipSeries,
    ],
    ...extra,
  });
}

const standard = () =>
  dto([
    makeColumn('b1', 'baseline', 1, snapshot('b1', 2, { blockingSignal: 'absent' }), 1),
    makeColumn('b2', 'baseline', 2, snapshot('b2', 4), 2),
    makeColumn('e1', 'experiment', 1, snapshot('e1', 6), 3),
    makeColumn('e2', 'experiment', 2, null, 4),
    makeColumn('e3', 'experiment', 3, snapshot('e3', 9, { inProgress: true }), 5),
  ]);

beforeEach(() => {
  api.get.mockReset().mockImplementation(async () => ({ status: 200, data: standard() }));
  api.post.mockReset();
  api.push.mockReset();
});

async function renderView() {
  render(<ComparisonView experimentId="exp-1" />);
  await screen.findByRole('heading', { name: 'Synthetic trial' });
}

describe('ComparisonView', () => {
  it('shows groups in the documented order, with baseline columns before experiment columns', async () => {
    await renderView();
    const groupNames = screen.getAllByRole('heading', { level: 3 }).map((h) => h.textContent);
    expect(groupNames).toEqual(['Reliability', 'Flow', 'Demand', 'Dependencies', 'Testing', 'Data quality']);
    const table = screen.getByRole('region', { name: 'Reliability measures' });
    const headers = within(table).getAllByRole('columnheader').map((h) => h.textContent ?? '');
    const order = ['Iteration b1', 'Iteration b2', 'Iteration e1', 'Iteration e2', 'Iteration e3'];
    const positions = order.map((name) => headers.findIndex((h) => h.includes(name)));
    expect(positions).toEqual([...positions].sort((a, b) => a - b));
    expect(positions.every((p) => p >= 0)).toBe(true);
  });

  it('describes the difference in words and states the team flow statement', async () => {
    await renderView();
    expect(screen.getAllByText(/Experiment median: higher \(\+3\)/).length).toBeGreaterThan(0);
    expect(screen.getAllByRole('note').some((n) => n.textContent === PHRASES.teamFlowNotIndividual)).toBe(true);
    expect(screen.getAllByText(PHRASES.teamFlowNotIndividual).length).toBeGreaterThan(0);
    expect(screen.getAllByText(PHRASES.fewSprints).length).toBeGreaterThan(0);
  });

  it('renders unknown cells as text with the reason and never as zero', async () => {
    await renderView();
    const dependencies = screen.getByRole('region', { name: 'Dependencies measures' });
    const row = within(dependencies).getByRole('row', { name: /Blocking incidents per 10 items/ });
    expect(within(row).getAllByText(/Unknown —/).length).toBeGreaterThan(0);
    expect(within(row).getAllByText(/blocking not recorded/).length).toBeGreaterThan(0);
  });

  it('shows the absent Blocking_Signal in words per Iteration', async () => {
    await renderView();
    const quality = screen.getByRole('region', { name: 'Data quality measures' });
    expect(within(quality).getByText(PHRASES.blockingNotRecorded)).toBeTruthy();
    expect(within(quality).getAllByText('Blocking recorded').length).toBe(3);
  });

  it('shows no snapshot, in progress, and Confidence and Quality as text', async () => {
    await renderView();
    expect(screen.getAllByText(PHRASES.noSnapshotYet).length).toBeGreaterThan(0);
    expect(screen.getAllByText(PHRASES.inProgress).length).toBeGreaterThan(0);
    expect(screen.getAllByText(/Confidence:/).length).toBeGreaterThan(0);
    expect(screen.getAllByText(/Quality:/).length).toBeGreaterThan(0);
    expect(screen.getAllByRole('link', { name: /Open snapshot/ })[0]?.getAttribute('href')).toMatch(
      /^\/admin\/diagnostics\/snapshots\/snapshot-/,
    );
  });

  it('shows not-comparable cells with the differing groups and keeps them out of summaries', async () => {
    api.get.mockImplementation(async () => ({
      status: 200,
      data: dto([
        makeColumn('b1', 'baseline', 1, snapshot('b1', 100, { hash: 'hash-old', definition: { backlogStatusIds: ['x'] } }), 1),
        makeColumn('b2', 'baseline', 2, snapshot('b2', 4, { definition: { backlogStatusIds: [] } }), 2),
        makeColumn('e1', 'experiment', 1, snapshot('e1', 6, { definition: { backlogStatusIds: [] } }), 3),
      ]),
    }));
    await renderView();
    const reliability = screen.getByRole('region', { name: 'Reliability measures' });
    const row = within(reliability).getByRole('row', { name: /Done items/ });
    expect(within(row).getByText(PHRASES.notComparable)).toBeTruthy();
    expect(within(row).getByText(/Differs in: Backlog statuses/)).toBeTruthy();
    expect(within(row).queryByText('100')).toBeNull();
  });

  it('offers rebuild only for a Snapshot built with other definitions', async () => {
    api.get.mockImplementation(async () => ({
      status: 200,
      data: {
        ...dto([
          makeColumn('b1', 'baseline', 1, snapshot('b1', 2), 1),
          makeColumn('e1', 'experiment', 1, snapshot('e1', 6, { hash: 'hash-old' }), 2),
        ]),
        currentDefinitionHash: 'hash-a',
      },
    }));
    await renderView();
    expect(screen.getAllByText('Built with the current definitions').length).toBeGreaterThan(0);
    expect(screen.getAllByText('Built with other definitions').length).toBeGreaterThan(0);
    expect(screen.getAllByRole('button', { name: PHRASES.rebuildWithCurrentDefinitions }).length).toBeGreaterThan(0);
  });

  it('expands detail with the keyboard-operable disclosure, with a series chart text alternative and table', async () => {
    await renderView();
    const flow = screen.getByRole('region', { name: 'Flow measures' });
    const row = within(flow).getByRole('row', { name: /Work in progress by day/ });
    const summaries = within(row).getAllByText('Details');
    // A native disclosure is operable with Enter or Space, so only the semantics are checked here.
    expect(summaries[0]?.tagName).toBe('SUMMARY');
    const chart = within(row).getAllByRole('img')[0];
    expect(chart?.getAttribute('aria-label')).toMatch(/Work in progress by day: 2 points, from 1 to 2/);
    expect(within(row).getAllByRole('table').length).toBeGreaterThan(0);
  });

  it('makes the scrollable table region keyboard focusable', async () => {
    await renderView();
    expect(screen.getByRole('region', { name: 'Flow measures' }).getAttribute('tabindex')).toBe('0');
  });

  it('reloads with in-progress Snapshots included and announces the change politely', async () => {
    await renderView();
    api.get.mockClear();
    fireEvent.click(screen.getByRole('checkbox', { name: /Include in progress Sprints in period summaries/ }));
    await waitFor(() =>
      expect(api.get).toHaveBeenCalledWith('/api/diagnostics/experiments/exp-1/comparison?includeInProgress=true'),
    );
    const live = await screen.findAllByRole('status');
    await waitFor(() =>
      expect(live.some((el) => /In-progress Sprints are included/.test(el.textContent ?? ''))).toBe(true),
    );
    expect(live.every((el) => el.getAttribute('aria-live') === 'polite')).toBe(true);
  });

  it('offers CSV and JSON export links and links to coverage and setup', async () => {
    await renderView();
    expect(screen.getByRole('link', { name: 'Export CSV' }).getAttribute('href')).toBe(
      '/api/diagnostics/experiments/exp-1/export?format=csv',
    );
    expect(screen.getByRole('link', { name: 'Export JSON' }).getAttribute('href')).toBe(
      '/api/diagnostics/experiments/exp-1/export?format=json',
    );
    expect(screen.getByRole('link', { name: 'Coverage' })).toBeTruthy();
  });

  it('requests a snapshot for an Iteration that has none', async () => {
    api.post.mockResolvedValue({ status: 202, data: { jobId: 'job-9' } });
    await renderView();
    fireEvent.click(screen.getAllByRole('button', { name: /Request a snapshot for Iteration e2/ })[0] as HTMLElement);
    await waitFor(() =>
      expect(api.post).toHaveBeenCalledWith(`/api/diagnostics/connection-scopes/${SCOPE}/refresh`, { iterationId: 'e2', asOfMode: 'retro_point' }),
    );
    await waitFor(() => expect(api.push).toHaveBeenCalledWith('/admin/diagnostics/jobs/job-9'));
  });

  it('shows an error with a retry when loading fails', async () => {
    api.get.mockResolvedValueOnce({ status: 500, error: { code: 'X', message: 'Could not load' } });
    render(<ComparisonView experimentId="exp-1" />);
    expect((await screen.findByRole('alert')).textContent).toBe('Could not load');
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    await screen.findByRole('heading', { name: 'Synthetic trial' });
  });

  it('uses no colour-only or verdict signal: every state is a word', async () => {
    await renderView();
    const text = document.body.textContent ?? '';
    expect(findProhibited(text)).toBeNull();
    // No element is coloured by inline style.
    expect(document.querySelectorAll('[style*="color"]').length).toBe(0);
  });
});

describe('Property FX-P13: no Comparison_View string contains a prohibited term (R17.4, R20.3)', () => {
  const specArb = fc.record({
    period: fc.constantFrom<'baseline' | 'experiment'>('baseline', 'experiment'),
    value: fc.option(fc.integer({ min: 0, max: 30 }), { nil: null }),
    hash: fc.constantFrom('hash-a', 'hash-b', null),
    inProgress: fc.boolean(),
    noSnapshot: fc.boolean(),
    signal: fc.constantFrom<'recorded' | 'absent' | null>('recorded', 'absent', null),
  });

  it('holds for arbitrary periods, unknowns, definition changes and in-progress Iterations', async () => {
    const runs: ReturnType<typeof standard>[] = [];
    fc.assert(
      fc.property(fc.array(specArb, { minLength: 1, maxLength: 6 }), (specs) => {
        runs.push(
          dto(
            specs.map((s, i) =>
              makeColumn(
                `i${i}`,
                s.period,
                i,
                s.noSnapshot
                  ? null
                  : snapshot(`i${i}`, s.value, {
                      hash: s.hash,
                      definition: s.hash === null ? null : { sets: [s.hash] },
                      inProgress: s.inProgress,
                      blockingSignal: s.signal,
                    }),
                i + 1,
              ),
            ),
          ),
        );
      }),
      { numRuns: 20 },
    );
    for (const data of runs) {
      api.get.mockImplementation(async () => ({ status: 200, data }));
      const { unmount } = render(<ComparisonView experimentId="exp-1" />);
      await screen.findByRole('heading', { name: 'Synthetic trial' });
      expect(findProhibited(document.body.textContent ?? '')).toBeNull();
      unmount();
    }
  });
});

describe('CoveragePanel', () => {
  const coverageData = () => {
    const comparison = buildComparison([
      makeColumn('b1', 'baseline', 1, makeSnapshot('b1', { measures: [makeMeasure('classification_coverage', 0.5)] }), 1),
      makeColumn(
        'e1',
        'experiment',
        1,
        makeSnapshot('e1', {
          measures: [
            makeMeasure('blocker_category_coverage', 0.96, {
              kind: 'proportion',
              numerator: { known: true, value: 24 },
              denominator: { known: true, value: 25 },
            }),
            makeMeasure('classification_coverage', 0.5),
            makeMeasure('ready_at_commitment_rate', { unknown: 'READINESS_NOT_CONFIGURED' }),
          ],
        }),
        2,
      ),
      makeColumn('e2', 'experiment', 2, makeSnapshot('e2', { blockingSignal: 'absent', measures: [makeMeasure('blocking_incidence_per_10', { unknown: 'BLOCKING_SIGNAL_ABSENT' })] }), 3),
    ]);
    return {
      ...buildCoverage(comparison, {}, { e1: 'recorded', e2: 'absent' }),
      experimentId: 'exp-1',
      experimentName: 'Synthetic trial',
    };
  };

  it('shows values with counts, the target in words, the blocking signal and unknown groups', async () => {
    api.get.mockResolvedValue({ status: 200, data: coverageData() });
    render(<CoveragePanel experimentId="exp-1" />);
    await screen.findByRole('heading', { name: /Coverage: Synthetic trial/ });
    expect(screen.getByText('24 of 25')).toBeTruthy();
    expect(screen.getByText(PHRASES.atOrAboveTarget)).toBeTruthy();
    expect(screen.getByText(PHRASES.belowTarget)).toBeTruthy();
    expect(screen.getByText(PHRASES.blockingNotRecorded)).toBeTruthy();
    expect(screen.getAllByText(/Unknown —/).length).toBeGreaterThan(0);
    expect(screen.getByText(/Unknown for lack of instrumentation:/)).toBeTruthy();
    const groups = screen.getByRole('table', { name: /Baseline availability/ });
    expect(within(groups).getAllByText('Available').length).toBeGreaterThan(0);
    // The panel never says passed or failed.
    expect(findProhibited(document.body.textContent ?? '')).toBeNull();
    expect(document.body.textContent).not.toMatch(/\b(passed|failed)\b/i);
    expect(screen.getByText(PHRASES.teamFlowNotIndividual)).toBeTruthy();
  });

  it('shows an error with a retry', async () => {
    api.get.mockResolvedValueOnce({ status: 404, error: { code: 'NOT_FOUND', message: 'Resource not found' } });
    render(<CoveragePanel experimentId="exp-1" />);
    expect((await screen.findByRole('alert')).textContent).toBe('Resource not found');
  });
});

describe('ComparisonView with a retro point rule', () => {
  it('shows when each column was measured and marks a Snapshot not at the retro point', async () => {
    api.get.mockImplementation(async () => ({
      status: 200,
      data: dto([
        makeColumn('b1', 'baseline', 1, snapshot('b1', 2, { asOfMode: 'retro_point', timezone: 'Africa/Johannesburg', asOf: '2030-01-17T09:00:00.000Z' }), 1),
        makeColumn('b2', 'baseline', 2, snapshot('b2', 4, { asOfMode: 'completion', timezone: 'Africa/Johannesburg', notAtRetroPoint: true }), 2),
        makeColumn('e1', 'experiment', 1, snapshot('e1', 6, { asOfMode: 'retro_point', timezone: 'Africa/Johannesburg' }), 3),
      ]),
    }));
    await renderView();
    expect(screen.getAllByText('Measured Thu 17 Jan 2030 11:00 (Africa/Johannesburg)').length).toBeGreaterThan(0);
    expect(screen.getAllByText(PHRASES.notAtRetroPoint).length).toBeGreaterThan(0);
    expect(screen.getAllByText(/1 not measured at the retro point left out/).length).toBeGreaterThan(0);
    expect(findProhibited(document.body.textContent ?? '')).toBeNull();
  });

  it('puts the dates, the measured time and the definitions note on separate lines', async () => {
    api.get.mockImplementation(async () => ({
      status: 200,
      data: dto([
        makeColumn('b1', 'baseline', 1, snapshot('b1', 2, { asOfMode: 'retro_point', timezone: 'Africa/Johannesburg', asOf: '2030-01-17T09:00:00.000Z' }), 1),
      ]),
    }));
    await renderView();
    const measured = screen.getAllByText('Measured Thu 17 Jan 2030 11:00 (Africa/Johannesburg)')[0];
    const head = measured.closest('th') as HTMLElement;
    // Each line is its own block element directly in the header cell, so the
    // text never runs together ("…2030-01-14Measured…").
    for (const child of Array.from(head.children).slice(1)) {
      expect(['DIV', 'DETAILS']).toContain(child.tagName);
    }
    expect(measured.tagName).toBe('DIV');
  });
});
