import { describe, it, expect, vi, beforeEach } from 'vitest';
import { createRetentionService, buildPurgeCriteria } from '@/lib/services/retentionService';

vi.mock('@/lib/config', () => ({
  config: { RETENTION_RESPONSES_DAYS: 90, RETENTION_AUDIT_DAYS: 365 },
}));
vi.mock('@/lib/db/client', () => ({ prisma: {} }));

/** Validates: Requirements 2.7, 2.8 */
describe('RetentionService.countPurgeable', () => {
  const now = new Date('2025-06-15T12:00:00.000Z');
  const criteria = buildPurgeCriteria(now, { responsesDays: 90, auditDays: 365 });
  let mockDb: any;
  let mockLogger: any;

  const writeFns = () => [
    mockDb.response.deleteMany, mockDb.response.update, mockDb.response.updateMany,
    mockDb.auditLog.deleteMany, mockDb.auditLog.update, mockDb.auditLog.updateMany,
    mockDb.poll.deleteMany, mockDb.poll.update, mockDb.poll.updateMany,
    mockDb.question.deleteMany, mockDb.question.update, mockDb.question.updateMany,
    mockDb.$transaction, mockLogger.log,
  ];

  const model = () => ({
    count: vi.fn(),
    findMany: vi.fn(),
    deleteMany: vi.fn(),
    update: vi.fn(),
    updateMany: vi.fn(),
  });

  beforeEach(() => {
    mockDb = {
      response: model(),
      auditLog: model(),
      poll: model(),
      question: model(),
      $transaction: vi.fn(),
    };
    mockLogger = { log: vi.fn() };
  });

  it('returns counts and cascade from a seeded fixture without writing or logging', async () => {
    // Age-based counts first, then cascade counts (call order matches implementation)
    mockDb.response.count.mockResolvedValueOnce(12).mockResolvedValueOnce(4);
    mockDb.auditLog.count.mockResolvedValueOnce(7).mockResolvedValueOnce(2);
    mockDb.poll.findMany.mockResolvedValue([{ id: 'p1' }, { id: 'p2' }, { id: 'p3' }]);
    mockDb.question.count.mockResolvedValue(9);

    const result = await createRetentionService(mockDb, mockLogger).countPurgeable(now);

    expect(result).toEqual({
      dryRun: true,
      counts: { responsesDeleted: 12, auditLogsDeleted: 7, pollsHardDeleted: 3 },
      cascade: { responses: 4, auditLogs: 2, questions: 9 },
      cutoffs: {
        responseCutoff: criteria.responseCutoff,
        auditLogCutoff: criteria.auditLogCutoff,
        pollHardDeleteCutoff: criteria.pollHardDeleteCutoff,
      },
    });

    // Same filters as purge()
    expect(mockDb.response.count).toHaveBeenNthCalledWith(1, { where: criteria.responsesWhere });
    expect(mockDb.auditLog.count).toHaveBeenNthCalledWith(1, { where: criteria.auditLogsWhere });
    expect(mockDb.poll.findMany).toHaveBeenCalledWith({
      where: criteria.pollsToHardDeleteWhere,
      select: { id: true },
    });
    const ids = ['p1', 'p2', 'p3'];
    expect(mockDb.response.count).toHaveBeenNthCalledWith(2, {
      where: { pollId: { in: ids }, createdAt: { gte: criteria.responseCutoff } },
    });
    expect(mockDb.auditLog.count).toHaveBeenNthCalledWith(2, {
      where: { pollId: { in: ids }, createdAt: { gte: criteria.auditLogCutoff } },
    });
    expect(mockDb.question.count).toHaveBeenCalledWith({ where: { pollId: { in: ids } } });

    for (const fn of writeFns()) expect(fn).not.toHaveBeenCalled();
  });

  it('empty pollIds gives zero cascade counts and issues no cascade queries', async () => {
    mockDb.response.count.mockResolvedValue(5);
    mockDb.auditLog.count.mockResolvedValue(1);
    mockDb.poll.findMany.mockResolvedValue([]);

    const result = await createRetentionService(mockDb, mockLogger).countPurgeable(now);

    expect(result.dryRun).toBe(true);
    expect(result.counts).toEqual({ responsesDeleted: 5, auditLogsDeleted: 1, pollsHardDeleted: 0 });
    expect(result.cascade).toEqual({ responses: 0, auditLogs: 0, questions: 0 });
    expect(mockDb.response.count).toHaveBeenCalledTimes(1);
    expect(mockDb.auditLog.count).toHaveBeenCalledTimes(1);
    expect(mockDb.question.count).not.toHaveBeenCalled();
    for (const fn of writeFns()) expect(fn).not.toHaveBeenCalled();
  });
});
