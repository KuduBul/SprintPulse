/**
 * Accessibility component tests for the diagnostics screens (task 29.6; R29.6,
 * R29.8, R29.9, R4.3). Synthetic data only.
 *
 * Automated checks cannot replace a manual pass with a screen reader and
 * keyboard; they guard the properties that can regress silently: native
 * keyboard-operable controls, aria state, polite live regions, text labels and
 * the focus ring rules.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';

const api = vi.hoisted(() => ({ get: vi.fn(), post: vi.fn() }));
vi.mock('@/lib/hooks/useApi', () => ({ useApi: () => ({ get: api.get, post: api.post }) }));
vi.mock('next/navigation', () => ({ useRouter: () => ({ push: vi.fn() }), useSearchParams: () => new URLSearchParams() }));

import { SnapshotDetail } from '@/components/diagnostics/SnapshotDetail';
import { JobProgress } from '@/components/diagnostics/JobProgress';
import { SiteSelector } from '@/components/diagnostics/SiteSelector';
import { Annotations } from '@/components/diagnostics/Annotations';
import { ConnectionStatusLabel, HealthStatusLabel, PrototypeBadge } from '@/components/diagnostics/connectionLabels';
import { ConfidenceLabel, QualityStateLabel, UnknownValue } from '@/components/diagnostics/labels';

const css = readFileSync(join(__dirname, '..', '..', '..', 'components', 'diagnostics', 'diagnostics.css'), 'utf8');

beforeEach(() => {
  api.get.mockReset();
  api.post.mockReset();
});

const snapshot = {
  id: 'snap-1',
  iterationId: 'it-1',
  iteration: { id: 'it-1', name: 'Sprint 1', state: 'active' },
  revision: 1,
  asOf: '2026-01-10T10:00:00.000Z',
  asOfMode: 'active',
  qualityState: 'degraded',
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
  config: { timezone: 'UTC', statuses: {} },
  thresholds: [],
  measures: null,
  measureRows: [],
  qualityIssues: [
    { code: 'PARTIAL_HISTORY', severity: 'warning', data: { affectedItemCount: 1, remediation: 'Re-pull the iteration' } },
  ],
  workItems: [{ sourceId: 'w1', data: { key: 'DEMO-1', sourceLink: null } }],
  flowEvents: [],
  configurationSnapshot: { statuses: [] },
  observations: [
    {
      ordinal: 0,
      data: {
        rules: [{ id: 'STALE_FLOW', version: '1' }],
        workItemSourceId: 'w1',
        flowEventIds: [],
        interval: null,
        measureValue: null,
        threshold: 'not_applicable',
        asOf: Date.UTC(2026, 0, 10),
        sourceLinks: [],
        qualityState: 'degraded',
        confidence: 'low',
        qualityIssueCodes: [],
        text: 'Demo observation',
        ranking: { primaryCategory: 'STALE_FLOW', normalizedExcess: 0, confidence: 'low', tieBreak: 'x' },
      },
    },
  ],
};

describe('keyboard expand and collapse', () => {
  it('the observation toggle is a native, focusable button that reports and flips aria-expanded', async () => {
    api.get.mockImplementation(async (url: string) =>
      url.includes('/annotations') ? { status: 200, data: [] } : { status: 200, data: snapshot },
    );
    render(<SnapshotDetail snapshotId="snap-1" />);
    const toggle = await screen.findByRole('button', { name: 'Observation 1: Demo observation' });

    // A native <button type="button"> is reachable with Tab and operated with
    // Enter or Space by the browser; nothing may take it out of the tab order.
    expect(toggle.tagName).toBe('BUTTON');
    expect(toggle.getAttribute('type')).toBe('button');
    expect(toggle.hasAttribute('disabled')).toBe(false);
    expect(toggle.tabIndex).toBeGreaterThanOrEqual(0);
    toggle.focus();
    expect(document.activeElement).toBe(toggle);

    const panelId = toggle.getAttribute('aria-controls')!;
    const panel = document.getElementById(panelId)!;
    expect(toggle.getAttribute('aria-expanded')).toBe('false');
    expect(panel.hidden).toBe(true);

    fireEvent.click(toggle); // what Enter or Space does on a focused button
    expect(toggle.getAttribute('aria-expanded')).toBe('true');
    expect(panel.hidden).toBe(false);
    expect(panel.getAttribute('role')).toBe('region');
    expect(panel.getAttribute('aria-labelledby')).toBe(toggle.id);
    expect(document.activeElement).toBe(toggle); // focus stays on the control

    fireEvent.click(toggle);
    expect(toggle.getAttribute('aria-expanded')).toBe('false');
    expect(panel.hidden).toBe(true);
  });

  it('shows the quality banner as text before the first observation', async () => {
    api.get.mockImplementation(async (url: string) =>
      url.includes('/annotations') ? { status: 200, data: [] } : { status: 200, data: snapshot },
    );
    const { container } = render(<SnapshotDetail snapshotId="snap-1" />);
    await screen.findByRole('button', { name: 'Observation 1: Demo observation' });
    const text = container.textContent ?? '';
    expect(text).toMatch(/degraded/i);
    expect(text.indexOf('PARTIAL_HISTORY')).toBeGreaterThan(-1);
    expect(text.indexOf('PARTIAL_HISTORY')).toBeLessThan(text.indexOf('Demo observation'));
    expect(text).toContain('Re-pull the iteration');
  });
});

describe('text labels', () => {
  it('shows status, confidence, quality and unknown values as words', () => {
    const { container } = render(
      <div>
        <ConnectionStatusLabel status="reauthorization_required" />
        <HealthStatusLabel status="degraded" />
        <ConfidenceLabel confidence="low" />
        <QualityStateLabel qualityState="partial" />
        <UnknownValue reason="PARTIAL_HISTORY" />
      </div>,
    );
    const text = container.textContent ?? '';
    for (const word of ['Reauthorization required', 'Degraded', 'low', 'partial', 'Unknown —', 'history is incomplete']) {
      expect(text.toLowerCase()).toContain(word.toLowerCase());
    }
  });

  it('exposes "prototype" as text, with the full phrase in its accessible content', () => {
    const { container } = render(<PrototypeBadge />);
    expect(container.textContent).toBe('prototype — not a released feature');
    expect(screen.getByText('prototype')).toBeTruthy();
    // No aria-label on a bare span: the name comes from content.
    expect(container.querySelector('[aria-label]')).toBeNull();
  });
});

describe('polite live regions', () => {
  const job = (over: Record<string, unknown>) => ({
    state: 'running',
    phase: 'SEARCH',
    pagesCompleted: 1,
    itemsRetrieved: 10,
    resumeAt: null,
    waitReason: null,
    failureReason: null,
    cancelRequested: false,
    requestCounts: { total: 2, byEndpoint: { search: 2 } },
    ...over,
  });

  const liveText = () => document.querySelector('.diag-sr-live')?.textContent ?? '';

  it('announces a phase change through a polite status region', async () => {
    api.get.mockResolvedValue({ status: 200, data: job({}) });
    // The first step moves to HISTORY; the next one never returns, so the text stays put.
    api.post
      .mockResolvedValueOnce({ status: 200, data: job({ phase: 'HISTORY' }) })
      .mockReturnValue(new Promise(() => undefined));
    render(<JobProgress jobId="job-1" />);

    await waitFor(() => expect(liveText()).toBe('Phase: Retrieving item history'));
    const live = document.querySelector('.diag-sr-live')!;
    expect(live.getAttribute('role')).toBe('status');
    expect(live.getAttribute('aria-live')).toBe('polite');
    // The phase is on screen as text too, not only announced.
    expect(document.body.textContent).toContain('Retrieving item history');
  });

  it('announces the final succeeded state and links to the snapshot', async () => {
    api.get.mockResolvedValue({ status: 200, data: job({}) });
    api.post.mockResolvedValue({ status: 200, data: job({ phase: 'PUBLISH', state: 'completed', snapshotId: 'snap-9' }) });
    render(<JobProgress jobId="job-1" />);
    await waitFor(() => expect(liveText()).toBe('The refresh completed successfully.'));
    expect(screen.getByText('Completed')).toBeTruthy();
    expect(screen.getByRole('link', { name: 'View snapshot' }).getAttribute('href')).toBe('/admin/diagnostics/snapshots/snap-9');
  });

  it('announces a failure with its reason in words, and shows the last phase and pages', async () => {
    api.get.mockResolvedValue({ status: 200, data: job({}) });
    api.post.mockResolvedValue({
      status: 200,
      data: job({ state: 'failed', phase: 'PUBLISH', failureReason: 'PUBLISH_PRECONDITION_LEDGER', pagesCompleted: 4 }),
    });
    render(<JobProgress jobId="job-2" />);
    const failed = await screen.findByText('This refresh failed');
    expect(failed).toBeTruthy();
    expect(screen.getByRole('alert').textContent).toContain('no snapshot was published');
    const body = document.body.textContent ?? '';
    expect(body).toContain('some source pages were not fully retrieved');
    expect(body).toContain('PUBLISH_PRECONDITION_LEDGER');
    expect(body).toContain('Last phase');
    expect(body).toContain('Previously published snapshots for this scope stay available.');
    const live = document.querySelector('.diag-sr-live')!;
    expect(live.textContent).toContain('The refresh failed.');
  });

  it('announces a lost site selection once, as an alert', async () => {
    api.get.mockResolvedValue({ status: 404, error: { code: 'NOT_FOUND', message: 'Resource not found' } });
    render(<SiteSelector pendingId="00000000-0000-4000-8000-000000000007" />);
    const alert = await screen.findByRole('alert');
    expect(alert.textContent).toContain('no longer available');
    // The polite region stays empty for a failure, so it is not read twice.
    expect(document.querySelector('.diag-sr-live')!.textContent).toBe('');
    expect(screen.getByRole('link', { name: 'Start again' })).toBeTruthy();
  });

  it('reports an annotation that was not saved with next steps, in the status region', async () => {
    api.get.mockResolvedValue({ status: 200, data: [] });
    api.post.mockResolvedValue({ status: 500, error: { code: 'OPERATION_NOT_SAVED', message: 'The operation was not saved' } });
    render(<Annotations snapshotId="snap-1" />);
    await screen.findByText('No annotations yet.');
    fireEvent.change(screen.getByLabelText('New annotation'), { target: { value: 'A note' } });
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Add annotation' }));
    });
    await waitFor(() => expect(document.querySelector('.diag-sr-live')!.textContent).toMatch(/not saved and nothing was changed/));
  });
});

describe('form controls', () => {
  it('gives the annotation field a label and ties its error to it', async () => {
    api.get.mockResolvedValue({ status: 200, data: [] });
    render(<Annotations snapshotId="snap-1" />);
    await screen.findByText('No annotations yet.');
    const field = screen.getByLabelText('New annotation');
    expect(field.tagName).toBe('TEXTAREA');
    fireEvent.click(screen.getByRole('button', { name: 'Add annotation' }));
    expect(field.getAttribute('aria-invalid')).toBe('true');
    const errorId = field.getAttribute('aria-describedby')!;
    expect(document.getElementById(errorId)!.textContent).toMatch(/^Error: /);
  });
});

describe('visible focus', () => {
  const interactiveClasses = [
    'diag-btn',
    'diag-input',
    'diag-textarea',
    'diag-select',
    'diag-obs__toggle',
    'diag-evidence__link',
    'diag-card__title a',
  ];

  it.each(interactiveClasses)('%s has a :focus-visible outline', (name) => {
    const selector = name.startsWith('diag-card') ? `.${name}:focus-visible` : `.${name}:focus-visible`;
    expect(css).toContain(selector);
  });

  it('never removes an outline without a replacement', () => {
    expect(css).not.toMatch(/outline:\s*(none|0)\b/);
  });
});
