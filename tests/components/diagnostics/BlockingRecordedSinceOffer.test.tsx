/**
 * Component tests for the `blockingRecordedSince` offer
 * (flow-experiment-support task 14.7; R15.7). Synthetic data only.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { useState } from 'react';

const api = vi.hoisted(() => ({ get: vi.fn(), request: vi.fn() }));
vi.mock('@/lib/hooks/useApi', () => ({ useApi: () => ({ get: api.get, request: api.request }) }));

import { BlockingRecordedSinceOffer } from '@/components/diagnostics/experiments/BlockingRecordedSinceOffer';
import { PHRASES } from '@/components/diagnostics/experiments/phrases';

const DEFINITIONS_URL = '/api/diagnostics/connection-scopes/scope-1/definitions';
const START = '2030-03-05T08:00:00.000Z';

const loaded = (definitions: Record<string, unknown> = { excludedItemTypes: ['Epic'] }, version = 4) => ({
  status: 200,
  data: { connectionScopeId: 'scope-1', version, definitions, statuses: [], timezone: 'UTC' },
});

/** A host with an opener button, like the setup screen's status control. */
function Host({
  onClose,
  starts = [START],
}: {
  onClose: (outcome: string, message: string) => void;
  starts?: (string | undefined)[];
}) {
  const [open, setOpen] = useState(false);
  return (
    <>
      <button type="button" onClick={() => setOpen(true)}>
        Update status
      </button>
      {open && (
        <BlockingRecordedSinceOffer
          scopeId="scope-1"
          experimentStartTimes={starts}
          onClose={(outcome, message) => {
            setOpen(false);
            onClose(outcome, message);
          }}
        />
      )}
    </>
  );
}

async function openDialog(onClose = vi.fn(), starts?: (string | undefined)[]) {
  render(<Host onClose={onClose} {...(starts ? { starts } : {})} />);
  const opener = screen.getByRole('button', { name: 'Update status' });
  opener.focus();
  fireEvent.click(opener);
  return { onClose, opener };
}

beforeEach(() => {
  api.get.mockReset().mockResolvedValue(loaded());
  api.request.mockReset().mockResolvedValue({ status: 200, data: loaded().data });
});

describe('BlockingRecordedSinceOffer', () => {
  it('offers the first experiment start date with the approved wording, word for word', async () => {
    await openDialog();
    const dialog = await screen.findByRole('dialog', { name: 'Record blocking from a start date?' });
    expect(dialog).toHaveAttribute('aria-modal', 'true');
    expect(dialog).toHaveTextContent(PHRASES.blockingRecordedSinceOffer);
    expect(screen.getByLabelText('Blocking recorded since')).toHaveValue('2030-03-05');
    expect(api.get).toHaveBeenCalledWith(DEFINITIONS_URL);
    // Offering changes nothing.
    expect(api.request).not.toHaveBeenCalled();
  });

  it('uses the earliest of several experiment starts', async () => {
    await openDialog(vi.fn(), ['2030-03-19T08:00:00.000Z', START, undefined]);
    expect(await screen.findByLabelText('Blocking recorded since')).toHaveValue('2030-03-05');
  });

  it('Accept saves exactly one new version with the chosen date', async () => {
    const { onClose } = await openDialog();
    const input = await screen.findByLabelText('Blocking recorded since');
    fireEvent.change(input, { target: { value: '2030-03-07' } });
    fireEvent.click(screen.getByRole('button', { name: 'Accept and save' }));

    await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1));
    expect(api.request).toHaveBeenCalledTimes(1);
    const [url, init] = api.request.mock.calls[0] ?? [];
    expect(url).toBe(DEFINITIONS_URL);
    expect(init.method).toBe('PUT');
    expect(JSON.parse(init.body)).toEqual({
      baseVersion: 4,
      definitions: { excludedItemTypes: ['Epic'], blockingRecordedSince: '2030-03-07' },
    });
    expect(onClose).toHaveBeenCalledWith('accepted', expect.stringContaining('2030-03-07'));
  });

  it('Decline changes nothing', async () => {
    const { onClose } = await openDialog();
    await screen.findByRole('dialog');
    fireEvent.click(screen.getByRole('button', { name: 'Decline' }));
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(onClose).toHaveBeenCalledWith('declined', expect.any(String));
    expect(api.request).not.toHaveBeenCalled();
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
  });

  it('makes no offer when the date is already set on or before the default', async () => {
    for (const saved of ['2030-03-05', '2030-01-01']) {
      api.get.mockResolvedValue(loaded({ blockingRecordedSince: saved }));
      const { onClose } = await openDialog();
      await waitFor(() => expect(onClose).toHaveBeenCalledWith('skipped', ''));
      expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
      expect(api.request).not.toHaveBeenCalled();
      document.body.innerHTML = '';
    }
  });

  it('still offers when the saved date is later than the default', async () => {
    api.get.mockResolvedValue(loaded({ blockingRecordedSince: '2030-04-01' }));
    await openDialog();
    expect(await screen.findByRole('dialog')).toBeInTheDocument();
    expect(screen.getByLabelText('Blocking recorded since')).toHaveValue('2030-03-05');
  });

  it('shows a stale baseVersion as a conflict, saves nothing and offers a reload', async () => {
    api.request.mockResolvedValue({
      status: 409,
      error: { code: 'CONFIG_CONFLICT', message: 'Conflict', details: { currentVersion: 6 } },
    });
    const { onClose } = await openDialog();
    await screen.findByRole('dialog');
    fireEvent.click(screen.getByRole('button', { name: 'Accept and save' }));

    expect(await screen.findByRole('alert')).toHaveTextContent(/changed by another save/);
    expect(onClose).not.toHaveBeenCalled();
    expect(screen.getByRole('button', { name: 'Accept and save' })).toBeDisabled();

    // Reload re-reads the current version; the offer is made against it.
    api.get.mockResolvedValue(loaded({ excludedItemTypes: ['Epic'] }, 6));
    fireEvent.click(screen.getByRole('button', { name: 'Reload definitions' }));
    await waitFor(() => expect(api.get).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(screen.getByRole('button', { name: 'Accept and save' })).toBeEnabled());
    api.request.mockResolvedValue({ status: 200, data: loaded().data });
    fireEvent.click(screen.getByRole('button', { name: 'Accept and save' }));
    await waitFor(() => expect(onClose).toHaveBeenCalledWith('accepted', expect.any(String)));
    expect(JSON.parse(api.request.mock.calls[1]?.[1].body).baseVersion).toBe(6);
  });

  it('rejects a malformed date locally without a request', async () => {
    await openDialog();
    const input = await screen.findByLabelText('Blocking recorded since');
    fireEvent.change(input, { target: { value: '' } });
    fireEvent.click(screen.getByRole('button', { name: 'Accept and save' }));
    expect(await screen.findByRole('alert')).toHaveTextContent(/year-month-day/);
    expect(api.request).not.toHaveBeenCalled();
  });

  it('reports a read failure instead of failing silently', async () => {
    api.get.mockResolvedValue({ status: 500, error: { code: 'INTERNAL_ERROR', message: 'x' } });
    const { onClose } = await openDialog();
    await waitFor(() =>
      expect(onClose).toHaveBeenCalledWith('error', expect.stringContaining('no offer was made')),
    );
  });
});

describe('dialog focus management and keyboard', () => {
  it('moves focus into the dialog, wraps Tab, declines on Escape and returns focus to the opener', async () => {
    const { onClose, opener } = await openDialog();
    const dialog = await screen.findByRole('dialog');
    const heading = screen.getByRole('heading', { name: 'Record blocking from a start date?' });
    await waitFor(() => expect(heading).toHaveFocus());

    const accept = screen.getByRole('button', { name: 'Accept and save' });
    const decline = screen.getByRole('button', { name: 'Decline' });

    // Tab on the last control wraps to the first; Shift+Tab on the first wraps to the last.
    decline.focus();
    fireEvent.keyDown(dialog, { key: 'Tab' });
    expect(screen.getByLabelText('Blocking recorded since')).toHaveFocus();
    fireEvent.keyDown(dialog, { key: 'Tab', shiftKey: true });
    expect(decline).toHaveFocus();
    expect(accept).toBeInTheDocument();

    fireEvent.keyDown(dialog, { key: 'Escape' });
    expect(onClose).toHaveBeenCalledWith('declined', expect.any(String));
    expect(api.request).not.toHaveBeenCalled();
    await waitFor(() => expect(opener).toHaveFocus());
  });

  it('uses native buttons and a labelled date input, so it works from the keyboard', async () => {
    await openDialog();
    await screen.findByRole('dialog');
    for (const name of ['Accept and save', 'Decline']) {
      const button = screen.getByRole('button', { name });
      expect(button.tagName).toBe('BUTTON');
      expect(button).toHaveAttribute('type', 'button');
    }
    expect(screen.getByLabelText('Blocking recorded since')).toHaveAttribute('type', 'date');
  });
});
