/**
 * Retention purge DRY RUN runner. Read-only: COUNT/SELECT queries only,
 * no deletes and no audit entry. Launch via `npm run purge:dry-run`
 * (scripts/purge-dry-run.js selects the database); do not run directly.
 */
import { prisma } from '@/lib/db/client';
import { createRetentionService } from '@/lib/services/retentionService';
import { config } from '@/lib/config';

/** Removes credentials from any connection string that appears in a message. */
function redact(message: string): string {
  return message.replace(/([a-z][a-z0-9+.-]*:\/\/)[^@\s/]+@/gi, '$1***@');
}

function day(date: Date): string {
  return date.toISOString().slice(0, 10);
}

async function main(): Promise<void> {
  const target = process.env.PURGE_DRY_RUN_TARGET ?? 'unknown';
  const host = process.env.PURGE_DRY_RUN_HOST ?? 'unknown host';

  const { counts, cascade, cutoffs } = await createRetentionService().countPurgeable();

  const row = (label: string, value: number) => `${label.padEnd(38)}${String(value).padStart(6)}`;
  console.log('DRY RUN — nothing deleted');
  console.log(`Target: ${target} (${host})`);
  console.log(
    `Cutoffs: responses < ${day(cutoffs.responseCutoff)}, audit logs < ${day(cutoffs.auditLogCutoff)}, soft-deleted polls < ${day(cutoffs.pollHardDeleteCutoff)}`
  );
  console.log(row(`Responses older than ${config.RETENTION_RESPONSES_DAYS} days:`, counts.responsesDeleted));
  console.log(row(`Audit logs older than ${config.RETENTION_AUDIT_DAYS} days:`, counts.auditLogsDeleted));
  console.log(row('Soft-deleted pulse polls (>30 days):', counts.pollsHardDeleted));
  console.log(
    `  + cascade: ${cascade.responses} responses, ${cascade.auditLogs} audit logs, ${cascade.questions} questions`
  );
}

main()
  .catch((error: unknown) => {
    const name = error instanceof Error ? error.name : 'Error';
    const message = error instanceof Error ? error.message : String(error);
    console.error(`✗ Dry run failed (${name}): ${redact(message)}`);
    process.exitCode = 1;
  })
  .finally(async () => {
    await prisma.$disconnect().catch(() => undefined);
  });
