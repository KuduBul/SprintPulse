import { afterAll, describe, expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import { prisma } from '@/lib/db/client';
import { configurationService } from '@/lib/services/configurationService';

/**
 * Smoke: unlinking then re-linking the same board on the same Connection
 * restores the original ConnectionScope row (undo within the retention grace
 * period), so data attached to it stays attached. Synthetic data only;
 * everything created here is removed in afterAll.
 */
const tenantKey = randomUUID();

afterAll(async () => {
  await prisma.$transaction(
    async (tx) => {
      await tx.$queryRaw`SELECT set_config('sprintpulse.diag_purge', 'on', true)`;
      await tx.connectionScope.deleteMany({ where: { tenantKey } });
      await tx.diagnosticsConnection.deleteMany({ where: { tenantKey } });
      await tx.team.deleteMany({ where: { userId: tenantKey } });
      await tx.auditLog.deleteMany({
        where: {
          action: { in: ['DIAG_SCOPE_LINKED', 'DIAG_SCOPE_UNLINKED'] },
          metadata: { path: ['tenantKey'], equals: tenantKey },
        },
      });
    },
    { timeout: 60_000, maxWait: 20_000 },
  );
}, 90_000);

describe('re-link restores an unlinked board', () => {
  it('reuses the same row and clears isDeleted', async () => {
    const team = await prisma.team.create({
      data: { name: 'SMOKE relink', pin: String(Math.floor(100000 + Math.random() * 899999)), userId: tenantKey },
    });
    const connection = await prisma.diagnosticsConnection.create({
      data: {
        tenantKey,
        userId: tenantKey,
        authType: 'api_token',
        siteId: 'example.atlassian.net',
        siteUrl: 'https://example.atlassian.net',
        siteName: 'Example',
        status: 'active',
        grantedScopes: [],
      },
    });

    const first = await configurationService.linkScope(tenantKey, {
      connectionId: connection.id,
      scopeId: '90001',
      scopeName: 'Board A',
      teamId: team.id,
    });
    await configurationService.unlinkScope(tenantKey, first.id);
    const second = await configurationService.linkScope(tenantKey, {
      connectionId: connection.id,
      scopeId: '90001',
      teamId: team.id,
    });

    expect(second.id).toBe(first.id);
    expect(second.scopeName).toBe('Board A');
    const rows = await prisma.connectionScope.findMany({ where: { tenantKey } });
    expect(rows).toHaveLength(1);
    expect(rows[0].isDeleted).toBe(false);
  }, 60_000);

  it('carries a board link over from a revoked connection to a new one on the same site', async () => {
    const team = await prisma.team.findFirstOrThrow({ where: { userId: tenantKey } });
    const make = () =>
      prisma.diagnosticsConnection.create({
        data: {
          tenantKey,
          userId: tenantKey,
          authType: 'api_token',
          siteId: 'example-two.atlassian.net',
          siteUrl: 'https://example-two.atlassian.net',
          siteName: 'Example',
          status: 'active',
          grantedScopes: [],
        },
      });
    const oldConn = await make();
    const first = await configurationService.linkScope(tenantKey, {
      connectionId: oldConn.id,
      scopeId: '90002',
      scopeName: 'Board B',
      teamId: team.id,
    });
    // Token rotation: the old connection is revoked and a new one created.
    await prisma.diagnosticsConnection.update({
      where: { id: oldConn.id },
      data: { status: 'revoked', isDeleted: true },
    });
    const newConn = await make();
    const second = await configurationService.linkScope(tenantKey, {
      connectionId: newConn.id,
      scopeId: '90002',
      teamId: team.id,
    });

    expect(second.id).toBe(first.id);
    const row = await prisma.connectionScope.findUniqueOrThrow({ where: { id: first.id } });
    expect(row.connectionId).toBe(newConn.id);
    expect(row.isDeleted).toBe(false);
  }, 60_000);
});
