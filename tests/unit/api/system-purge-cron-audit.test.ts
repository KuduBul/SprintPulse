/**
 * daily-purge-cron-fix task 3.12: an authorized cron GET writes exactly one DATA_PURGED
 * audit entry. Uses the real route and the real retentionService.purge(); only the db
 * client and the auditLogger are mocked (pattern from tests/unit/services/retentionService.test.ts).
 *
 * **Validates: Requirements 2.5**
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { randomBytes } from 'crypto';

const { mockDb, mockLogger } = vi.hoisted(() => ({
  mockDb: {
    response: { deleteMany: vi.fn() },
    auditLog: { deleteMany: vi.fn() },
    poll: { findMany: vi.fn(), deleteMany: vi.fn() },
    question: { deleteMany: vi.fn() },
  },
  mockLogger: { log: vi.fn() },
}));

vi.mock('@/lib/config', () => ({
  config: { RETENTION_RESPONSES_DAYS: 90, RETENTION_AUDIT_DAYS: 365 },
}));

vi.mock('@/lib/db/client', () => ({ prisma: mockDb }));

vi.mock('@/lib/services/auditLogger', () => ({
  auditLogger: mockLogger,
  createAuditLogger: () => mockLogger,
}));

// The POST handler is wrapped in withAuth; avoid loading the Supabase server client.
vi.mock('@/middleware/authGuard', () => ({
  withAuth: (handler: Function) => handler,
}));

import { GET } from '@/app/api/system/purge/route';

describe('cron GET /api/system/purge audit logging (real purge, mocked db)', () => {
  const originalSecret = process.env.CRON_SECRET;

  beforeEach(() => {
    vi.clearAllMocks();
    mockDb.response.deleteMany.mockResolvedValue({ count: 3 });
    mockDb.auditLog.deleteMany.mockResolvedValue({ count: 2 });
    mockDb.poll.findMany.mockResolvedValue([{ id: 'poll-1' }]);
    mockDb.poll.deleteMany.mockResolvedValue({ count: 1 });
    mockDb.question.deleteMany.mockResolvedValue({ count: 4 });
    mockLogger.log.mockResolvedValue(undefined);
  });

  afterEach(() => {
    if (originalSecret === undefined) delete process.env.CRON_SECRET;
    else process.env.CRON_SECRET = originalSecret;
  });

  it('logs exactly one DATA_PURGED entry for an authorized GET', async () => {
    const secret = randomBytes(24).toString('hex');
    process.env.CRON_SECRET = secret;

    const res = await GET(
      new Request('http://localhost/api/system/purge', {
        headers: { authorization: `Bearer ${secret}` },
      })
    );

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      responsesDeleted: 3,
      auditLogsDeleted: 2,
      pollsHardDeleted: 1,
    });

    // Exactly one logger call overall, and it is the DATA_PURGED entry (no duplicate).
    expect(mockLogger.log).toHaveBeenCalledTimes(1);
    const purgedCalls = mockLogger.log.mock.calls.filter(
      ([entry]) => entry?.action === 'DATA_PURGED'
    );
    expect(purgedCalls).toHaveLength(1);
    expect(purgedCalls[0][0]).toEqual({
      action: 'DATA_PURGED',
      actor: 'system',
      metadata: { responsesDeleted: 3, auditLogsDeleted: 2, pollsHardDeleted: 1 },
    });
  });
});
