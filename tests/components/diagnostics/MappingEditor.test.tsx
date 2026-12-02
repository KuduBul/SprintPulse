/**
 * Component tests for the status-to-set mapping editor (task 21.1, set selectors).
 * Synthetic data only.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';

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
    { statusId: 's3', name: 'Charlie', category: 'done', proposedSet: 'terminal' },
  ],
  sets: { not_started: ['s1'], active: ['s2'], terminal: ['s3'] },
  stageRanks: { not_started: 0, active: 10, blocked: 10, testing: 20, terminal: 30 },
  fields: {},
};

const savedConfig = {
  connectionScopeId: 'scope-1',
  version: 4,
  createdBy: 'u1',
  createdAt: '2025-01-01T00:00:00.000Z',
  config: {
    schema: 1,
    scopeId: 'board-1',
    timezone: 'Africa/Johannesburg',
    holidays: ['2025-12-25'],
    backlogStatusIds: ['s1'],
    minSampleSize: 7,
    statuses: { s1: { name: 'Alpha' }, s2: { name: 'Bravo' }, s3: { name: 'Charlie' }, s9: { name: 'Legacy' } },
    sets: { not_started: ['s1'], active: ['s2'], testing: [], blocked: [], terminal: ['s3'], cancelled: [] },
    stageRanks: { not_started: 0, active: 10, blocked: 10, testing: 20, terminal: 30 },
    thresholds: { AGEING_WIP: { source: 'fixed', value: 6 } },
  },
};

function mockLoad(config: unknown, prop: unknown = proposal) {
  api.get.mockImplementation(async (url: string) => {
    if (url === CONFIG_URL) {
      return config ? { status: 200, data: config } : { status: 404, error: { code: 'NOT_FOUND', message: 'none' } };
    }
    if (url === PROPOSAL_URL) {
      return prop
        ? { status: 200, data: prop }
        : { status: 502, error: { code: 'SOURCE_UNREACHABLE', message: 'Source unreachable' } };
    }
    return { status: 404 };
  });
}

function selectFor(name: string): HTMLSelectElement {
  return screen.getByLabelText(new RegExp(`^Set for status ${name} `)) as HTMLSelectElement;
}

beforeEach(() => {
  api.get.mockReset();
  api.post.mockReset();
});

describe('MappingProposalView (editor)', () => {
  it('lists every status, including saved-only ones, with a labelled select and Unmapped text', async () => {
    mockLoad(savedConfig);
    render(<MappingProposalView scopeId="scope-1" />);
    expect(await screen.findByRole('table')).toBeInTheDocument();
    expect(selectFor('Alpha').value).toBe('not_started');
    expect(selectFor('Charlie').value).toBe('terminal');
    // Saved-only status s9 is not in any set, so it reads Unmapped.
    const legacy = selectFor('Legacy');
    expect(legacy.value).toBe('');
    expect(legacy.selectedOptions[0]?.textContent).toBe('Unmapped');
    expect(screen.getByText(/Rebuild with current definitions/)).toBeInTheDocument();
    expect(screen.queryByText(/does not overwrite/)).not.toBeInTheDocument();
  });

  it('edits a set and posts the full config with only sets replaced', async () => {
    mockLoad(savedConfig);
    api.post.mockResolvedValue({ status: 201, data: { ...savedConfig, version: 5 } });
    render(<MappingProposalView scopeId="scope-1" />);
    await screen.findByRole('table');

    fireEvent.change(selectFor('Bravo'), { target: { value: 'testing' } });
    fireEvent.change(selectFor('Legacy'), { target: { value: 'cancelled' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save as new version' }));

    await waitFor(() => expect(api.post).toHaveBeenCalledTimes(1));
    const [url, body] = api.post.mock.calls[0] ?? [];
    expect(url).toBe(CONFIG_URL);
    expect(body.baseVersion).toBe(4);
    expect(body.config).toEqual({
      ...savedConfig.config,
      sets: {
        not_started: ['s1'],
        active: [],
        testing: ['s2'],
        blocked: [],
        terminal: ['s3'],
        cancelled: ['s9'],
      },
    });
    expect(await screen.findByText('Saved as version 5.')).toBeInTheDocument();
    expect(screen.getByRole('status')).toHaveTextContent('Saved as version 5.');
  });

  it('shows the current version on conflict and reloads on request', async () => {
    mockLoad(savedConfig);
    api.post.mockResolvedValue({
      status: 409,
      error: { code: 'CONFIG_CONFLICT', message: 'Conflict', details: { currentVersion: 6 } },
    });
    render(<MappingProposalView scopeId="scope-1" />);
    await screen.findByRole('table');
    fireEvent.click(screen.getByRole('button', { name: 'Save as new version' }));

    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent('The current version is 6');
    const callsBefore = api.get.mock.calls.length;
    fireEvent.click(screen.getByRole('button', { name: 'Reload current version' }));
    await waitFor(() => expect(api.get.mock.calls.length).toBeGreaterThan(callsBefore));
  });

  it('lists API field errors as text', async () => {
    mockLoad(savedConfig);
    api.post.mockResolvedValue({
      status: 400,
      error: {
        code: 'VALIDATION_ERROR',
        message: 'Invalid',
        details: [
          {
            path: ['config', 'backlogStatusIds', 0],
            message: 'Status ID "s1" in backlogStatusIds also appears in the terminal set',
          },
        ],
      },
    });
    render(<MappingProposalView scopeId="scope-1" />);
    await screen.findByRole('table');
    fireEvent.change(selectFor('Alpha'), { target: { value: 'terminal' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save as new version' }));

    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent('backlogStatusIds.0');
    expect(alert).toHaveTextContent('also appears in the terminal set');
    expect(screen.getByRole('status')).toHaveTextContent('Not saved. 1 problem needs attention.');
  });

  it('keeps the version 1 path and lets the user adjust selects first', async () => {
    mockLoad(null);
    api.post.mockResolvedValue({ status: 201, data: { ...savedConfig, version: 1 } });
    render(<MappingProposalView scopeId="scope-1" />);
    await screen.findByRole('table');
    expect(selectFor('Bravo').value).toBe('active');

    fireEvent.change(selectFor('Bravo'), { target: { value: 'blocked' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save as version 1' }));

    await waitFor(() => expect(api.post).toHaveBeenCalledTimes(1));
    const [, body] = api.post.mock.calls[0] ?? [];
    expect(body).toEqual({
      baseVersion: 0,
      config: {
        scopeId: 'board-1',
        sets: {
          not_started: ['s1'],
          active: [],
          testing: [],
          blocked: ['s2'],
          terminal: ['s3'],
          cancelled: [],
        },
        stageRanks: proposal.stageRanks,
      },
    });
    expect(await screen.findByText('Saved as version 1.')).toBeInTheDocument();
  });

  it('keeps the saved config editable when the source is unreachable', async () => {
    mockLoad(savedConfig, null);
    render(<MappingProposalView scopeId="scope-1" />);
    await screen.findByRole('table');
    expect(screen.getByRole('alert')).toHaveTextContent('could not be reached');
    expect(selectFor('Alpha').value).toBe('not_started');
    expect(screen.getByRole('button', { name: 'Save as new version' })).toBeEnabled();
  });
});
