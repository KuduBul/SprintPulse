import { PrismaClient, Prisma } from '@prisma/client';
import { prisma } from '@/lib/db/client';

/**
 * All auditable actions in the system.
 */
export type AuditAction =
  | 'POLL_CREATED'
  | 'POLL_UPDATED'
  | 'POLL_DELETED'
  | 'POLL_CLONED'
  | 'QUESTION_CREATED'
  | 'QUESTION_UPDATED'
  | 'QUESTION_DELETED'
  | 'RESPONSES_SUBMITTED'
  | 'RESPONSES_RESET'
  | 'FACILITATOR_SESSION_STARTED'
  | 'FACILITATOR_STATE_UPDATED'
  | 'REVEAL_STAGE_CHANGED'
  | 'VOTING_OPENED'
  | 'VOTING_CLOSED'
  | 'TOKEN_REGENERATED'
  | 'DATA_PURGED'
  | 'RETRO_BOARD_CREATED'
  | 'RETRO_PHASE_CHANGED'
  // Delivery Diagnostics (Jira Evidence Engine), R32.1. Entries set
  // pollId = null and carry tenantKey inside metadata built with
  // `buildAuditMetadata` from `lib/diagnostics/auditMetadata.ts` (R32.8).
  | 'DIAG_CONNECTION_CREATED'
  | 'DIAG_CONNECTION_REAUTHORIZED'
  | 'DIAG_CONNECTION_REVOKED'
  | 'DIAG_CONNECTION_DELETED'
  | 'DIAG_CONNECTION_CREDENTIALS_UNREADABLE'
  | 'DIAG_CONNECTION_REAUTH_REQUIRED'
  | 'DIAG_OAUTH_CALLBACK_REJECTED'
  | 'DIAG_OAUTH_CALLBACK_FAILED'
  | 'DIAG_SCOPE_LINKED'
  | 'DIAG_SCOPE_DELETED'
  | 'DIAG_CONFIG_VERSION_CREATED'
  | 'DIAG_REFRESH_REQUESTED'
  | 'DIAG_JOB_CANCELLED'
  | 'DIAG_REPULL_REQUESTED'
  | 'DIAG_SNAPSHOT_PUBLISHED'
  | 'DIAG_ANNOTATION_CREATED'
  | 'DIAG_RETENTION_RUN'
  | 'DIAG_EXPERIMENT_CREATED'
  | 'DIAG_EXPERIMENT_UPDATED'
  | 'DIAG_EXPERIMENT_ITERATIONS_ASSIGNED'
  | 'DIAG_EXPERIMENT_DELETED'
  | 'DIAG_EXPERIMENT_EXPORTED'
  | 'DIAG_BACKFILL_REQUESTED'
  | 'DIAG_BACKFILL_CANCELLED'
  | 'EVIDENCE_SNAPSHOT_PUBLISHED';

/**
 * An audit log entry to be recorded.
 */
export interface AuditEntry {
  pollId?: string;
  action: AuditAction;
  actor: string;
  metadata?: Record<string, unknown>;
}

/**
 * A Prisma transaction client that can be passed to the audit logger
 * to ensure logging happens within the same transaction as the triggering action.
 */
export type PrismaTransactionClient = Omit<
  PrismaClient,
  '$connect' | '$disconnect' | '$on' | '$transaction' | '$use' | '$extends'
>;

/**
 * Interface for the audit logging service.
 */
export interface AuditLogger {
  log(entry: AuditEntry, tx?: PrismaTransactionClient): Promise<void>;
}

/**
 * A Delivery Diagnostics audit row could not be written (R32.7). Thrown from
 * inside the mutation's transaction so the whole mutation rolls back; routes
 * answer "The operation was not saved". Carries the action name only, never
 * the underlying driver error (which may quote row values).
 */
export class AuditWriteError extends Error {
  readonly code = 'OPERATION_NOT_SAVED' as const;
  readonly action: string;
  constructor(action: string) {
    super('The operation was not saved');
    this.name = 'AuditWriteError';
    this.action = action;
  }
}

/**
 * Creates an audit logger instance that records immutable audit log entries.
 * Entries are stored with a `createdAt` timestamp only (no `updatedAt`).
 * Supports logging within a Prisma transaction for atomicity.
 */
export function createAuditLogger(): AuditLogger {
  return {
    async log(entry: AuditEntry, tx?: PrismaTransactionClient): Promise<void> {
      const client = tx ?? prisma;

      try {
        await client.auditLog.create({
          data: {
            pollId: entry.pollId ?? null,
            action: entry.action,
            actor: entry.actor,
            metadata: entry.metadata as Prisma.InputJsonValue ?? Prisma.JsonNull,
          },
        });
      } catch (error) {
        // Diagnostics mutations surface a typed, secret-free error so the whole
        // transaction rolls back and the route says "not saved" (R32.7).
        // Poll and retro actions keep their original behaviour.
        if (entry.action.startsWith('DIAG_') || entry.action === 'EVIDENCE_SNAPSHOT_PUBLISHED') {
          throw new AuditWriteError(entry.action);
        }
        throw error;
      }
    },
  };
}

/**
 * Singleton audit logger instance for use across the application.
 */
export const auditLogger = createAuditLogger();
