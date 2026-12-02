/**
 * A small in-memory stand-in for the Prisma client, used by the diagnostics
 * sweep tests (tasks 29.4 and 29.5). Synthetic data only.
 *
 * It honours the filters services use to scope a read: equality on scalar
 * fields (`id`, `tenantKey`, `isDeleted`, ...), `not`, `in`, `notIn`, `AND`,
 * `OR` and `NOT`. A filter on a relation is ignored, so isolation always rests
 * on the top-level `tenantKey` the services add. Every write is recorded in
 * `writes`, so a test can assert that a rejected request changed nothing.
 */

import { randomUUID } from 'node:crypto';

export type Row = Record<string, unknown>;

const WRITE_METHODS = new Set([
  'create',
  'createMany',
  'update',
  'updateMany',
  'upsert',
  'delete',
  'deleteMany',
]);

export interface WriteRecord {
  model: string;
  method: string;
}

export interface RawStatement {
  sql: string;
  values: unknown[];
}

function isOperatorObject(v: unknown): v is Record<string, unknown> {
  if (v === null || typeof v !== 'object' || v instanceof Date || Array.isArray(v)) return false;
  return ['not', 'in', 'notIn', 'equals', 'lt', 'lte', 'gt', 'gte', 'contains'].some((k) => k in v);
}

function matchesValue(actual: unknown, expected: unknown): boolean {
  if (expected === undefined) return true;
  if (isOperatorObject(expected)) {
    if ('equals' in expected && actual !== expected.equals) return false;
    if ('not' in expected && actual === expected.not) return false;
    if ('in' in expected && !(expected.in as unknown[]).includes(actual)) return false;
    if ('notIn' in expected && (expected.notIn as unknown[]).includes(actual)) return false;
    return true;
  }
  // A nested object that is not an operator is a relation filter: not modelled.
  if (expected !== null && typeof expected === 'object' && !(expected instanceof Date)) return true;
  return actual === expected;
}

function matches(row: Row, where: Record<string, unknown> | undefined): boolean {
  if (!where) return true;
  for (const [key, expected] of Object.entries(where)) {
    if (key === 'AND') {
      const parts = Array.isArray(expected) ? expected : [expected];
      if (!parts.every((p) => matches(row, p as Record<string, unknown>))) return false;
    } else if (key === 'OR') {
      if (!(expected as Record<string, unknown>[]).some((p) => matches(row, p))) return false;
    } else if (key === 'NOT') {
      const parts = Array.isArray(expected) ? expected : [expected];
      if (parts.some((p) => matches(row, p as Record<string, unknown>))) return false;
    } else if (!matchesValue(row[key], expected)) {
      return false;
    }
  }
  return true;
}

export interface FakeDb {
  /** Rows by Prisma client model name, for example `diagnosticsConnection`. */
  tables: Record<string, Row[]>;
  writes: WriteRecord[];
  rawStatements: RawStatement[];
  /** Models whose `create` throws this error (to simulate a failing insert). */
  failCreate: Map<string, Error>;
  /** Supplies rows for a raw SQL statement; the default answer is no rows. */
  rawHandler: ((sql: string, values: unknown[]) => unknown[] | undefined) | null;
  /** Replaces every table and clears the logs. */
  reset(tables?: Record<string, Row[]>): void;
  /** The proxy that stands in for `prisma` and for a transaction client. */
  client: Record<string, unknown>;
}

export function createFakeDb(): FakeDb {
  const state: FakeDb = {
    tables: {},
    writes: [],
    rawStatements: [],
    failCreate: new Map(),
    rawHandler: null,
    reset(tables = {}) {
      state.rawHandler = null;
      state.failCreate = new Map();
      state.tables = Object.fromEntries(
        Object.entries(tables).map(([k, rows]) => [k, rows.map((r) => ({ ...r }))]),
      );
      state.writes = [];
      state.rawStatements = [];
    },
    client: {},
  };

  function modelApi(model: string) {
    const rows = () => (state.tables[model] ??= []);
    const select = (r: Row | undefined) => (r ? { ...r } : null);
    return new Proxy(
      {},
      {
        get(_t, method: string) {
          if (WRITE_METHODS.has(method)) {
            return async (args: { data?: Row; where?: Record<string, unknown> } = {}) => {
              // A conditional bulk write that matches no row changes nothing.
              const bulk = method === 'updateMany' || method === 'deleteMany';
              if (!bulk || rows().some((r) => matches(r, args.where))) state.writes.push({ model, method });
              if (method === 'create') {
                const failure = state.failCreate.get(model);
                if (failure) throw failure;
                const now = new Date();
                const row = { id: randomUUID(), createdAt: now, updatedAt: now, isDeleted: false, ...(args.data ?? {}) };
                rows().push(row);
                return { ...row };
              }
              if (method === 'update' || method === 'upsert') {
                const found = rows().find((r) => matches(r, args.where));
                if (found && args.data) Object.assign(found, args.data);
                return found ? { ...found } : { id: 'unknown', ...(args.data ?? {}) };
              }
              return { count: rows().filter((r) => matches(r, args.where)).length };
            };
          }
          switch (method) {
            case 'findFirst':
            case 'findUnique':
            case 'findFirstOrThrow':
            case 'findUniqueOrThrow':
              return async (args: { where?: Record<string, unknown> } = {}) =>
                select(rows().find((r) => matches(r, args.where)));
            case 'findMany':
              return async (args: { where?: Record<string, unknown>; take?: number } = {}) =>
                rows()
                  .filter((r) => matches(r, args.where))
                  .slice(0, args.take ?? undefined)
                  .map((r) => ({ ...r }));
            case 'count':
              return async (args: { where?: Record<string, unknown> } = {}) =>
                rows().filter((r) => matches(r, args.where)).length;
            case 'aggregate':
            case 'groupBy':
              return async () => (method === 'groupBy' ? [] : {});
            default:
              return async () => null;
          }
        },
      },
    );
  }

  const apis = new Map<string, unknown>();
  const client: Record<string, unknown> = new Proxy(
    {},
    {
      get(_t, prop: string) {
        if (prop === '$transaction') {
          return async (arg: unknown) => {
            if (typeof arg !== 'function') return Promise.all(arg as Promise<unknown>[]);
            // A failure inside the callback rolls every table back, like Postgres.
            const before = structuredClone(state.tables);
            try {
              return await (arg as (tx: unknown) => unknown)(state.client);
            } catch (error) {
              state.tables = before;
              throw error;
            }
          };
        }
        if (prop === '$queryRaw' || prop === '$executeRaw') {
          return async (strings: TemplateStringsArray, ...values: unknown[]) => {
            const sql = strings.join('?');
            state.rawStatements.push({ sql, values });
            return prop === '$queryRaw' ? (state.rawHandler?.(sql, values) ?? []) : 0;
          };
        }
        if (prop === '$queryRawUnsafe' || prop === '$executeRawUnsafe') {
          return async (sql: string, ...values: unknown[]) => {
            state.rawStatements.push({ sql, values });
            return prop === '$queryRawUnsafe' ? [] : 0;
          };
        }
        if (prop === 'then') return undefined;
        if (!apis.has(prop)) apis.set(prop, modelApi(prop));
        return apis.get(prop);
      },
    },
  );
  state.client = client;
  return state;
}

/** The shared instance the test files mock `@/lib/db/client` with. */
export const fakeDb = createFakeDb();
