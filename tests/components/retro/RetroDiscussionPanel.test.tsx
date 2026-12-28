import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { RetroDiscussionPanel } from '@/components/retro/RetroDiscussionPanel';

const LANES = [
  { id: 'l1', title: 'Carryover' },
  { id: 'l2', title: 'Scope added mid-sprint' },
  { id: 'l3', title: 'A lane with no point' },
];

const SUMMARY = [
  'Signal,Evidence,Question for the team',
  'Carryover,"Two items rolled over (TST-1, TST-2).",Which items rolled over and why?',
  'Scope added mid-sprint,Three items were added after the start.,What led to the additions?',
].join('\n');

const TICKETS =
  'Ticket key,Signal category,Factual observation,Discussion question,Evidence fields or values,Uncertainty or data gap\nTST-1,Carryover,An observation,A question?,Some evidence,A gap';

function csvFile(text: string, name = 'points.csv') {
  return new File([text], name, { type: 'text/csv' });
}

async function load(text: string) {
  render(<RetroDiscussionPanel lanes={LANES} />);
  fireEvent.change(screen.getByLabelText('Open the discussion points file (CSV)'), {
    target: { files: [csvFile(text)] },
  });
}

afterEach(() => vi.restoreAllMocks());

describe('RetroDiscussionPanel', () => {
  it('shows the Evidence and the Question for the selected lane and counts the matches', async () => {
    await load(SUMMARY);
    expect(await screen.findByText(/Loaded points.csv: 2 points, 2 of 3 lanes match\./)).toBeInTheDocument();
    expect(screen.getByText('Two items rolled over (TST-1, TST-2).')).toBeInTheDocument();
    expect(screen.getByText('Which items rolled over and why?')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Scope added mid-sprint' }));
    expect(screen.getByText('What led to the additions?')).toBeInTheDocument();
    expect(screen.queryByText('Which items rolled over and why?')).toBeNull();
  });

  it('says so when a lane has no matching point', async () => {
    await load(SUMMARY);
    await screen.findByText(/Loaded points.csv/);
    fireEvent.click(screen.getByRole('button', { name: 'A lane with no point (no match)' }));
    expect(screen.getByText('No discussion point in the file matches this lane.')).toBeInTheDocument();
  });

  it('moves between lanes with Next and Previous', async () => {
    await load(SUMMARY);
    await screen.findByText(/Loaded points.csv/);
    fireEvent.click(screen.getAllByRole('button', { name: 'Next lane' })[0]!);
    expect(screen.getByText('What led to the additions?')).toBeInTheDocument();
    fireEvent.click(screen.getAllByRole('button', { name: 'Previous lane' })[0]!);
    expect(screen.getByText('Which items rolled over and why?')).toBeInTheDocument();
  });

  it('refuses a signals file with one row per ticket', async () => {
    await load(TICKETS);
    expect(await screen.findByRole('alert')).toHaveTextContent(/Retrospective summary file/);
    expect(screen.queryByText(/Loaded /)).toBeNull();
  });

  it('presents the topic full screen and closes with Escape', async () => {
    await load(SUMMARY);
    await screen.findByText(/Loaded points.csv/);
    fireEvent.click(screen.getByRole('button', { name: 'Present on screen' }));
    const dialog = screen.getByRole('dialog', { name: 'Discussion point for the room' });
    expect(dialog).toHaveTextContent('Which items rolled over and why?');
    fireEvent.keyDown(window, { key: 'ArrowRight' });
    await waitFor(() => expect(dialog).toHaveTextContent('What led to the additions?'));
    fireEvent.keyDown(window, { key: 'Escape' });
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  });

  it('clears the file text when asked', async () => {
    await load(SUMMARY);
    await screen.findByText(/Loaded points.csv/);
    fireEvent.click(screen.getByRole('button', { name: 'Clear' }));
    expect(screen.queryByText('Which items rolled over and why?')).toBeNull();
    expect(screen.getByLabelText('Open the discussion points file (CSV)')).toBeInTheDocument();
  });

  it('keeps the file text in the tab: no request, no storage write', async () => {
    const fetchSpy = vi.fn();
    vi.stubGlobal('fetch', fetchSpy);
    const setItem = vi.spyOn(Storage.prototype, 'setItem');
    await load(SUMMARY);
    await screen.findByText(/Loaded points.csv/);
    fireEvent.click(screen.getByRole('button', { name: 'Present on screen' }));
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(setItem).not.toHaveBeenCalled();
    vi.unstubAllGlobals();
  });
});
