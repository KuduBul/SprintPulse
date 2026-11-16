import { describe, it, expect, vi, afterEach } from 'vitest';
import * as fc from 'fast-check';
import type { PrismaClient } from '@prisma/client';

/**
 * Feature: daily-purge-cron-fix
 * Property 4: Dry Run - Dry-run counts match what purge() would delete
 *
 * **Validates: Requirements 2.7, 2.8**
 */

// Retention windows are read from config at call time; make them mutable per run.
const cfg = vi.hoisted(() => ({ RETENTION_RESPONSES_DAYS: 90, RETENTION_AUDIT_DAYS: 365 }));
vi.mock('@/lib/config', () => ({ config: cfg }));
vi.mock('@/lib/db/client', () => ({ prisma: {} }));
vi.mock('@/lib/services/auditLogger', () => ({ auditLogger: { log: vi.fn() } }));

import { createRetentionService } from '@/lib/services/retentionService';
import type { AuditLogger } from '@/lib/services/auditLogger';
import type { PurgeResult } from '@/lib/services/retentionService';
import { runCronSteps, type CronStep } from '@/lib/system/cronSteps';

// ─── In-memory store ─────────────────────────────────────────────────────────

interface Row {
  id: string;
  pollId?: string | null;
  createdAt?: Date;
  updatedAt?: Date;
  isDeleted?: boolean;
  type?: 'pulse' | 'retro';
}

interface Store {
  responses: Row[];
  auditLogs: Row[];
  polls: Row[];
  questions: Row[];
}

type Where = Record<string, unknown>;

/** Evaluates only the Prisma operators the retention service uses: equality, lt, gte, in. */
function matches(row: Row, where: Where): boolean {
  return Object.entries(where).every(([key, cond]) => {
    const value = (row as unknown as Record<string, unknown>)[key];
    if (cond !== null && typeof cond === 'object' && !(cond instanceof Date)) {
      const c = cond as { lt?: Date; gte?: Date; in?: unknown[] };
      if (c.lt !== undefined && !(value instanceof Date && value.getTime() < c.lt.getTime())) return false;
      if (c.gte !== undefined && !(value instanceof Date && value.getTime() >= c.gte.getTime())) return false;
      if (c.in !== undefined && !c.in.includes(value)) return false;
      return true;
    }
    return value === cond;
  });
}

function fakeDb(store: Store, writes: string[]) {
  const table = (name: keyof Store) => ({
    count: async ({ where }: { where: Where }) => store[name].filter((r) => matches(r, where)).length,
    findMany: async ({ where }: { where: Where }) =>
      store[name].filter((r) => matches(r, where)).map((r) => ({ id: r.id })),
    deleteMany: async ({ where }: { where: Where }) => {
      writes.push(`${name}.deleteMany`);
      const before = store[name].length;
      store[name] = store[name].filter((r) => !matches(r, where));
      return { count: before - store[name].length };
    },
    updateMany: async () => {
      writes.push(`${name}.updateMany`);
      return { count: 0 };
    },
  });
  return {
    response: table('responses'),
    auditLog: table('auditLogs'),
    poll: table('polls'),
    question: table('questions'),
  } as unknown as PrismaClient;
}

function cloneStore(s: Store): Store {
  const copy = (rows: Row[]) =>
    rows.map((r) => ({
      ...r,
      createdAt: r.createdAt && new Date(r.createdAt),
      updatedAt: r.updatedAt && new Date(r.updatedAt),
    }));
  return {
    responses: copy(s.responses),
    auditLogs: copy(s.auditLogs),
    polls: copy(s.polls),
    questions: copy(s.questions),
  };
}

// ─── Arbitraries ─────────────────────────────────────────────────────────────

const HOUR = 3_600_000;
const DAY = 24 * HOUR;

/** Age in ms: whole days plus 2–22h, so rows never sit within an hour of a day-based cutoff (DST-safe). */
const ageArb = fc
  .tuple(fc.integer({ min: 0, max: 500 }), fc.integer({ min: 2, max: 22 }))
  .map(([d, h]) => d * DAY + h * HOUR);

const nowArb = fc
  .integer({ min: Date.UTC(2024, 0, 1), max: Date.UTC(2027, 11, 31) })
  .map((ms) => new Date(ms));

const pollSpecArb = fc.record({
  isDeleted: fc.boolean(),
  type: fc.constantFrom<'pulse' | 'retro'>('pulse', 'retro'),
  updatedAge: ageArb,
});

const childArb = fc.record({ pollIdx: fc.nat(), age: ageArb, orphan: fc.boolean() });

const datasetArb = fc.record({
  polls: fc.array(pollSpecArb, { minLength: 0, maxLength: 8 }),
  responses: fc.array(childArb, { maxLength: 25 }),
  auditLogs: fc.array(childArb, { maxLength: 25 }),
  questions: fc.array(fc.nat(), { maxLength: 15 }),
});

type Dataset = typeof datasetArb extends fc.Arbitrary<infer T> ? T : never;

function buildStore(now: Date, d: Dataset): Store {
  const at = (age: number) => new Date(now.getTime() - age);
  const polls: Row[] = d.polls.map((p, i) => ({
    id: `poll-${i}`,
    isDeleted: p.isDeleted,
    type: p.type,
    updatedAt: at(p.updatedAge),
  }));
  const pickPoll = (idx: number, orphan: boolean) =>
    orphan || polls.length === 0 ? null : polls[idx % polls.length].id;
  return {
    polls,
    responses: d.responses.map((c, i) => ({
      id: `r-${i}`,
      pollId: pickPoll(c.pollIdx, false) ?? 'poll-none',
      createdAt: at(c.age),
    })),
    auditLogs: d.auditLogs.map((c, i) => ({
      id: `a-${i}`,
      pollId: pickPoll(c.pollIdx, c.orphan),
      createdAt: at(c.age),
    })),
    questions: polls.length === 0 ? [] : d.questions.map((idx, i) => ({
      id: `q-${i}`,
      pollId: polls[idx % polls.length].id,
    })),
  };
}

// ─── Property ────────────────────────────────────────────────────────────────

describe('Property 4: Dry Run - countPurgeable() matches purge()', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('dry-run counts and cascade equal what purge() deletes; dry run never writes or logs', async () => {
    await fc.assert(
      fc.asyncProperty(
        nowArb,
        fc.integer({ min: 1, max: 400 }),
        fc.integer({ min: 1, max: 400 }),
        datasetArb,
        async (now, responsesDays, auditDays, dataset) => {
          cfg.RETENTION_RESPONSES_DAYS = responsesDays;
          cfg.RETENTION_AUDIT_DAYS = auditDays;
          const original = buildStore(now, dataset);

          // Dry run on its own store.
          const dryStore = cloneStore(original);
          const dryWrites: string[] = [];
          const dryLogger = { log: vi.fn() } as unknown as AuditLogger;
          const dry = await createRetentionService(fakeDb(dryStore, dryWrites), dryLogger).countPurgeable(now);

          // Real purge on a fresh copy, with the clock pinned to the same `now`.
          const purgeStore = cloneStore(original);
          const purgeWrites: string[] = [];
          const purgeLogger = { log: vi.fn() } as unknown as AuditLogger;
          vi.useFakeTimers({ toFake: ['Date'] });
          vi.setSystemTime(now);
          const result = await createRetentionService(fakeDb(purgeStore, purgeWrites), purgeLogger).purge();
          vi.useRealTimers();

          expect(dry.dryRun).toBe(true);
          expect(dry.counts).toEqual(result);

          // Cascade = rows purge() removed beyond the counted age-based/poll deletes.
          const removed = (k: keyof Store) => original[k].length - purgeStore[k].length;
          expect(dry.cascade).toEqual({
            responses: removed('responses') - result.responsesDeleted,
            auditLogs: removed('auditLogs') - result.auditLogsDeleted,
            questions: removed('questions'),
          });
          expect(removed('polls')).toBe(result.pollsHardDeleted);

          // Dry run is read-only and silent.
          expect(dryWrites).toEqual([]);
          expect(dryStore).toEqual(original);
          expect(dryLogger.log).not.toHaveBeenCalled();
        }
      ),
      { numRuns: 200 }
    );
  });
});

/**
 * Feature: daily-purge-cron-fix
 * Property 3: Step Isolation - Later cron step failures do not affect the purge result
 *
 * **Validates: Requirements 2.6**
 */
describe('Property 3: Step Isolation - runCronSteps()', () => {
  const purgeResultArb: fc.Arbitrary<PurgeResult> = fc.record({
    responsesDeleted: fc.nat(),
    auditLogsDeleted: fc.nat(),
    pollsHardDeleted: fc.nat(),
  });

  /** Each step either passes or throws one of several error shapes carrying the sentinel. */
  const errorKindArb = fc.constantFrom('Error', 'TypeError', 'RangeError', 'custom', 'string', 'object');
  const stepSpecArb = fc.option(errorKindArb, { nil: undefined }); // undefined = passes
  const sentinelArb = fc.hexaString({ minLength: 8, maxLength: 16 }).map((h) => `SENTINEL_${h}`);

  function makeError(kind: string, sentinel: string): unknown {
    switch (kind) {
      case 'TypeError':
        return new TypeError(sentinel);
      case 'RangeError':
        return new RangeError(sentinel);
      case 'custom': {
        const e = new Error(sentinel);
        e.name = 'CustomStepError';
        return e;
      }
      case 'string':
        return sentinel;
      case 'object':
        return { message: sentinel };
      default:
        return new Error(sentinel);
    }
  }

  it('returns the purge result unchanged and isolates every step', async () => {
    await fc.assert(
      fc.asyncProperty(
        purgeResultArb,
        fc.array(stepSpecArb, { minLength: 0, maxLength: 8 }),
        sentinelArb,
        async (purgeResult, specs, sentinel) => {
          const calls: string[] = [];
          const logs: string[] = [];
          const steps: CronStep[] = specs.map((kind, i) => ({
            name: `step-${i}`,
            run: async () => {
              calls.push(`step-${i}`);
              if (kind !== undefined) throw makeError(kind, sentinel);
            },
          }));

          const result = await runCronSteps(async () => purgeResult, steps, (m) => logs.push(m));

          expect(result.purge).toBe(purgeResult);
          expect(result.steps).toEqual(specs.map((kind, i) => ({ name: `step-${i}`, ok: kind === undefined })));
          expect(calls).toEqual(steps.map((s) => s.name));
          expect(logs.join('\n')).not.toContain(sentinel);
          expect(JSON.stringify(result)).not.toContain(sentinel);
        }
      ),
      { numRuns: 200 }
    );
  });
});
