import { describe, it, expect, vi, afterEach } from 'vitest';
import fc from 'fast-check';

/**
 * Preservation property tests for retentionService.purge().
 * Pins the pre-refactor query order, `where` objects and the single
 * DATA_PURGED audit entry against an inline copy of the original formulas.
 *
 * **Validates: Requirements 3.1, 3.2, 3.3, 3.4, 3.5**
 */

const mockConfig = vi.hoisted(() => ({
  RETENTION_RESPONSES_DAYS: 90,
  RETENTION_AUDIT_DAYS: 365,
}));

vi.mock('@/lib/config', () => ({ config: mockConfig }));
vi.mock('@/lib/db/client', () => ({ prisma: {} }));

import { createRetentionService } from '@/lib/services/retentionService';

type Call = { model: string; method: string; args: unknown };

interface Counts {
  responses: number;
  auditLogs: number;
  pollIds: string[];
  pollsDeleted: number;
}

/** Recording mock db: every call is appended to `calls` in order. */
function createRecordingDb(counts: Counts) {
  const calls: Call[] = [];
  const rec =
    (model: string, method: string, result: (args: any) => unknown) =>
    async (args: unknown) => {
      calls.push({ model, method, args });
      return result(args);
    };
  // Age-based deletes are the first call on each model; cascade deletes follow.
  let responseCalls = 0;
  let auditCalls = 0;
  const db = {
    response: {
      deleteMany: rec('response', 'deleteMany', () => ({
        count: responseCalls++ === 0 ? counts.responses : 0,
      })),
    },
    auditLog: {
      deleteMany: rec('auditLog', 'deleteMany', () => ({
        count: auditCalls++ === 0 ? counts.auditLogs : 0,
      })),
    },
    poll: {
      findMany: rec('poll', 'findMany', () => counts.pollIds.map((id) => ({ id }))),
      deleteMany: rec('poll', 'deleteMany', () => ({ count: counts.pollsDeleted })),
    },
    question: {
      deleteMany: rec('question', 'deleteMany', () => ({ count: 0 })),
    },
  };
  return { db, calls };
}

/** Inline copy of the pre-refactor cutoff arithmetic and query sequence. */
function expectedCalls(now: Date, responsesDays: number, auditDays: number, pollIds: string[]): Call[] {
  const responseCutoff = new Date(now);
  responseCutoff.setDate(responseCutoff.getDate() - responsesDays);
  const auditLogCutoff = new Date(now);
  auditLogCutoff.setDate(auditLogCutoff.getDate() - auditDays);
  const pollHardDeleteCutoff = new Date(now);
  pollHardDeleteCutoff.setDate(pollHardDeleteCutoff.getDate() - 30);

  const seq: Call[] = [
    { model: 'response', method: 'deleteMany', args: { where: { createdAt: { lt: responseCutoff } } } },
    { model: 'auditLog', method: 'deleteMany', args: { where: { createdAt: { lt: auditLogCutoff } } } },
    {
      model: 'poll',
      method: 'findMany',
      args: {
        where: { isDeleted: true, type: 'pulse', updatedAt: { lt: pollHardDeleteCutoff } },
        select: { id: true },
      },
    },
  ];
  if (pollIds.length > 0) {
    const inIds = { in: pollIds };
    seq.push(
      { model: 'response', method: 'deleteMany', args: { where: { pollId: inIds } } },
      { model: 'auditLog', method: 'deleteMany', args: { where: { pollId: inIds } } },
      { model: 'question', method: 'deleteMany', args: { where: { pollId: inIds } } },
      { model: 'poll', method: 'deleteMany', args: { where: { id: inIds } } },
    );
  }
  return seq;
}

const nowArb = fc.date({
  min: new Date('2000-01-01T00:00:00Z'),
  max: new Date('2100-01-01T00:00:00Z'),
  noInvalidDate: true,
});
const daysArb = fc.integer({ min: 1, max: 3650 });
const countsArb = fc
  .record({
    responses: fc.nat({ max: 100_000 }),
    auditLogs: fc.nat({ max: 100_000 }),
    pollIds: fc.uniqueArray(fc.uuid(), { maxLength: 5 }),
  })
  .map((c) => ({ ...c, pollsDeleted: c.pollIds.length }));

afterEach(() => {
  vi.useRealTimers();
  mockConfig.RETENTION_RESPONSES_DAYS = 90;
  mockConfig.RETENTION_AUDIT_DAYS = 365;
});

describe('Property 2: Preservation - purge() semantics unchanged', () => {
  it('issues the same ordered (model, method, args) sequence as the pre-refactor formulas', async () => {
    await fc.assert(
      fc.asyncProperty(nowArb, daysArb, daysArb, countsArb, async (now, rDays, aDays, counts) => {
        vi.useFakeTimers();
        vi.setSystemTime(now);
        mockConfig.RETENTION_RESPONSES_DAYS = rDays;
        mockConfig.RETENTION_AUDIT_DAYS = aDays;

        const { db, calls } = createRecordingDb(counts);
        const logger = { log: vi.fn().mockResolvedValue(undefined) };
        const service = createRetentionService(db as any, logger as any);
        await service.purge();

        expect(calls).toEqual(expectedCalls(now, rDays, aDays, counts.pollIds));
      }),
      { numRuns: 100 },
    );
  });

  it('writes exactly one DATA_PURGED entry with actor system and metadata equal to the counts', async () => {
    await fc.assert(
      fc.asyncProperty(nowArb, countsArb, async (now, counts) => {
        vi.useFakeTimers();
        vi.setSystemTime(now);

        const { db } = createRecordingDb(counts);
        const logger = { log: vi.fn().mockResolvedValue(undefined) };
        const service = createRetentionService(db as any, logger as any);
        const result = await service.purge();

        const expected = {
          responsesDeleted: counts.responses,
          auditLogsDeleted: counts.auditLogs,
          pollsHardDeleted: counts.pollsDeleted,
        };
        expect(result).toEqual(expected);
        expect(logger.log).toHaveBeenCalledTimes(1);
        expect(logger.log).toHaveBeenCalledWith({
          action: 'DATA_PURGED',
          actor: 'system',
          metadata: expected,
        });
      }),
      { numRuns: 100 },
    );
  });
});
