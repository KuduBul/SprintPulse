/**
 * discussionRetroService: ownership, lanes and starter cards, and one
 * transaction for poll + board + lanes + cards + audit rows. Synthetic data.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';

const h = vi.hoisted(() => {
  const tx = {
    poll: { create: vi.fn() },
    retroBoard: { create: vi.fn() },
    retroLane: { createMany: vi.fn(), findMany: vi.fn() },
    retroCard: { createMany: vi.fn() },
  };
  return {
    tx,
    prisma: {
      $transaction: vi.fn(),
      flowExperiment: { findFirst: vi.fn() },
      flowExperimentIteration: { findFirst: vi.fn() },
      connectionScope: { findFirst: vi.fn() },
      team: { findFirst: vi.fn() },
    },
    auditLog: vi.fn(),
  };
});

vi.mock('@/lib/db/client', () => ({ prisma: h.prisma }));
vi.mock('@/lib/services/auditLogger', () => ({ auditLogger: { log: h.auditLog } }));

import { createDiscussionRetroService, TeamNotOwnedError } from '@/lib/services/discussionRetroService';
import { NotFoundError } from '@/lib/api/diagnosticsGuard';
import { STARTER_AUTHOR_TOKEN } from '@/lib/services/retroService';

const USER = 'user-1';
const BODY = {
  iterationId: 'it-2',
  sprintName: 'Sprint B',
  categories: [
    { category: 'Carryover' as const, ticketKeys: ['TST-1', 'TST-2'] },
    { category: 'Other' as const, ticketKeys: ['TST-3'] },
  ],
};

beforeEach(() => {
  vi.clearAllMocks();
  h.prisma.$transaction.mockImplementation(async (fn: (tx: unknown) => unknown) => fn(h.tx));
  h.prisma.flowExperiment.findFirst.mockResolvedValue({ id: 'exp-1', connectionScopeId: 'scope-1' });
  h.prisma.flowExperimentIteration.findFirst.mockResolvedValue({ id: 'row-1' });
  h.prisma.connectionScope.findFirst.mockResolvedValue({ teamId: 'team-1' });
  h.prisma.team.findFirst.mockResolvedValue({ id: 'team-1' });
  h.tx.poll.create.mockImplementation(async ({ data }: { data: Record<string, unknown> }) => ({
    ...data,
    id: 'poll-1',
  }));
  h.tx.retroBoard.create.mockResolvedValue({ id: 'board-1' });
  h.tx.retroLane.findMany.mockResolvedValue([
    { id: 'lane-a', displayOrder: 0 },
    { id: 'lane-b', displayOrder: 1 },
  ]);
  h.auditLog.mockResolvedValue(undefined);
});

describe('createFromSignals', () => {
  it('creates a retro poll, a custom board with one lane per category and one facilitator card per key', async () => {
    const result = await createDiscussionRetroService().createFromSignals(USER, 'exp-1', BODY);

    expect(result).toMatchObject({
      pollId: 'poll-1',
      boardId: 'board-1',
      accessToken: expect.any(String),
      title: 'Discussion signals — Sprint B',
      laneCount: 2,
      cardCount: 3,
    });
    expect(h.tx.poll.create.mock.calls[0]![0].data).toMatchObject({
      type: 'retro',
      teamId: 'team-1',
      userId: USER,
      title: 'Discussion signals — Sprint B',
    });
    expect(h.tx.retroBoard.create.mock.calls[0]![0].data).toMatchObject({
      pollId: 'poll-1',
      template: 'custom',
      phase: 'gather',
    });
    expect(h.tx.retroLane.createMany.mock.calls[0]![0].data.map((l: any) => [l.title, l.displayOrder])).toEqual([
      ['Carryover', 0],
      ['Other', 1],
    ]);
    expect(h.tx.retroCard.createMany.mock.calls[0]![0].data).toEqual([
      { boardId: 'board-1', laneId: 'lane-a', authorToken: STARTER_AUTHOR_TOKEN, authorName: 'Facilitator', text: 'TST-1' },
      { boardId: 'board-1', laneId: 'lane-a', authorToken: STARTER_AUTHOR_TOKEN, authorName: 'Facilitator', text: 'TST-2' },
      { boardId: 'board-1', laneId: 'lane-b', authorToken: STARTER_AUTHOR_TOKEN, authorName: 'Facilitator', text: 'TST-3' },
    ]);
  });

  it('writes both audit rows inside the single transaction, with counts only', async () => {
    await createDiscussionRetroService().createFromSignals(USER, 'exp-1', BODY);

    expect(h.prisma.$transaction).toHaveBeenCalledTimes(1);
    const actions = h.auditLog.mock.calls.map(([entry]) => entry.action);
    expect(actions).toEqual(['POLL_CREATED', 'RETRO_BOARD_CREATED']);
    for (const [, txArg] of h.auditLog.mock.calls) expect(txArg).toBe(h.tx);
    const boardAudit = h.auditLog.mock.calls[1]![0];
    expect(boardAudit).toMatchObject({
      pollId: 'poll-1',
      actor: USER,
      metadata: { boardId: 'board-1', laneCount: 2, starterCardCount: 3, source: 'discussion_signals' },
    });
    expect(JSON.stringify(boardAudit.metadata)).not.toContain('TST-');
  });

  it('rolls back when an audit write fails (nothing is committed outside the transaction)', async () => {
    h.auditLog.mockRejectedValueOnce(new Error('audit down'));
    await expect(createDiscussionRetroService().createFromSignals(USER, 'exp-1', BODY)).rejects.toThrow('audit down');
    expect(h.prisma.$transaction).toHaveBeenCalledTimes(1);
  });

  it('is a not-found for a foreign or missing experiment, before any write', async () => {
    h.prisma.flowExperiment.findFirst.mockResolvedValue(null);
    await expect(createDiscussionRetroService().createFromSignals(USER, 'exp-9', BODY)).rejects.toBeInstanceOf(NotFoundError);
    expect(h.prisma.flowExperiment.findFirst.mock.calls[0]![0].where).toMatchObject({ tenantKey: USER, isDeleted: false });
    expect(h.prisma.$transaction).not.toHaveBeenCalled();
  });

  it('is a not-found when the Iteration is not assigned to the experiment', async () => {
    h.prisma.flowExperimentIteration.findFirst.mockResolvedValue(null);
    await expect(createDiscussionRetroService().createFromSignals(USER, 'exp-1', BODY)).rejects.toBeInstanceOf(NotFoundError);
    expect(h.prisma.$transaction).not.toHaveBeenCalled();
  });

  it('is a not-found when the Connection_Scope is not the caller\'s', async () => {
    h.prisma.connectionScope.findFirst.mockResolvedValue(null);
    await expect(createDiscussionRetroService().createFromSignals(USER, 'exp-1', BODY)).rejects.toBeInstanceOf(NotFoundError);
    expect(h.prisma.connectionScope.findFirst.mock.calls[0]![0].where).toMatchObject({ tenantKey: USER });
  });

  it('refuses a linked team the caller does not own, like POST /api/polls', async () => {
    h.prisma.team.findFirst.mockResolvedValue(null);
    await expect(createDiscussionRetroService().createFromSignals(USER, 'exp-1', BODY)).rejects.toBeInstanceOf(TeamNotOwnedError);
    expect(h.prisma.team.findFirst.mock.calls[0]![0].where).toMatchObject({ id: 'team-1', userId: USER, isDeleted: false });
    expect(h.prisma.$transaction).not.toHaveBeenCalled();
  });

  it('supports all 15 categories as lanes', async () => {
    const { SIGNAL_CATEGORIES } = await import('@/lib/diagnostics/signals/categories');
    h.tx.retroLane.findMany.mockResolvedValue(SIGNAL_CATEGORIES.map((c, i) => ({ id: `l${i}`, displayOrder: i })));
    const result = await createDiscussionRetroService().createFromSignals(USER, 'exp-1', {
      ...BODY,
      categories: SIGNAL_CATEGORIES.map((category) => ({ category, ticketKeys: ['TST-1'] })),
    });
    expect(result.laneCount).toBe(15);
    expect(h.tx.retroLane.createMany.mock.calls[0]![0].data).toHaveLength(15);
  });
});
