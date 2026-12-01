import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

/**
 * Static safety scan of prisma/flow_experiment_support.sql (spec flow-experiment-support,
 * task 2.3). Reads files only; never touches a database.
 */

const SQL_PATH = path.resolve(process.cwd(), 'prisma/flow_experiment_support.sql');
const SCHEMA_PATH = path.resolve(process.cwd(), 'prisma/schema.prisma');

const rawSql = readFileSync(SQL_PATH, 'utf-8');
const schema = readFileSync(SCHEMA_PATH, 'utf-8');

// Comments may mention forbidden words ("applies no DROP"); scan code only.
const sql = rawSql
  .split('\n')
  .map((line) => line.replace(/--.*$/, ''))
  .join('\n');

const NEW_MODELS = ['FlowExperiment', 'FlowExperimentIteration', 'BackfillRun'] as const;

const ADDITIVE_COLUMNS = {
  EvidenceSnapshot: ['measureSetVersion', 'definitionHash', 'blockingSignal', 'closeLagHours', 'populationInfo'],
  ExtractionJob: ['kind', 'sourceJobId', 'requestedFields', 'backfillRunId'],
} as const;

/** Returns the body of `model <name> { ... }` from schema.prisma. */
function modelBody(name: string): string {
  const match = new RegExp(`^model ${name} \\{([\\s\\S]*?)^\\}`, 'm').exec(schema);
  return match?.[1] ?? '';
}

describe('flow_experiment_support.sql safety scan', () => {
  it('contains no destructive statements', () => {
    expect(sql).not.toMatch(/\bDROP\b/i);
    expect(sql).not.toMatch(/\bRENAME\b/i);
    expect(sql).not.toMatch(/ALTER\s+COLUMN[^;]*\bTYPE\b/i);
    expect(sql).not.toMatch(/\bTRUNCATE\b/i);
    expect(sql).not.toMatch(/\bDELETE\s+FROM\b/i);
  });

  it('runs in exactly one transaction', () => {
    expect(sql.match(/^\s*BEGIN;/gim)).toHaveLength(1);
    expect(sql.match(/^\s*COMMIT;/gim)).toHaveLength(1);
    expect(sql.search(/^\s*BEGIN;/im)).toBeLessThan(sql.search(/^\s*COMMIT;/im));
  });

  it('guards every CREATE and ADD COLUMN with IF NOT EXISTS', () => {
    const creates = sql.match(/\bCREATE\s+(?:UNIQUE\s+)?(?:TABLE|INDEX)\b[^\n]*/gi) ?? [];
    expect(creates.length).toBeGreaterThan(0);
    for (const statement of creates) expect(statement).toMatch(/IF NOT EXISTS/i);

    const addColumns = sql.match(/\bADD\s+COLUMN\b[^\n]*/gi) ?? [];
    expect(addColumns).toHaveLength(9);
    for (const statement of addColumns) expect(statement).toMatch(/ADD\s+COLUMN\s+IF NOT EXISTS/i);
  });

  it('guards ADD CONSTRAINT with a pg_constraint existence check', () => {
    const constraints = sql.match(/\bADD\s+CONSTRAINT\b/gi) ?? [];
    expect(constraints).toHaveLength(1);
    expect(sql).toMatch(/IF NOT EXISTS\s*\(\s*SELECT 1 FROM pg_constraint/i);
  });

  it('contains the one-active-run partial unique index', () => {
    expect(sql).toMatch(
      /CREATE UNIQUE INDEX IF NOT EXISTS "BackfillRun_connectionScopeId_active_key"\s+ON "BackfillRun" \("connectionScopeId"\)\s+WHERE "status" IN \('queued', 'running'\) AND "isDeleted" = false;/,
    );
  });

  it('does not give updatedAt a database default (Prisma @updatedAt)', () => {
    expect(sql).not.toMatch(/"updatedAt"[^\n]*DEFAULT/i);
  });
});

describe('flow_experiment_support.sql matches schema.prisma (drift guard)', () => {
  it.each(NEW_MODELS)('model %s exists in schema.prisma and is created in the SQL', (name) => {
    expect(modelBody(name)).not.toBe('');
    expect(sql).toMatch(new RegExp(`CREATE TABLE IF NOT EXISTS "${name}" \\(`));
    expect(sql).toMatch(new RegExp(`"${name}_pkey" PRIMARY KEY`));
    expect(sql).toContain(`"${name}_tenantKey_idx"`);
  });

  it.each(NEW_MODELS)('every scalar field of %s appears as a column in the SQL', (name) => {
    const fields = modelBody(name)
      .split('\n')
      .map((line) => line.trim())
      .filter((line) => /^[a-z]\w*\s+\w+/.test(line) && !line.startsWith('@@'))
      // Relation fields (model-typed) are not columns.
      .filter((line) => !/^\w+\s+(FlowExperiment|FlowExperimentIteration)\b/.test(line))
      .map((line) => line.split(/\s+/)[0]!);
    expect(fields.length).toBeGreaterThan(0);
    const table = new RegExp(`CREATE TABLE IF NOT EXISTS "${name}" \\(([\\s\\S]*?)\\n\\);`).exec(sql)?.[1] ?? '';
    for (const field of fields) {
      if (field === 'iterations') continue; // back-relation list
      expect(table, `${name}.${field}`).toContain(`"${field}"`);
    }
  });

  for (const [model, columns] of Object.entries(ADDITIVE_COLUMNS)) {
    it.each(columns)(`${model}.%s exists in schema.prisma and is added in the SQL`, (column) => {
      expect(modelBody(model)).toMatch(new RegExp(`^\\s*${column}\\s`, 'm'));
      expect(sql).toMatch(
        new RegExp(`ALTER TABLE "${model}" ADD COLUMN IF NOT EXISTS "${column}" `),
      );
    });
  }

  it('declares the experiment-to-iterations foreign key and the unique pair index', () => {
    expect(sql).toContain('"FlowExperimentIteration_experimentId_fkey"');
    expect(sql).toMatch(
      /CREATE UNIQUE INDEX IF NOT EXISTS "FlowExperimentIteration_experimentId_iterationId_key" ON "FlowExperimentIteration"\("experimentId", "iterationId"\)/,
    );
  });
});
