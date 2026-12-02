/**
 * Component tests for the non-set parts of the mapping editor (task 21.1):
 * timezone, holidays, weekdays, thresholds. Synthetic data only.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';

const api = vi.hoisted(() => ({ get: vi.fn(), post: vi.fn() }));
vi.mock('@/lib/hooks/useApi', () => ({ useApi: () => ({ get: api.get, post: api.post }) }));

import { MappingProposalView } from '@/components/diagnostics/MappingProposalView';

const CONFIG_URL = '/api/diagnostics/connection-scopes/scope-1/configuration';
const PROPOSAL_URL = '/api/diagnostics/connection-scopes/scope-1/mapping-proposal';

const proposal = {
  connectionScopeId: 'scope-1',
  scopeId: 'board-1',
  statuses: [
    { statusId: 's1', name: 'Alpha', category: 'todo', proposedSet: 'not_started' },
    { statusId: 's2', name: 'Bravo', category: 'in_progress', proposedSet: 'active' },
  ],
  sets: { not_started: ['s1'], active: ['s2'] },
  stageRanks: { not_started: 0, active: 10, blocked: 10, testing: 20, terminal: 30 },
  fields: {},
};

const savedConfig = {
  connectionScopeId: 'scope-1',
  version: 2,
  createdBy: 'u1',
  createdAt: '2025-01-01T00:00:00.000Z',
  config: {
    schema: 1,
    scopeId: 'board-1',
    timezone: 'Africa/Johannesburg',
    holidays: ['2025-12-25'],
    workingWeekdays: [1, 2, 3, 4, 5],
    backwardOverrides: [],
    backlogStatusIds: ['s1'],
    readiness: { readyStatusIds: ['s1'], notReadyStatusIds: [] },
    minSampleSize: 7,
    statuses: { s1: { name: 'Alpha' }, s2: { name: 'Bravo' } },
    sets: { not_started: ['s1'], active: ['s2'], testing: [], blocked: [], terminal: [], cancelled: [] },
    stageRanks: { not_started: 0, active: 10, blocked: 10, testing: 20, terminal: 30 },
    thresholds: {
      AGEING_WIP: { source: 'team_percentile', fixed: 6, unit: 'working_days', percentile: 85, iterations: 6 },
      STALE_FLOW: { source: 'fixed', fixed: 5, unit: 'working_days' },
    },
  },
};

function mockLoad() {
  api.get.mockImplementation(async (url: string) =>
    url === CONFIG_URL
      ? { status: 200, data: savedConfig }
      : url === PROPOSAL_URL
        ? { status: 200, data: proposal }
        : { status: 404 },
  );
}

async function renderEditor() {
  mockLoad();
  render(<MappingProposalView scopeId="scope-1" />);
  await screen.findByRole('table', { name: /Status to set mapping/ });
}

const save = () => fireEvent.click(screen.getByRole('button', { name: 'Save as new version' }));

beforeEach(() => {
  api.get.mockReset();
  api.post.mockReset();
});

describe('MappingProposalView settings', () => {
  it('posts edited timezone, holidays, weekdays and a threshold, preserving other fields', async () => {
    api.post.mockResolvedValue({ status: 201, data: { ...savedConfig, version: 3 } });
    await renderEditor();

    fireEvent.change(screen.getByLabelText('Business timezone'), { target: { value: 'Europe/London' } });
    fireEvent.change(screen.getByLabelText('New holiday date'), { target: { value: '2026-01-01' } });
    fireEvent.click(screen.getByRole('button', { name: 'Add holiday' }));
    fireEvent.click(screen.getByRole('button', { name: 'Remove holiday 2025-12-25' }));
    fireEvent.click(screen.getByLabelText('Friday'));
    fireEvent.change(screen.getByLabelText('Ageing work in progress'), { target: { value: '8' } });
    save();

    await waitFor(() => expect(api.post).toHaveBeenCalledTimes(1));
    const [url, body] = api.post.mock.calls[0] ?? [];
    expect(url).toBe(CONFIG_URL);
    expect(body.baseVersion).toBe(2);
    expect(body.config).toEqual({
      ...savedConfig.config,
      timezone: 'Europe/London',
      holidays: ['2026-01-01'],
      workingWeekdays: [1, 2, 3, 4],
      thresholds: {
        ...savedConfig.config.thresholds,
        // Source and parameters of the edited rule are kept; only `fixed` changes.
        AGEING_WIP: { ...savedConfig.config.thresholds.AGEING_WIP, fixed: 8 },
      },
    });
    expect(await screen.findByText('Saved as version 3.')).toBeInTheDocument();
  });

  it('shows each threshold with unit, source and allowed range', async () => {
    await renderEditor();
    const input = screen.getByLabelText('Ageing work in progress');
    expect(input).toHaveValue('6');
    const described = (input.getAttribute('aria-describedby') ?? '').split(' ');
    const text = described.map((id) => document.getElementById(id)?.textContent ?? '').join(' ');
    expect(text).toContain('Allowed: 1 to 60 working days');
    expect(text).toContain('Team percentile');
    expect(text).toContain('Computed from your earlier published snapshots');
    expect(text).not.toContain('Not yet computed');
  });

  it('shows the source and value the latest snapshot resolved', async () => {
    api.get.mockImplementation(async (url: string) =>
      url === CONFIG_URL
        ? { status: 200, data: savedConfig }
        : url === PROPOSAL_URL
          ? { status: 200, data: proposal }
          : url === '/api/diagnostics/connection-scopes/scope-1/resolved-thresholds'
            ? {
                status: 200,
                data: {
                  thresholds: [
                    {
                      ruleId: 'AGEING_WIP',
                      value: 6,
                      unit: 'working_days',
                      source: 'fixed',
                      configuredSource: 'team_percentile',
                      fallbackReason: 'insufficient_samples',
                      sampleSize: 4,
                    },
                  ],
                },
              }
            : { status: 404 },
    );
    render(<MappingProposalView scopeId="scope-1" />);
    await screen.findByRole('table');
    const input = screen.getByLabelText('Ageing work in progress');
    const text = (input.getAttribute('aria-describedby') ?? '')
      .split(' ')
      .map((id) => document.getElementById(id)?.textContent ?? '')
      .join(' ');
    expect(text).toContain('Latest snapshot used fixed value, 6 working days');
    expect(text).toContain('too few samples in the baseline');
  });

  it('blocks the save and shows an error when a threshold is out of range', async () => {
    await renderEditor();
    const input = screen.getByLabelText('Repeatedly blocked');
    fireEvent.change(input, { target: { value: '25' } });

    expect(input).toHaveAttribute('aria-invalid', 'true');
    const errorId = (input.getAttribute('aria-describedby') ?? '').split(' ').find((id) => id.endsWith('-error'));
    expect(document.getElementById(errorId ?? 'none')).toHaveTextContent('between 1 and 20 incidents');

    save();
    expect(api.post).not.toHaveBeenCalled();
    expect(screen.getByRole('status')).toHaveTextContent('Not saved. 1 problem needs attention.');
  });

  it('rejects an invalid holiday and an empty weekday list inline', async () => {
    await renderEditor();
    fireEvent.change(screen.getByLabelText('New holiday date'), { target: { value: '2025-02-30' } });
    fireEvent.click(screen.getByRole('button', { name: 'Add holiday' }));
    expect(screen.getByLabelText('New holiday date')).toHaveAttribute('aria-invalid', 'true');
    expect(screen.getByText(/Enter a real date/)).toBeInTheDocument();

    for (const day of ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday']) {
      fireEvent.click(screen.getByLabelText(day));
    }
    expect(screen.getByText(/Choose at least one working weekday/)).toBeInTheDocument();
  });

  it('maps API field errors to the matching controls', async () => {
    api.post.mockResolvedValue({
      status: 400,
      error: {
        code: 'VALIDATION_ERROR',
        message: 'Invalid',
        details: [
          { path: ['config', 'timezone'], message: 'Invalid IANA timezone' },
          { path: ['config', 'thresholds', 'STALE_FLOW', 'fixed'], message: 'Too big from server' },
          { path: ['config', 'stageRanks', 'testing'], message: 'Rank rejected by server' },
        ],
      },
    });
    await renderEditor();
    save();

    const tz = await screen.findByLabelText('Business timezone');
    await waitFor(() => expect(tz).toHaveAttribute('aria-invalid', 'true'));
    const ids = (el: HTMLElement) => (el.getAttribute('aria-describedby') ?? '').split(' ');
    const errorText = (el: HTMLElement) =>
      ids(el).map((id) => document.getElementById(id)?.textContent ?? '').join(' ');

    expect(errorText(tz)).toContain('Invalid IANA timezone');
    expect(errorText(screen.getByLabelText('Stale flow (no movement)'))).toContain('Too big from server');
    expect(errorText(screen.getByLabelText('Testing rank'))).toContain('Rank rejected by server');
    // Unrelated controls stay clean.
    expect(screen.getByLabelText('Active rank')).not.toHaveAttribute('aria-invalid');
    expect(within(screen.getByRole('alert')).getByText(/Too big from server/)).toBeInTheDocument();
  });

  it('adds a backward override and posts it', async () => {
    api.post.mockResolvedValue({ status: 201, data: { ...savedConfig, version: 3 } });
    await renderEditor();
    fireEvent.change(screen.getByLabelText('Override from status'), { target: { value: 's2' } });
    fireEvent.change(screen.getByLabelText('Override to status'), { target: { value: 's1' } });
    fireEvent.click(screen.getByRole('button', { name: 'Add override' }));
    save();

    await waitFor(() => expect(api.post).toHaveBeenCalledTimes(1));
    expect(api.post.mock.calls[0]?.[1].config.backwardOverrides).toEqual([
      { fromStatusId: 's2', toStatusId: 's1', include: true },
    ]);
  });
});
