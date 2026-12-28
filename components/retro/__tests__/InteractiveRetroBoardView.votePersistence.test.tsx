import { describe, it, expect, beforeEach, vi } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { InteractiveRetroBoardView } from '../InteractiveRetroBoardView';
import { BoardView, BoardLaneView, BoardCardView } from '@/lib/services/retroService';

/**
 * Regression tests for "my vote disappeared a few seconds after I clicked".
 * The participant page replaces the board every 3 seconds. A snapshot that does
 * not yet show my vote (stale read, another participant's change, a new card)
 * must not undo a vote the server has accepted. Synthetic data only.
 */

const mockPost = vi.fn();
const mockRequest = vi.fn();

vi.mock('@/lib/hooks/useApi', () => ({
  useApi: () => ({ post: mockPost, patch: vi.fn(), request: mockRequest, get: vi.fn(), del: vi.fn(), isLoaded: true }),
}));
vi.mock('@/lib/hooks/useParticipantToken', () => ({
  useParticipantToken: () => ({
    getParticipant: () => ({ name: 'Alice', token: 'tok-alice' }),
    createParticipant: vi.fn(),
    hasParticipant: vi.fn(),
    updateName: vi.fn(),
    getToken: vi.fn(),
  }),
}));

function card(id: string, overrides: Partial<BoardCardView> = {}): BoardCardView {
  return {
    id,
    laneId: 'lane-1',
    text: `Card ${id}`,
    authorToken: null,
    authorName: null,
    isOwn: false,
    voteCount: 0,
    hasVoted: false,
    createdAt: new Date('2024-01-01T10:00:00Z'),
    ...overrides,
  };
}

function board(cards: BoardCardView[]): BoardView {
  const lane: BoardLaneView = {
    id: 'lane-1',
    title: 'Start',
    displayOrder: 1,
    position: null,
    icon: null,
    color: null,
    cardCount: cards.length,
    cards,
  };
  return {
    id: 'board-1',
    pollId: 'poll-1',
    template: 'start_stop_continue',
    phase: 'vote',
    votesPerUser: 3,
    backgroundImage: null,
    lanes: [lane],
  } as BoardView;
}

function setDesktopViewport() {
  Object.defineProperty(window, 'innerWidth', { value: 1024, writable: true });
  Object.defineProperty(window, 'matchMedia', {
    writable: true,
    value: (query: string) => ({
      matches: query === '(min-width: 768px)',
      media: query,
      onchange: null,
      addEventListener: () => {},
      removeEventListener: () => {},
      dispatchEvent: () => false,
      addListener: () => {},
      removeListener: () => {},
    }),
  });
}

async function voteOnC1(initial: BoardView) {
  const view = render(<InteractiveRetroBoardView board={initial} boardId="board-1" />);
  fireEvent.click(screen.getAllByRole('button', { name: 'Vote for this card' })[0]);
  await waitFor(() => expect(mockPost).toHaveBeenCalled());
  return view;
}

describe('retro vote persistence across board refreshes', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    setDesktopViewport();
    mockPost.mockResolvedValue({ status: 204 });
    mockRequest.mockResolvedValue({ status: 204 });
  });

  it('keeps my vote when a refresh arrives that does not show it yet', async () => {
    const view = await voteOnC1(board([card('c1', { voteCount: 1 })]));
    expect(screen.getByLabelText('2 votes')).toBeInTheDocument();

    // Stale read: same card, my vote not visible, nothing changed.
    view.rerender(<InteractiveRetroBoardView board={board([card('c1', { voteCount: 1 })])} boardId="board-1" />);
    expect(screen.getByLabelText('2 votes')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Remove vote from this card' })).toBeInTheDocument();
  });

  it('keeps my vote when the refresh shows another participant\'s vote but not mine', async () => {
    const view = await voteOnC1(board([card('c1', { voteCount: 1 })]));
    view.rerender(<InteractiveRetroBoardView board={board([card('c1', { voteCount: 2 })])} boardId="board-1" />);
    expect(screen.getByLabelText('3 votes')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Remove vote from this card' })).toBeInTheDocument();
  });

  it('keeps my vote when a new card appears in the refresh', async () => {
    const view = await voteOnC1(board([card('c1', { voteCount: 0 })]));
    view.rerender(
      <InteractiveRetroBoardView board={board([card('c1', { voteCount: 0 }), card('c2')])} boardId="board-1" />,
    );
    expect(screen.getAllByLabelText('1 vote').length).toBeGreaterThan(0);
    expect(screen.getByRole('button', { name: 'Remove vote from this card' })).toBeInTheDocument();
  });

  it('does not count my vote twice once the server shows it', async () => {
    const view = await voteOnC1(board([card('c1', { voteCount: 1 })]));
    view.rerender(
      <InteractiveRetroBoardView board={board([card('c1', { voteCount: 2, hasVoted: true })])} boardId="board-1" />,
    );
    expect(screen.getByLabelText('2 votes')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Remove vote from this card' })).toBeInTheDocument();
  });

  it('shows the vote as removed and restores the count when the server rejects it', async () => {
    mockPost.mockResolvedValue({ status: 409, error: { message: 'cap' } });
    render(<InteractiveRetroBoardView board={board([card('c1', { voteCount: 1 })])} boardId="board-1" />);
    fireEvent.click(screen.getByRole('button', { name: 'Vote for this card' }));
    await waitFor(() => expect(screen.getByLabelText('1 vote')).toBeInTheDocument());
    expect(screen.getByRole('button', { name: 'Vote for this card' })).toBeInTheDocument();
  });
});
