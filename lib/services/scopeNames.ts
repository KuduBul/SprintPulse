import { prisma } from '@/lib/db/client';
import type { ScopeSummary } from '@/lib/diagnostics/connectors/port';

/**
 * Fills in the display name of linked boards that were stored with their ID
 * as the name (older links did not capture the board name).
 *
 * Only rows whose `scopeName` still equals their `scopeId` are touched, so a
 * name is never overwritten once set. Tenant- and connection-scoped. This is a
 * display-metadata repair from source data, not a Facilitator mutation, so it
 * writes no audit row. Failures are swallowed: listing boards must not fail
 * because a name could not be saved.
 */
export async function fillMissingScopeNames(
  tenantKey: string,
  connectionId: string,
  scopes: readonly ScopeSummary[],
  db: Pick<typeof prisma, 'connectionScope'> = prisma,
): Promise<number> {
  let updated = 0;
  try {
    const rows = await db.connectionScope.findMany({
      where: { tenantKey, connectionId, isDeleted: false },
      select: { id: true, scopeId: true, scopeName: true },
    });
    const nameById = new Map(scopes.map((s) => [s.id, s.name?.trim() ?? '']));
    for (const row of rows) {
      if (row.scopeName !== row.scopeId) continue;
      const name = nameById.get(row.scopeId);
      if (!name || name === row.scopeId) continue;
      await db.connectionScope.update({
        where: { id: row.id },
        data: { scopeName: name.slice(0, 255) },
      });
      updated += 1;
    }
  } catch {
    return updated;
  }
  return updated;
}
