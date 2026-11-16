/**
 * Local-only Jira Evidence Engine probe (task 17.1).
 *
 * WHAT IT DOES
 *   Against a single board ID (CLI arg), it exercises the REAL Jira connector
 *   (API-token mode) through the production modules:
 *     - lib/diagnostics/env.ts            — API-token-mode env accessor (names-only errors)
 *     - lib/diagnostics/connectors/jira/jiraAdapter.ts (createJiraAdapter)
 *     - .../httpClient.ts                 — Basic auth + per-request onRequest hook
 *     - .../endpoints.ts                  — read-only allow-list + logical endpoint names
 *   and prints COUNTS ONLY:
 *     1. Field resolution (R7.5): how many fields match the Flagged / Sprint
 *        discriminator (uniquely resolved = 1 match; otherwise 0-or->1, not
 *        uniquely resolved).
 *     2. Supplementary discovery pass (R8.8): the `filter = <boardFilterId> AND
 *        updated >= <date>` JQL AND the `project in (...)` fallback — item
 *        counts only.
 *     3. Per-logical-endpoint request totals (R12.13) from an in-memory request
 *        counter wired into the adapter's onRequest hook.
 *
 * SAFETY (R4.5)
 *   - Reads env variable NAMES only. Never reads, prints, logs or echoes any
 *     credential value (site URL, email, API token).
 *   - Prints NO issue/board titles, keys beyond counts, names, account IDs or
 *     raw payloads. Only counts, logical endpoint names and match counts.
 *   - REFUSES to write any output file inside the repo; stdout only.
 *   - REFUSES to run unless DIAGNOSTICS_API_TOKEN_MODE is enabled.
 *   - Uses the DB-free in-memory counter; never creates a DB job or touches
 *     Prisma (lib/services/requestCounter.ts is per-job DB-backed and is NOT
 *     used here — only its RequestCountSummary shape is mirrored).
 *
 * RUN (owner only; makes REAL HTTP calls to Jira with the token in .env.local):
 *   npm run diagnostics:probe -- <boardId>
 *   # or directly (the react-server condition no-ops the `server-only` import):
 *   npx tsx --conditions=react-server scripts/diagnostics-probe.ts <boardId>
 *
 * This script is never run by the agent and never in CI; it is a local
 * owner-run validation tool for the API-token prototype (board 919).
 */
import fs from 'node:fs';
import path from 'node:path';

import { getApiTokenModeEnv, isApiTokenModeEnabled } from '@/lib/diagnostics/env';
import { createJiraAdapter } from '@/lib/diagnostics/connectors/jira/jiraAdapter';
import { createJiraHttpClient } from '@/lib/diagnostics/connectors/jira/httpClient';
import type { EndpointName } from '@/lib/diagnostics/connectors/jira/endpoints';
import type { RequestHookContext } from '@/lib/diagnostics/connectors/jira/httpClient';
import type {
  ConnectorContext,
  DecryptedCredentials,
  PageRequest,
  WorkItemQuery,
} from '@/lib/diagnostics/connectors/port';
import type { SourceItem } from '@/lib/diagnostics/connectors/jira/mapJiraPayload';
// Mirror only the SHAPE of the per-job counter aggregate; the DB-backed service
// itself (lib/services/requestCounter.ts) is intentionally NOT imported — this
// local probe never writes to the database.
import type { RequestCountSummary } from '@/lib/services/requestCounter';

const REPO_ROOT = process.cwd();

// ---------------------------------------------------------------------------
// .env.local loading — mirrors scripts/prisma-dev.js / scripts/purge-dry-run.js
// (the repo's dotenv-style parser). `.env.local` holds the DEV values and
// overrides `.env`. Only variable NAMES are ever surfaced; values stay in
// process.env and are read later by lib/diagnostics/env.ts at request time.
// ---------------------------------------------------------------------------

/** Parse dotenv-style file contents into a key/value object (same rules as the repo launchers). */
function parseEnvContent(content: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const rawLine of content.split('\n')) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const eq = line.indexOf('=');
    if (eq === -1) continue;
    const key = line.slice(0, eq).trim();
    let value = line.slice(eq + 1).trim();
    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1);
    }
    out[key] = value;
  }
  return out;
}

/** Load `.env.local` into process.env (does not override values already set in the shell). */
function loadEnvLocal(): void {
  const filePath = path.join(REPO_ROOT, '.env.local');
  if (!fs.existsSync(filePath)) {
    throw new Error(
      '.env.local was not found. Create it with the API-token-mode diagnostics variables first.',
    );
  }
  const parsed = parseEnvContent(fs.readFileSync(filePath, 'utf8'));
  for (const [key, value] of Object.entries(parsed)) {
    if (process.env[key] === undefined) process.env[key] = value;
  }
}

// ---------------------------------------------------------------------------
// Refuse-to-write guard (R4.5): any path that resolves inside the repo is rejected.
// The probe prints to stdout only; this guard exists so a future edit cannot
// silently drop a file (payload dump, log) inside the repository.
// ---------------------------------------------------------------------------

function isInsideRepo(targetPath: string): boolean {
  const resolved = path.resolve(REPO_ROOT, targetPath);
  const rel = path.relative(REPO_ROOT, resolved);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

/** Call this instead of fs.writeFile*; it refuses when the destination is inside the repo. */
function refuseRepoWrite(targetPath: string): never {
  if (isInsideRepo(targetPath)) {
    throw new Error(
      `Refusing to write "${targetPath}": the diagnostics probe never writes files inside the repo (R4.5). It prints to stdout only.`,
    );
  }
  throw new Error('diagnostics-probe does not write files; it prints to stdout only.');
}
// Reference the guard so it is part of the module surface (lint: no-unused).
void refuseRepoWrite;

// ---------------------------------------------------------------------------
// In-memory request counter (R12.13) — NO database.
// The adapter's onRequest hook fires once per request actually put on the wire,
// carrying the logical endpoint name from the allow-list. We keep a simple
// { [endpoint]: n } map and fold it into the same RequestCountSummary shape the
// DB-backed counter produces, so the printout matches the job-progress format.
// ---------------------------------------------------------------------------

function createInMemoryCounter(): {
  onRequest: (ctx: RequestHookContext) => void;
  summary: () => RequestCountSummary;
} {
  const counts: Partial<Record<EndpointName, number>> = {};
  return {
    onRequest(ctx) {
      counts[ctx.endpoint] = (counts[ctx.endpoint] ?? 0) + 1;
    },
    summary() {
      const byEndpoint: Record<string, number> = {};
      let total = 0;
      for (const endpoint of Object.keys(counts).sort()) {
        const n = counts[endpoint as EndpointName] ?? 0;
        byEndpoint[endpoint] = n;
        total += n;
      }
      return { total, byEndpoint };
    },
  };
}

// ---------------------------------------------------------------------------
// Probe
// ---------------------------------------------------------------------------

/** Drain every supplementary page and return the item count only (no payloads kept). */
async function countSupplementaryItems(
  adapter: ReturnType<typeof createJiraAdapter>,
  ctx: ConnectorContext,
  boardId: string,
  query: WorkItemQuery,
): Promise<{ items: number; lastHttpStatus: number }> {
  let items = 0;
  let cursor: string | null = null;
  let lastHttpStatus = 0;
  // Bound the loop defensively; the adapter returns nextCursor === null on the
  // last page. 1,000 pages is far beyond any realistic supplementary window.
  for (let page = 0; page < 1000; page += 1) {
    const req: PageRequest = { sequenceKey: 'probe:supplementary', cursor };
    const result = await adapter.fetch_work_items(ctx, boardId, query, req);
    lastHttpStatus = result.httpStatus;
    items += result.items.length;
    if (result.nextCursor === null) break;
    cursor = result.nextCursor;
  }
  return { items, lastHttpStatus };
}

/**
 * The adapter's supplementary builder prefers the board filter and falls back to
 * `project in (...)` only when the board-config scope-filter query exposes
 * projects. To exercise the fallback JQL explicitly against this board, we read
 * the board's scope config (for the filter ID) and a sample of member/
 * supplementary items (for their project IDs), then issue the fallback JQL
 * through the SAME allow-listed http client and onRequest counter the adapter
 * uses. This is the exact `project in (...) AND updated >= <date>` form from the
 * design's supplementary discovery pass. It stays read-only (search_jql) and
 * prints counts only.
 */
async function countProjectInFallback(
  creds: Extract<DecryptedCredentials, { mode: 'api_token' }>,
  onRequest: (ctx: RequestHookContext) => void,
  projectIds: readonly string[],
  sinceDate: string,
): Promise<{ items: number; lastHttpStatus: number; projectCount: number }> {
  if (projectIds.length === 0) {
    return { items: 0, lastHttpStatus: 0, projectCount: 0 };
  }
  const client = createJiraHttpClient({
    siteUrl: creds.siteUrl,
    credentials: { email: creds.email, apiToken: creds.apiToken },
    onRequest,
  });
  const quote = (v: string): string => `"${v.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
  const jql = `project in (${projectIds.map(quote).join(', ')}) AND updated >= ${quote(sinceDate)}`;

  let items = 0;
  let cursor: string | null = null;
  let lastHttpStatus = 0;
  for (let page = 0; page < 1000; page += 1) {
    const body: Record<string, unknown> = { jql, fields: ['id'], maxResults: 100 };
    if (cursor !== null) body.nextPageToken = cursor;
    const res = await client.send({ endpoint: 'search_jql', path: '/rest/api/3/search/jql', body });
    lastHttpStatus = res.status;
    const payload = res.json && typeof res.json === 'object' ? (res.json as Record<string, unknown>) : {};
    const issues = Array.isArray(payload.issues) ? payload.issues : [];
    items += issues.length;
    const token = typeof payload.nextPageToken === 'string' ? payload.nextPageToken : null;
    if (!token) break;
    cursor = token;
  }
  return { items, lastHttpStatus, projectCount: projectIds.length };
}

/** yyyy-MM-dd for (updatedSince − 1 day), matching the adapter's `updatedSinceDate`. */
function updatedSinceDate(updatedSince: string): string {
  const base = Date.parse(updatedSince);
  const ms = Number.isNaN(base) ? Date.now() : base;
  return new Date(ms - 24 * 60 * 60 * 1000).toISOString().slice(0, 10);
}

async function main(): Promise<void> {
  const boardId = process.argv[2];
  if (!boardId || boardId.startsWith('-')) {
    console.error('Usage: npx tsx --conditions=react-server scripts/diagnostics-probe.ts <boardId>');
    process.exitCode = 1;
    return;
  }

  loadEnvLocal();

  // API-token-mode guard (R4.2): refuse unless explicitly enabled.
  if (!isApiTokenModeEnabled()) {
    console.error(
      'Refusing to run: DIAGNOSTICS_API_TOKEN_MODE is not enabled (must be exactly "true"). ' +
        'This probe only runs in API-token prototype mode.',
    );
    process.exitCode = 1;
    return;
  }

  // Resolve credentials by NAME only. getApiTokenModeEnv throws a
  // DiagnosticsConfigError naming the missing/malformed variable (never its
  // value); we surface that name and exit non-zero.
  let apiEnv: ReturnType<typeof getApiTokenModeEnv>;
  try {
    apiEnv = getApiTokenModeEnv();
  } catch (error: unknown) {
    const variable =
      error && typeof error === 'object' && 'variable' in error
        ? String((error as { variable: unknown }).variable)
        : 'DIAGNOSTICS_* (unknown)';
    console.error(`Refusing to run: required environment variable is missing or malformed: ${variable}`);
    process.exitCode = 1;
    return;
  }

  const counter = createInMemoryCounter();

  // Build the neutral connector context. The adapter reads credentials from
  // ctx.credentials (api_token mode); their values are never printed. Fields
  // start unresolved and are filled by resolve_fields below.
  const credentials: DecryptedCredentials = {
    mode: 'api_token',
    siteUrl: apiEnv.siteUrl,
    email: apiEnv.email,
    apiToken: apiEnv.apiToken,
  };
  const ctx: ConnectorContext = {
    connectionId: 'probe-local',
    tenantKey: 'probe-local',
    credentials,
    fields: { iterationFieldId: null, blockingFieldId: null },
  };

  // Pseudonymise is required by the mapper but must never surface identity. For
  // a counts-only probe we map any account ID to a constant placeholder; no real
  // account ID is ever retained or printed.
  const adapter = createJiraAdapter({
    pseudonymize: () => 'p_probe',
    onRequest: counter.onRequest,
  });

  console.log('Diagnostics probe — counts only, no credentials or identifying data.');
  console.log(`Board: ${boardId}`);
  console.log('');

  // --- 1. Field resolution (R7.5) ------------------------------------------
  // resolve_fields hits GET /rest/api/3/field and applies the schema
  // discriminators, resolving a field ONLY when exactly one source field
  // matches. We report each discriminator's match state as a count: a uniquely
  // resolved field is "1 match"; unresolved is "0 or >1 match (not unique)".
  const resolved = await adapter.resolve_fields(ctx);
  // Feed the resolved IDs back into the context so the supplementary pass can
  // build its JQL (it needs the Sprint field clause and the item field list).
  ctx.fields = resolved;

  const flaggedResolved = resolved.blockingFieldId !== null;
  const sprintResolved = resolved.iterationFieldId !== null;
  console.log('Field resolution (R7.5):');
  console.log(
    `  Flagged discriminator: ${flaggedResolved ? '1 match' : '0 or >1 match (not uniquely resolved)'}`,
  );
  console.log(
    `  Sprint discriminator:  ${sprintResolved ? '1 match' : '0 or >1 match (not uniquely resolved)'}`,
  );
  console.log('');

  // --- 2. Supplementary JQL + project-in fallback (R8.8) -------------------
  const sinceIso = new Date().toISOString();
  const supplementaryQuery: WorkItemQuery = { kind: 'supplementary', updatedSince: sinceIso };

  console.log('Supplementary discovery pass (R8.8):');

  // (a) Board-filter form: `filter = <boardFilterId> AND updated >= <date>`.
  // The adapter resolves the board config internally and uses the filter when
  // readable (it throws if neither a filter nor projects are available).
  let filterItems: number | null = null;
  let filterStatus: number | null = null;
  try {
    const supp = await countSupplementaryItems(adapter, ctx, boardId, supplementaryQuery);
    filterItems = supp.items;
    filterStatus = supp.lastHttpStatus;
  } catch (error: unknown) {
    // A thrown error here means the adapter could not build the board-filter
    // JQL (no readable filter). Report that without leaking any detail.
    filterItems = null;
    console.log(
      `  filter = <boardFilterId> AND updated >= <date>: not available (adapter could not resolve a readable board filter)`,
    );
  }
  if (filterItems !== null) {
    console.log(
      `  filter = <boardFilterId> AND updated >= <date>: ${filterItems} item(s) (HTTP ${filterStatus ?? 'n/a'})`,
    );
  }

  // (b) Explicit `project in (...)` fallback. Collect project IDs from the board
  // config's scope filter (if it exposes a project clause) and, failing that,
  // from a bounded sample of the board's work items. We never print the IDs.
  const projectIds = new Set<string>();
  try {
    const scopeConfig = await adapter.get_scope_config(ctx, boardId);
    const query = scopeConfig.scopeFilter.query;
    if (query) {
      const m = /project\s+(?:=|in)\s*\(?\s*([^)]+?)\s*\)?(?:\s+AND|\s*$)/i.exec(query);
      if (m && m[1]) {
        for (const raw of m[1].split(',')) {
          const p = raw.trim().replace(/^["']|["']$/g, '');
          if (p) projectIds.add(p);
        }
      }
    }
  } catch {
    // Board config unreadable (e.g. 401/403) — fall through to item sampling.
  }
  if (projectIds.size === 0 && sprintResolved) {
    // Sample project IDs from a single supplementary page's items (SourceItem
    // carries a neutral projectId). We take at most one page and keep only the
    // distinct project IDs, never their values in output.
    try {
      const sample = await adapter.fetch_work_items(ctx, boardId, supplementaryQuery, {
        sequenceKey: 'probe:project-sample',
        cursor: null,
      });
      for (const item of sample.items as SourceItem[]) {
        if (item.projectId) projectIds.add(item.projectId);
      }
    } catch {
      // Ignore sampling failures; the fallback simply reports 0 projects.
    }
  }

  const fallback = await countProjectInFallback(
    { mode: 'api_token', ...apiEnv },
    counter.onRequest,
    [...projectIds],
    updatedSinceDate(sinceIso),
  );
  if (fallback.projectCount === 0) {
    console.log('  project in (...) AND updated >= <date>: no project IDs discovered for this board; fallback not run');
  } else {
    console.log(
      `  project in (...) AND updated >= <date>: ${fallback.items} item(s) across ${fallback.projectCount} project(s) (HTTP ${fallback.lastHttpStatus})`,
    );
  }
  console.log('');

  // --- 3. Per-endpoint request totals (R12.13) -----------------------------
  const summary = counter.summary();
  console.log('Logical endpoint request totals (R12.13):');
  for (const [endpoint, n] of Object.entries(summary.byEndpoint)) {
    console.log(`  ${endpoint}: ${n}`);
  }
  console.log(`  total: ${summary.total}`);
}

main().catch((error: unknown) => {
  // Print only the error name + message. Adapter/env errors are designed to be
  // value-free (env errors name the variable only; the http client never puts
  // secrets in messages), but we still avoid dumping stacks that could carry a
  // URL with a query string.
  const name = error instanceof Error ? error.name : 'Error';
  const message = error instanceof Error ? error.message : String(error);
  console.error(`✗ Probe failed (${name}): ${message}`);
  process.exitCode = 1;
});
