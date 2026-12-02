/**
 * Audit action coverage (task 29.3; R32.1, R32.7, R32.8). Synthetic data only.
 *
 * Two layers:
 *  - runtime: the mutations that can run over an in-memory database each write
 *    exactly one audit row with a distinct action, tenant and actor, no poll
 *    reference and no free text; and when that audit insert fails, the mutation
 *    is rolled back and surfaces `AuditWriteError` ("The operation was not
 *    saved");
 *  - static: every other mutation (raw-SQL job paths, backfill, OAuth, restage)
 *    names its audit action in the same `$transaction` callback as its write,
 *    passing the transaction client.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const h = vi.hoisted(() => ({
  adapter: {
    health_check: vi.fn(),
    resolve_fields: vi.fn(),
    describe_capabilities: vi.fn(),
  },
}));

vi.mock('@/lib/db/client', async () => ({
  prisma: (await import('../api/diagnostics/support/fakePrisma')).fakeDb.client,
}));
vi.mock('@/lib/diagnostics/connectors/jira/jiraAdapter', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/diagnostics/connectors/jira/jiraAdapter')>();
  return { ...actual, createJiraAdapter: () => h.adapter };
});

import { fakeDb } from '../api/diagnostics/support/fakePrisma';
import {
  configurationService,
  connectionService,
  experimentService,
  snapshotService,
} from '@/lib/services';
import { AuditWriteError } from '@/lib/services/auditLogger';

const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const USER = uuid(900);
const CONNECTION = uuid(1);
const SCOPE = uuid(2);
const SNAPSHOT = uuid(3);
const EXPERIMENT = uuid(4);
const TEAM = uuid(5);

const config = {
  schema: 1,
  scopeId: '919',
  statuses: { s1: { name: 'To Do' }, s2: { name: 'In Progress' }, s3: { name: 'Done' } },
  sets: { not_started: ['s1'], active: ['s2'], testing: [], blocked: [], terminal: ['s3'], cancelled: [] },
  stageRanks: { not_started: 0, active: 10, blocked: 10, testing: 20, terminal: 30 },
  backwardOverrides: [],
  timezone: 'UTC',
  holidays: [],
  workingWeekdays: [1, 2, 3, 4, 5],
  thresholds: {},
  blockingMergeToleranceMinutes: 60,
  minSampleSize: 3,
  minCompleteness: 0.8,
  percentileMinSampleSize: 10,
  asOfOffsetMinutes: 0,
  scopeOverloadEnabled: false,
  iterationFieldId: null,
  blockingFieldId: null,
  deliveryItemTypes: ['Story'],
};

function seed() {
  return {
    diagnosticsConnection: [
      { id: CONNECTION, tenantKey: USER, userId: USER, isDeleted: false, status: 'active', authType: 'api_token', siteId: 's', siteUrl: 'https://synthetic.atlassian.net', siteName: 'Synthetic', credentials: { v: 1 } },
    ],
    connectionScope: [
      { id: SCOPE, tenantKey: USER, connectionId: CONNECTION, scopeId: '919', scopeName: 'Synthetic board', teamId: TEAM, isDeleted: false },
    ],
    team: [{ id: TEAM, userId: USER, isDeleted: false }],
    evidenceSnapshot: [
      { id: SNAPSHOT, tenantKey: USER, connectionScopeId: SCOPE, iterationId: '5001', status: 'published' },
    ],
    flowExperiment: [{ id: EXPERIMENT, tenantKey: USER, connectionScopeId: SCOPE, isDeleted: false, status: 'draft', startedAt: null, name: 'Synthetic', description: null, plannedIterationCount: 3, createdAt: new Date('2026-01-01T00:00:00Z'), updatedAt: new Date('2026-01-01T00:00:00Z') }],
  };
}

interface Mutation {
  name: string;
  action: string;
  run: () => Promise<unknown>;
  /** Mutations that link a new scope need a board that is not linked yet. */
  seedOverride?: () => Record<string, Record<string, unknown>[]>;
}

const MUTATIONS: Mutation[] = [
  {
    name: 'Connection created',
    action: 'DIAG_CONNECTION_CREATED',
    run: () => connectionService.createApiTokenConnection(USER),
  },
  {
    name: 'Connection revoked and soft-deleted',
    action: 'DIAG_CONNECTION_REVOKED',
    run: () => connectionService.revoke(USER, CONNECTION),
  },
  {
    name: 'Connection_Scope created',
    action: 'DIAG_SCOPE_LINKED',
    seedOverride: () => ({ ...seed(), connectionScope: [] }),
    run: () => configurationService.linkScope(USER, { connectionId: CONNECTION, scopeId: '920', teamId: TEAM }),
  },
  {
    name: 'Connection_Scope soft-deleted',
    action: 'DIAG_SCOPE_DELETED',
    run: () => configurationService.unlinkScope(USER, SCOPE),
  },
  {
    name: 'Team_Configuration version created',
    action: 'DIAG_CONFIG_VERSION_CREATED',
    run: () => configurationService.save(USER, SCOPE, 0, config as never),
  },
  {
    name: 'Annotation created',
    action: 'DIAG_ANNOTATION_CREATED',
    run: () => snapshotService.annotate(USER, SNAPSHOT, 'a private note'),
  },
  {
    name: 'Experiment created',
    action: 'DIAG_EXPERIMENT_CREATED',
    run: () => experimentService.create(USER, { connectionScopeId: SCOPE, name: 'Synthetic experiment' }),
  },
  {
    name: 'Experiment updated',
    action: 'DIAG_EXPERIMENT_UPDATED',
    run: () => experimentService.update(USER, EXPERIMENT, { name: 'Renamed' }),
  },
  {
    name: 'Experiment deleted',
    action: 'DIAG_EXPERIMENT_DELETED',
    run: () => experimentService.remove(USER, EXPERIMENT),
  },
];

const savedEnv = { ...process.env };

beforeEach(() => {
  Object.assign(process.env, {
    DIAGNOSTICS_API_TOKEN_MODE: 'true',
    DIAGNOSTICS_JIRA_SITE_URL: 'https://synthetic.atlassian.net',
    DIAGNOSTICS_JIRA_EMAIL: 'owner@example.invalid',
    DIAGNOSTICS_JIRA_API_TOKEN: 'synthetic-token-value',
    DIAGNOSTICS_VAULT_KEYS: `k1:${'A'.repeat(43)}`,
    DIAGNOSTICS_VAULT_ACTIVE_KID: 'k1',
  });
  h.adapter.health_check.mockReset().mockResolvedValue({
    status: 'healthy',
    remediation: '',
    checkedAt: '2026-01-01T00:00:00.000Z',
  });
  h.adapter.resolve_fields.mockReset().mockResolvedValue({ iterationFieldId: 'f1', blockingFieldId: null });
  h.adapter.describe_capabilities.mockReset().mockResolvedValue({ entries: [] });
});
afterEach(() => {
  process.env = { ...savedEnv };
});

const nonAuditTables = () =>
  JSON.stringify(Object.fromEntries(Object.entries(fakeDb.tables).filter(([k]) => k !== 'auditLog')));

describe('audit coverage: runtime', () => {
  it.each(MUTATIONS.map((m) => [m.name, m] as const))(
    '%s writes exactly one audit row, and none when the audit insert fails',
    async (_name, mutation) => {
      fakeDb.reset(mutation.seedOverride ? mutation.seedOverride() : seed());
      await mutation.run();

      const rows = fakeDb.tables.auditLog ?? [];
      expect(rows).toHaveLength(1);
      const row = rows[0]!;
      expect(row.action).toBe(mutation.action);
      expect(row.actor).toBe(USER);
      expect(row.pollId).toBeNull();
      expect((row.metadata as Record<string, unknown>).tenantKey).toBe(USER);
      // R32.8: no free text from the Facilitator.
      expect(JSON.stringify(row.metadata)).not.toMatch(/private note|Synthetic experiment|Renamed/);

      // R32.7: a failing audit insert rolls the mutation back.
      fakeDb.reset(mutation.seedOverride ? mutation.seedOverride() : seed());
      const before = nonAuditTables();
      fakeDb.failCreate.set('auditLog', new Error('insert failed'));
      await expect(mutation.run()).rejects.toBeInstanceOf(AuditWriteError);
      expect(nonAuditTables()).toBe(before);
      expect(fakeDb.tables.auditLog ?? []).toEqual([]);
    },
  );

  it('uses a distinct action for every mutation type', () => {
    const actions = MUTATIONS.map((m) => m.action);
    expect(new Set(actions).size).toBe(actions.length);
  });
});

// ---------------------------------------------------------------------------
// Static layer
// ---------------------------------------------------------------------------

const ROOT = join(__dirname, '..', '..', '..');
const read = (file: string) => readFileSync(join(ROOT, file), 'utf8');

/** Mutations that need raw SQL, a source, or a browser-driven loop to run. */
const STATIC_MUTATIONS: Array<{ name: string; file: string; action: string }> = [
  { name: 'refresh requested', file: 'lib/services/snapshotService.ts', action: 'DIAG_REFRESH_REQUESTED' },
  { name: 'Evidence_Snapshot re-pull requested', file: 'lib/services/snapshotService.ts', action: 'DIAG_REPULL_REQUESTED' },
  { name: 'restage requested', file: 'lib/services/snapshotService.ts', action: 'DIAG_REFRESH_REQUESTED' },
  { name: 'Extraction_Job cancelled', file: 'lib/services/extractionJobRunner.ts', action: 'DIAG_JOB_CANCELLED' },
  { name: 'Connection re-authorised (OAuth)', file: 'lib/services/oauthService.ts', action: 'DIAG_CONNECTION_REAUTHORIZED' },
  { name: 'Connection created (OAuth)', file: 'lib/services/oauthService.ts', action: 'DIAG_CONNECTION_CREATED' },
  { name: 'credentials unreadable', file: 'lib/services/connectionService.ts', action: 'DIAG_CONNECTION_CREDENTIALS_UNREADABLE' },
  { name: 'health check flags re-authorisation', file: 'lib/services/connectionService.ts', action: 'DIAG_CONNECTION_REAUTH_REQUIRED' },
  { name: 'snapshot published', file: 'lib/services/snapshotService.ts', action: 'EVIDENCE_SNAPSHOT_PUBLISHED' },
  { name: 'experiment iterations assigned', file: 'lib/services/experimentService.ts', action: 'DIAG_EXPERIMENT_ITERATIONS_ASSIGNED' },
  { name: 'backfill requested', file: 'lib/services/backfillService.ts', action: 'DIAG_BACKFILL_REQUESTED' },
  { name: 'backfill cancelled', file: 'lib/services/backfillService.ts', action: 'DIAG_BACKFILL_CANCELLED' },
  { name: 'experiment exported', file: 'lib/services/exportService.ts', action: 'DIAG_EXPERIMENT_EXPORTED' },
];

describe('audit coverage: static', () => {
  it.each(STATIC_MUTATIONS.map((m) => [m.name, m] as const))(
    '%s audits inside the same transaction as its write',
    (_name, m) => {
      const source = read(m.file);
      const literal = `'${m.action}'`;
      const sites: number[] = [];
      for (let i = source.indexOf(literal); i !== -1; i = source.indexOf(literal, i + 1)) sites.push(i);
      expect(sites.length, `${m.action} is not used in ${m.file}`).toBeGreaterThan(0);
      // At least one use of the action passes the transaction client to the audit
      // call and sits next to a `$transaction` callback or a `tx` parameter.
      const ok = sites.some((at) => {
        const window = source.slice(Math.max(0, at - 3500), at + 2200);
        const nearby = source.slice(Math.max(0, at - 300), at + 1200);
        return /\$transaction|tx: PrismaTransactionClient/.test(window) && /\btx\b/.test(nearby);
      });
      expect(ok, `${m.action} is not audited inside a transaction in ${m.file}`).toBe(true);
    },
  );

  it('every Diagnostics audit action is used by a service, and each is declared', () => {
    const declared = [...read('lib/services/auditLogger.ts').matchAll(/\| '((?:DIAG_|EVIDENCE_)[A-Z_]+)'/g)].map((m) => m[1]!);
    const services = [
      'connectionService',
      'configurationService',
      'oauthService',
      'snapshotService',
      'extractionJobRunner',
      'evidenceRetentionService',
      'experimentService',
      'backfillService',
      'exportService',
    ]
      .map((s) => read(`lib/services/${s}.ts`))
      .join('\n');
    // Declared but unused actions are reserved names, not coverage gaps; they are listed here on purpose.
    const reserved = new Set(['DIAG_CONNECTION_DELETED', 'DIAG_SNAPSHOT_PUBLISHED']);
    const unused = declared.filter((a) => !services.includes(`'${a}'`) && !reserved.has(a));
    expect(unused).toEqual([]);
  });
});
