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
    expect(within(group).getByText(/ID s-todo, mapped as not_started/)).toBeInTheDocument();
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
