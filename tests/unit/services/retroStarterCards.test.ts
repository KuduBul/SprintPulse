import { describe, it, expect, vi, beforeEach } from 'vitest';

const h = vi.hoisted(() => ({
  prisma: {
    $transaction: vi.fn(),
    retroBoard: { findUnique: vi.fn() },
    retroLane: { findMany: vi.fn() },
    retroCard: { findMany: vi.fn() },
    retroVote: { findMany: vi.fn() },
  },
}));
vi.mock('@/lib/db/client', () => ({ prisma: h.prisma }));
vi.mock('@/lib/services/auditLogger', () => ({ auditLogger: { log: vi.fn().mockResolvedValue(undefined) } }));

import { createRetroService, STARTER_AUTHOR_TOKEN } from '@/lib/services/retroService';

beforeEach(() => vi.clearAllMocks());

describe('createBoard limits and starter cards', () => {
  it('still refuses more than 12 lanes unless the caller raises maxLanes', async () => {
    const lanes = Array.from({ length: 13 }, (_, i) => `L${i}`);
    await expect(createRetroService().createBoard('p', { template: 'custom', lanes })).rejects.toMatchObject({
      code: 'VALIDATION_ERROR',
    });
    await expect(
      createRetroService().createBoard('p', { template: 'custom', lanes: Array.from({ length: 16 }, (_, i) => `L${i}`), maxLanes: 99 }),
    ).rejects.toMatchObject({ code: 'VALIDATION_ERROR' });
  });

  it('rejects a starter card for a lane that does not exist', async () => {
    await expect(
      createRetroService().createBoard('p', { template: 'custom', lanes: ['A'], starterCards: [{ laneIndex: 1, text: 'TST-1' }] }),
    ).rejects.toMatchObject({ code: 'VALIDATION_ERROR' });
    expect(h.prisma.$transaction).not.toHaveBeenCalled();
  });
});

describe('getBoard with starter cards', () => {
  it('shows facilitator starter cards to a participant during gather but hides other participants\' cards and all identities', async () => {
    h.prisma.retroBoard.findUnique.mockResolvedValue({ id: 'b', pollId: 'p', template: 'custom', phase: 'gather', votesPerUser: 3, backgroundImage: null });
    h.prisma.retroLane.findMany.mockResolvedValue([{ id: 'l1', title: 'Carryover', displayOrder: 0, position: null, icon: null, color: null }]);
    h.prisma.retroVote.findMany.mockResolvedValue([]);
    h.prisma.retroCard.findMany.mockResolvedValue([
      { id: 'c1', laneId: 'l1', text: 'TST-1', authorToken: STARTER_AUTHOR_TOKEN, authorName: 'Facilitator', createdAt: new Date() },
      { id: 'c2', laneId: 'l1', text: 'other comment', authorToken: 'someone-else', authorName: 'Other', createdAt: new Date() },
    ]);
    const view = await createRetroService().getBoard('p', { role: 'participant', participantToken: 'me' });
    const cards = view.lanes[0]!.cards;
    expect(cards.map((c) => c.text)).toEqual(['TST-1']);
    expect(cards[0]).toMatchObject({ authorToken: null, authorName: null, isOwn: false });
    expect(view.lanes[0]!.cardCount).toBe(2);
  });
});
