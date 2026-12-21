/**
 * Component tests for the Definitions screen (flow-experiment-support task 11.2).
 * Synthetic data only.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';

const api = vi.hoisted(() => ({ get: vi.fn(), request: vi.fn() }));
vi.mock('@/lib/hooks/useApi', () => ({ useApi: () => ({ get: api.get, request: api.request }) }));

import { DefinitionsForm } from '@/components/diagnostics/DefinitionsForm';
import { PHRASES } from '@/components/diagnostics/experiments/phrases';

const loaded = {
  connectionScopeId: 'scope-1',
  version: 3,
  definitions: { excludedItemTypes: ['Epic'] },
  statuses: [
    { id: 's-todo', name: 'To Do', stage: 'not_started' },
    { id: 's-active', name: 'In Progress', stage: 'active' },
    { id: 's-done', name: 'Done', stage: 'terminal' },
  ],
};

beforeEach(() => {
  api.get.mockReset().mockResolvedValue({ status: 200, data: loaded });
  api.request.mockReset();
});

describe('DefinitionsForm', () => {
  it('lists the board statuses with ID and stage hint, nothing ticked by default, with the approved help', async () => {
    render(<DefinitionsForm scopeId="scope-1" />);
    const group = await screen.findByRole('group', { name: 'Backlog status set' });
    const boxes = within(group).getAllByRole('checkbox');
    expect(boxes).toHaveLength(3);
    for (const box of boxes) expect(box).not.toBeChecked();
    expect(within(group).getByText(/not started, Jira ID s-todo/)).toBeInTheDocument();
    expect(screen.getByText(PHRASES.backlogSetHelp)).toBeInTheDocument();
  });

  it('uses native, focusable controls so every action works from the keyboard', async () => {
    api.request.mockResolvedValue({ status: 200, data: { ...loaded, version: 4 } });
    render(<DefinitionsForm scopeId="scope-1" />);
    const backlog = await screen.findByRole('group', { name: 'Backlog status set' });
    const todo = within(backlog).getByRole('checkbox', { name: /To Do/ });
    // Native checkbox and submit button: the browser handles Space and Enter, and both take focus.
    todo.focus();
    expect(todo).toHaveFocus();
    fireEvent.click(todo);
    expect(todo).toBeChecked();
    const save = screen.getByRole('button', { name: 'Save definitions' });
    expect(save.tagName).toBe('BUTTON');
    expect(save).toHaveAttribute('type', 'submit');
    save.focus();
    expect(save).toHaveFocus();
    fireEvent.click(save);
    await waitFor(() => expect(api.request).toHaveBeenCalledTimes(1));
    const [url, init] = api.request.mock.calls[0] ?? [];
    expect(url).toBe('/api/diagnostics/connection-scopes/scope-1/definitions');
    expect(init.method).toBe('PUT');
    expect(JSON.parse(init.body)).toEqual({
      baseVersion: 3,
      definitions: { excludedItemTypes: ['Epic'], backlogStatusIds: ['s-todo'] },
    });
    expect(await screen.findByText(/Saved as version 4/)).toBeInTheDocument();
  });

  it('shows field-level errors next to the field and announces the count', async () => {
    api.request.mockResolvedValue({
      status: 400,
      error: {
        code: 'VALIDATION_ERROR',
        message: 'Invalid input',
        details: [{ path: ['blockingRecordedSince'], message: 'blockingRecordedSince must be a valid YYYY-MM-DD date' }],
      },
    });
    render(<DefinitionsForm scopeId="scope-1" />);
    fireEvent.change(await screen.findByLabelText('Blocking recorded since'), { target: { value: 'tomorrow' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save definitions' }));
    const input = await screen.findByLabelText('Blocking recorded since');
    expect(input).toHaveAttribute('aria-invalid', 'true');
    expect(screen.getByRole('status')).toHaveTextContent('Not saved. 1 field need');
    expect(screen.getAllByRole('alert')[0]).toHaveTextContent('must be a valid YYYY-MM-DD date');
  });

  it('shows a version conflict and offers a reload', async () => {
    api.request.mockResolvedValue({
      status: 409,
      error: { code: 'CONFIG_CONFLICT', message: 'Conflict', details: { currentVersion: 5 } },
    });
    render(<DefinitionsForm scopeId="scope-1" />);
    fireEvent.click(await screen.findByRole('button', { name: 'Save definitions' }));
    expect(await screen.findByText(/The current version is 5/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Reload current version' })).toBeInTheDocument();
  });

  it('points to the mapping when no configuration is saved yet', async () => {
    api.get.mockResolvedValue({ status: 404, error: { code: 'NOT_FOUND', message: 'Resource not found' } });
    render(<DefinitionsForm scopeId="scope-1" />);
    expect(await screen.findByRole('alert')).toHaveTextContent('Save the status mapping first');
    expect(screen.getByRole('link', { name: 'Go to mapping' })).toBeInTheDocument();
  });
});

describe('DefinitionsForm retro point', () => {
  const calendar = { timezone: 'Africa/Johannesburg', workingWeekdays: [1, 2, 3, 4, 5], holidays: [] as string[] };
  const snapshotList = {
    snapshots: [
      {
        id: 'snap-1',
        iterationId: '9001',
        iterationName: 'Synthetic Sprint One',
        iterationStart: '2026-11-23T06:00:00.000Z',
        iterationEnd: '2026-12-04T15:00:00.000Z',
        revision: 1,
        asOf: '2026-12-04T09:00:00.000Z',
        asOfMode: 'completion',
        timezone: 'Africa/Johannesburg',
        qualityState: 'complete',
        continuityFlags: [],
        publishedAt: null,
        gapBefore: null,
      },
    ],
    gapsAvailable: true,
  };
  function serve(definitions: Record<string, unknown> = {}) {
    api.get.mockImplementation(async (url: string) =>
      url.endsWith('/snapshots')
        ? { status: 200, data: snapshotList }
        : { status: 200, data: { ...loaded, ...calendar, definitions } },
    );
  }

  it('starts as Not set, with no day or time fields, and sends no retro point', async () => {
    serve();
    api.request.mockResolvedValue({ status: 200, data: { ...loaded, version: 4 } });
    render(<DefinitionsForm scopeId="scope-1" />);
    const select = (await screen.findByLabelText('Counted from')) as HTMLSelectElement;
    expect(select.value).toBe('');
    expect(screen.getByRole('option', { name: 'Not set' })).toBeInTheDocument();
    expect(screen.queryByLabelText('Working day')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Save definitions' }));
    await waitFor(() => expect(api.request).toHaveBeenCalled());
    expect(JSON.parse(api.request.mock.calls[0]?.[1].body).definitions).not.toHaveProperty('retroPoint');
  });

  it('sets a rule, explains the day in plain words and saves it', async () => {
    serve();
    api.request.mockResolvedValue({ status: 200, data: { ...loaded, version: 4 } });
    render(<DefinitionsForm scopeId="scope-1" />);
    fireEvent.change(await screen.findByLabelText('Counted from'), { target: { value: 'before_sprint_end' } });
    expect(screen.getByText(/0 = the last working day/)).toBeInTheDocument();
    fireEvent.change(screen.getByLabelText('Working day'), { target: { value: '1' } });
    fireEvent.change(screen.getByLabelText('Time'), { target: { value: '11:00' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save definitions' }));
    await waitFor(() => expect(api.request).toHaveBeenCalled());
    expect(JSON.parse(api.request.mock.calls[0]?.[1].body).definitions.retroPoint).toEqual({
      anchor: 'before_sprint_end',
      workingDay: 1,
      time: '11:00',
    });
  });

  it('uses the next-Sprint wording for the forward anchor', async () => {
    serve();
    render(<DefinitionsForm scopeId="scope-1" />);
    fireEvent.change(await screen.findByLabelText('Counted from'), { target: { value: 'after_sprint_end' } });
    expect(
      screen.getByText(/0 = the first working day after the Sprint end, i.e. the first day of the next Sprint/),
    ).toBeInTheDocument();
  });

  it('clears a saved rule by choosing Not set', async () => {
    serve({ retroPoint: { anchor: 'after_sprint_end', workingDay: 0, time: '09:15' } });
    api.request.mockResolvedValue({ status: 200, data: { ...loaded, version: 4 } });
    render(<DefinitionsForm scopeId="scope-1" />);
    const select = (await screen.findByLabelText('Counted from')) as HTMLSelectElement;
    expect(select.value).toBe('after_sprint_end');
    expect((screen.getByLabelText('Working day') as HTMLInputElement).value).toBe('0');
    fireEvent.change(select, { target: { value: '' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save definitions' }));
    await waitFor(() => expect(api.request).toHaveBeenCalled());
    expect(JSON.parse(api.request.mock.calls[0]?.[1].body).definitions).not.toHaveProperty('retroPoint');
  });

  it('shows field-level errors next to the day and the time', async () => {
    serve({ retroPoint: { anchor: 'before_sprint_end', workingDay: 1, time: '11:00' } });
    api.request.mockResolvedValue({
      status: 400,
      error: {
        code: 'VALIDATION_ERROR',
        message: 'Invalid input',
        details: [
          { path: ['retroPoint', 'workingDay'], message: 'Working day must be 0 to 9' },
          { path: ['retroPoint', 'time'], message: 'Time must be HH:MM (24-hour)' },
        ],
      },
    });
    render(<DefinitionsForm scopeId="scope-1" />);
    fireEvent.change(await screen.findByLabelText('Working day'), { target: { value: '12' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save definitions' }));
    await waitFor(() => expect(screen.getByLabelText('Working day')).toHaveAttribute('aria-invalid', 'true'));
    expect(screen.getByLabelText('Time')).toHaveAttribute('aria-invalid', 'true');
    expect(screen.getByText('Working day must be 0 to 9')).toBeInTheDocument();
    expect(screen.getByText('Time must be HH:MM (24-hour)')).toBeInTheDocument();
  });

  it('previews the retro point for recent Sprints from stored dates, in the business timezone', async () => {
    serve({ retroPoint: { anchor: 'before_sprint_end', workingDay: 1, time: '11:00' } });
    render(<DefinitionsForm scopeId="scope-1" />);
    expect(await screen.findByText('Retro point for recent Sprints')).toBeInTheDocument();
    expect(
      await screen.findByText('Synthetic Sprint One: Thu 3 Dec 2026 11:00 (Africa/Johannesburg)'),
    ).toBeInTheDocument();
  });

  it('previews the fallback reason when the retro point is before the Sprint start', async () => {
    serve({ retroPoint: { anchor: 'before_sprint_end', workingDay: 9, time: '11:00' } });
    api.get.mockImplementation(async (url: string) =>
      url.endsWith('/snapshots')
        ? { status: 200, data: { ...snapshotList, snapshots: [{ ...snapshotList.snapshots[0], iterationStart: '2026-12-02T06:00:00.000Z' }] } }
        : { status: 200, data: { ...loaded, ...calendar, definitions: { retroPoint: { anchor: 'before_sprint_end', workingDay: 9, time: '11:00' } } } },
    );
    render(<DefinitionsForm scopeId="scope-1" />);
    expect(
      await screen.findByText(/Synthetic Sprint One: The retro point is before the Sprint started/),
    ).toBeInTheDocument();
  });
});
