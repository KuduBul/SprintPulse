import { PrismaClient } from '@prisma/client';
import { prisma } from '@/lib/db/client';
import { config } from '@/lib/config';
import { auditLogger, AuditLogger } from './auditLogger';

/**
 * Result of a retention purge operation.
 */
export interface PurgeResult {
  responsesDeleted: number;
  auditLogsDeleted: number;
  pollsHardDeleted: number;
}

/**
 * Interface for the retention service.
 */
export interface RetentionService {
  purge(): Promise<PurgeResult>;
  /** Read-only dry run: counts what purge() would delete. Never writes or logs. */
  countPurgeable(now?: Date): Promise<PurgeDryRunResult>;
}

/**
 * Result of a read-only dry run. `counts` mirrors PurgeResult; `cascade` is
 * informational (rows the poll cascade would also remove, not already counted).
 */
export interface PurgeDryRunResult {
  dryRun: true;
  counts: PurgeResult;
  cascade: { responses: number; auditLogs: number; questions: number };
  cutoffs: { responseCutoff: Date; auditLogCutoff: Date; pollHardDeleteCutoff: Date };
}

/** Days a soft-deleted pulse poll is kept before it is hard-deleted. */
export const SOFT_DELETED_POLL_GRACE_DAYS = 30;

/**
 * Cutoff dates and Prisma `where` filters shared by the real purge and the dry run.
 */
export interface PurgeCriteria {
  responseCutoff: Date;
  auditLogCutoff: Date;
  pollHardDeleteCutoff: Date;
  responsesWhere: { createdAt: { lt: Date } };
  auditLogsWhere: { createdAt: { lt: Date } };
  pollsToHardDeleteWhere: { isDeleted: true; type: 'pulse'; updatedAt: { lt: Date } };
}

/** Returns a copy of `now` moved back by `days` calendar days. */
function daysBefore(now: Date, days: number): Date {
  const cutoff = new Date(now);
  cutoff.setDate(cutoff.getDate() - days);
  return cutoff;
}

/**
 * Pure: builds purge cutoffs and filters from `now` and the retention windows.
 * No DB or clock access; `now` is not mutated.
 * Retro polls are excluded from hard deletion (Requirement 10.3).
 */
export function buildPurgeCriteria(
  now: Date,
  windows: { responsesDays: number; auditDays: number; pollGraceDays?: number }
): PurgeCriteria {
  const responseCutoff = daysBefore(now, windows.responsesDays);
  const auditLogCutoff = daysBefore(now, windows.auditDays);
  const pollHardDeleteCutoff = daysBefore(
    now,
    windows.pollGraceDays ?? SOFT_DELETED_POLL_GRACE_DAYS
  );

  return {
    responseCutoff,
    auditLogCutoff,
    pollHardDeleteCutoff,
    responsesWhere: { createdAt: { lt: responseCutoff } },
    auditLogsWhere: { createdAt: { lt: auditLogCutoff } },
    pollsToHardDeleteWhere: {
      isDeleted: true,
      type: 'pulse',
      updatedAt: { lt: pollHardDeleteCutoff },
    },
  };
}

/**
 * Creates a retention service instance that purges old data based on configured thresholds.
 *
 * - Responses older than RETENTION_RESPONSES_DAYS (default 90) are deleted
 * - Audit logs older than RETENTION_AUDIT_DAYS (default 365) are deleted
 * - Soft-deleted polls older than 30 days are hard-deleted
 * - Same retention policy applies to both test and real responses
 * - Logs DATA_PURGED action via AuditLogger with counts
 */
export function createRetentionService(
  db: PrismaClient = prisma,
  logger: AuditLogger = auditLogger
): RetentionService {
  return {
    async purge(): Promise<PurgeResult> {
      const { responsesWhere, auditLogsWhere, pollsToHardDeleteWhere } = buildPurgeCriteria(
        new Date(),
        {
          responsesDays: config.RETENTION_RESPONSES_DAYS,
          auditDays: config.RETENTION_AUDIT_DAYS,
        }
      );

      // Delete responses older than retention threshold (both test and real)
      const responsesResult = await db.response.deleteMany({
        where: responsesWhere,
      });

      // Delete audit logs older than retention threshold
      const auditLogsResult = await db.auditLog.deleteMany({
        where: auditLogsWhere,
      });

      // Hard-delete soft-deleted polls older than 30 days
      // First, delete related records for those polls
      // IMPORTANT: Exclude retro polls from purge — retro data persists across
      // sprints (Requirement 10.3). Only pulse polls are purged.
      const pollsToDelete = await db.poll.findMany({
        where: pollsToHardDeleteWhere,
        select: { id: true },
      });

      const pollIds = pollsToDelete.map((p) => p.id);
      let pollsHardDeleted = 0;

      if (pollIds.length > 0) {
        // Delete related responses first
        await db.response.deleteMany({
          where: { pollId: { in: pollIds } },
        });

        // Delete related audit logs
        await db.auditLog.deleteMany({
          where: { pollId: { in: pollIds } },
        });

        // Delete related questions
        await db.question.deleteMany({
          where: { pollId: { in: pollIds } },
        });

        // Hard-delete the polls
        const pollsResult = await db.poll.deleteMany({
          where: { id: { in: pollIds } },
        });

        pollsHardDeleted = pollsResult.count;
      }

      const result: PurgeResult = {
        responsesDeleted: responsesResult.count,
        auditLogsDeleted: auditLogsResult.count,
        pollsHardDeleted,
      };

      // Log the purge action
      await logger.log({
        action: 'DATA_PURGED',
        actor: 'system',
        metadata: {
          responsesDeleted: result.responsesDeleted,
          auditLogsDeleted: result.auditLogsDeleted,
          pollsHardDeleted: result.pollsHardDeleted,
        },
      });

      return result;
    },

    async countPurgeable(now: Date = new Date()): Promise<PurgeDryRunResult> {
      const {
        responseCutoff,
        auditLogCutoff,
        pollHardDeleteCutoff,
        responsesWhere,
        auditLogsWhere,
        pollsToHardDeleteWhere,
      } = buildPurgeCriteria(now, {
        responsesDays: config.RETENTION_RESPONSES_DAYS,
        auditDays: config.RETENTION_AUDIT_DAYS,
      });

      // COUNT/SELECT only — no deletes, updates, transactions or audit entries.
      const responsesDeleted = await db.response.count({ where: responsesWhere });
      const auditLogsDeleted = await db.auditLog.count({ where: auditLogsWhere });
      const pollsToDelete = await db.poll.findMany({
        where: pollsToHardDeleteWhere,
        select: { id: true },
      });
      const pollIds = pollsToDelete.map((p) => p.id);

      // Cascade rows not already counted by the age-based deletes (which run first in purge()).
      let cascade = { responses: 0, auditLogs: 0, questions: 0 };
      if (pollIds.length > 0) {
        cascade = {
          responses: await db.response.count({
            where: { pollId: { in: pollIds }, createdAt: { gte: responseCutoff } },
          }),
          auditLogs: await db.auditLog.count({
            where: { pollId: { in: pollIds }, createdAt: { gte: auditLogCutoff } },
          }),
          questions: await db.question.count({ where: { pollId: { in: pollIds } } }),
        };
      }

      return {
        dryRun: true,
        counts: { responsesDeleted, auditLogsDeleted, pollsHardDeleted: pollIds.length },
        cascade,
        cutoffs: { responseCutoff, auditLogCutoff, pollHardDeleteCutoff },
      };
    },
  };
}

/**
 * Singleton retention service instance for use across the application.
 */
export const retentionService = createRetentionService();
