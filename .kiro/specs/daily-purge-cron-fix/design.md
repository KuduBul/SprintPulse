# Daily Purge Cron Fix Bugfix Design

## Overview

`vercel.json` schedules `GET /api/system/purge` daily at `0 2 * * *`. The route (`app/api/system/purge/route.ts`) only exports `POST = withAuth(...)`, so the scheduled GET gets HTTP 405 and `retentionService.purge()` never runs on schedule. Retention windows for responses, audit logs and soft-deleted pulse polls are never applied.

The fix is small and additive:

1. Add a `GET` handler to the same route. It authenticates with `Authorization: Bearer <CRON_SECRET>` using a constant-time comparison, fails closed with HTTP 500 when `CRON_SECRET` is unset or empty, and runs the purge through a minimal ordered list of cron steps.
2. Add `lib/system/cronSteps.ts`, a documented extension point. The purge is always the first step. Its result is returned unchanged. Later steps (none in this bugfix) run in isolation, and their failures are reported under a separate key.
3. Factor the cutoff and filter construction in `retentionService` into an exported pure function, `buildPurgeCriteria()`. Both `purge()` and a new read-only `countPurgeable()` method use it, so dry-run counts cannot drift from the real purge.
4. Add a local dry-run script (`scripts/purge-dry-run.js` wrapper plus `scripts/purge-dry-run.ts`, npm script `purge:dry-run`). It defaults to the dev database (`.env.local`), only targets production with an explicit `--prod` flag, runs COUNT/SELECT queries only, and never writes an audit entry.

`POST /api/system/purge` is left byte-for-byte unchanged. `purge()` semantics, order of deletes and its single `DATA_PURGED` audit entry are unchanged. `retentionService.purge()` already writes that entry, so the cron path adds no second one.

## Glossary

- **Bug_Condition (C)**: The request is an HTTP GET to `/api/system/purge` (the method Vercel Cron uses). On unfixed code every such request returns 405 and the purge never runs.
- **Property (P)**: For a GET with a valid bearer token and a non-empty server secret, the purge runs exactly once and the response is HTTP 200 with the `PurgeResult` counts. For any other GET, the purge does not run and the response is 401 (bad/missing token) or 500 (secret unset/empty).
- **Preservation**: Behavior for every non-GET request (the facilitator POST via `withAuth`), `purge()` semantics, `vercel.json` scheduling and all other routes/services stay the same.
- **F / F'**: The unfixed route module / the fixed route module.
- **`retentionService.purge()`**: In `lib/services/retentionService.ts`. Deletes responses older than `RETENTION_RESPONSES_DAYS`, audit logs older than `RETENTION_AUDIT_DAYS`, and hard-deletes soft-deleted pulse polls with `updatedAt` older than 30 days (with their responses, audit logs and questions). Logs one `DATA_PURGED` entry, actor `system`.
- **`PurgeResult`**: `{ responsesDeleted, auditLogsDeleted, pollsHardDeleted }`.
- **`CRON_SECRET`**: Server env var. When set on the Vercel project, Vercel Cron sends `Authorization: Bearer <CRON_SECRET>`. The owner sets it in the Vercel dashboard; locally it lives in `.env.local`.
- **Cron step**: A named async unit of work run by the cron GET, registered in `lib/system/cronSteps.ts`.
- **Dry run**: A read-only count of what `purge()` would delete, labelled `DRY RUN — nothing deleted`.

## Bug Details

### Bug Condition

The bug manifests whenever Vercel Cron (or anyone) sends a GET to `/api/system/purge`. Next.js App Router returns 405 for methods a route does not export, and the route exports only `POST`. Even a POST from the scheduler would fail with 401 because `withAuth` requires a Supabase facilitator session and ignores the `Authorization: Bearer` header.

**Formal Specification:**
```
FUNCTION isBugCondition(X)
  INPUT: X of type HttpRequest to /api/system/purge
  OUTPUT: boolean

  RETURN X.method = "GET"
END FUNCTION

FUNCTION expectedBehavior(X, result, serverSecret)
  // serverSecret = process.env.CRON_SECRET at request time
  IF serverSecret IS unset OR serverSecret = "" THEN
    RETURN result.status = 500
           AND result.body.error.code = "INTERNAL_ERROR"
           AND purgeCallCount = 0
  ELSE IF X.authorization = "Bearer " + serverSecret   // constant-time, token non-empty
    RETURN result.status = 200
           AND result.body = PurgeResult returned by purge()
           AND purgeCallCount = 1
  ELSE
    RETURN result.status = 401
           AND result.body.error.code = "UNAUTHORIZED"
           AND purgeCallCount = 0
  END IF
  AND serverSecret, token, X.authorization NOT IN (result.body, logs)
END FUNCTION
```

### Examples

- Scheduled run, `CRON_SECRET=s3cr3t`, header `Authorization: Bearer s3cr3t`. Expected: 200, `{"responsesDeleted":12,"auditLogsDeleted":40,"pollsHardDeleted":1}`, one `DATA_PURGED` entry. Actual (unfixed): 405, nothing purged.
- GET with no `Authorization` header, secret set. Expected: 401 `UNAUTHORIZED`, no purge. Actual: 405.
- GET with `Authorization: Bearer wrong`, or `Basic s3cr3t`, or `Bearer s3cr3t ` (trailing space), or `bearer s3cr3t` (wrong scheme case). Expected: 401, no purge. Actual: 405.
- Edge case: `CRON_SECRET` unset or `""`, header `Authorization: Bearer ` (empty token). Expected: 500 `INTERNAL_ERROR`, no purge. The empty secret never matches. Actual: 405.
- Edge case: valid token, `purge()` throws (DB down). Expected: 500 `INTERNAL_ERROR`, no secret or error detail in the body. Actual: 405.

## Expected Behavior

### Preservation Requirements

**Unchanged Behaviors:**
- `POST /api/system/purge` keeps its exact code: `withAuth`, 200 with `PurgeResult`, 401 without a session, 500 `INTERNAL_ERROR` on failure. No dry-run flag is added.
- `tests/unit/api/system-purge.test.ts` passes without edits.
- `retentionService.purge()` keeps the same cutoffs (`RETENTION_RESPONSES_DAYS` default 90, `RETENTION_AUDIT_DAYS` default 365, 30 days for soft-deleted polls), the same `where` objects, the same delete order (age-based responses → age-based audit logs → find pulse polls → their responses → their audit logs → their questions → polls), the retro exemption (`type: 'pulse'`), and the single `DATA_PURGED` entry with actor `system`.
- Existing retention tests (`tests/unit/services/retentionService.test.ts`, `tests/unit/services/retentionPurgeExemption.test.ts`, `tests/properties/retention.prop.test.ts`, `tests/properties/auditLogCompleteness.prop.test.ts`) pass without edits.
- `vercel.json` still schedules `/api/system/purge` at `0 2 * * *` (file not modified).
- `lib/config.ts` is not changed. `CRON_SECRET` is read from `process.env` at request time, so a missing secret cannot crash app startup.

**Scope:**
All requests that are not GET to `/api/system/purge` are unaffected. This includes:
- Facilitator POSTs with or without a session
- Other HTTP methods (PUT, PATCH, DELETE) which still get Next.js's default 405
- Every other route and service in the app

## Hypothesized Root Cause

1. **Missing GET export**: The route was written for a manual "purge now" button and only exports `POST`. Vercel Cron always uses GET, so Next.js responds 405 before any code runs. This is the primary cause and is visible in `app/api/system/purge/route.ts`.

2. **Wrong auth model for a scheduler**: `withAuth` resolves a Supabase cookie session. A scheduler has no session; it can only present `Authorization: Bearer <CRON_SECRET>`. No code path reads that header.

3. **`CRON_SECRET` not configured**: There is no reference to `CRON_SECRET` in the codebase, and it is likely not set on the Vercel project, so Vercel sends no bearer header today. The fix must fail closed when it is absent.

4. **No visibility**: Nothing reports failed cron runs, and there is no read-only way to see the purge backlog. This hid the defect and makes the first real run risky.

Not yet confirmed from Vercel Cron logs (the Vercel CLI is off-limits). The exploratory test confirms causes 1 and 2 locally.

## Correctness Properties

Property 1: Bug Condition - Authorized cron GET runs the purge once and returns its result

_For any_ GET request to `/api/system/purge` where the server `CRON_SECRET` is a non-empty string and the `Authorization` header equals `Bearer ` followed by exactly that secret, the fixed handler SHALL call `retentionService.purge()` exactly once and return HTTP 200 with a JSON body deep-equal to the returned `PurgeResult` (no extra keys from later cron steps when none are registered). If `purge()` throws, it SHALL return HTTP 500 `INTERNAL_ERROR`. The response body SHALL never contain the secret or the supplied token.

**Validates: Requirements 2.1, 2.4, 2.5, 2.6, 2.9**

Property 2: Bug Condition - Unauthorized or misconfigured cron GET never purges

_For any_ GET request where the `Authorization` header is absent or is any string other than `Bearer <CRON_SECRET>` (wrong scheme, wrong case, extra whitespace, prefix/suffix of the secret, empty token), or where `CRON_SECRET` is unset or empty, the fixed handler SHALL NOT call `retentionService.purge()` and SHALL return HTTP 401 `UNAUTHORIZED` when the secret is configured, or HTTP 500 `INTERNAL_ERROR` when it is not. The response body SHALL never contain the secret, the token or the header.

**Validates: Requirements 2.2, 2.3, 2.4**

Property 3: Bug Condition - Later cron step failures do not affect the purge result

_For any_ list of additional cron steps registered after the purge, where any subset of them throws, the cron runner SHALL return the purge result unchanged and the handler SHALL still return HTTP 200 for a successful purge. Failed steps SHALL be reported by name under a separate `steps` key, without error messages that could carry secrets.

**Validates: Requirements 2.6**

Property 4: Bug Condition - Dry-run counts match what purge() would delete

_For any_ seeded fixture of responses, audit logs and polls (varying `createdAt`/`updatedAt`, `isDeleted`, `type` of `pulse` or `retro`) and a fixed `now`, `countPurgeable()` SHALL return `responsesDeleted`, `auditLogsDeleted` and `pollsHardDeleted` equal to the counts `purge()` returns on an identical fixture with the same `now`. `countPurgeable()` SHALL call no delete/update method and SHALL not call the audit logger.

**Validates: Requirements 2.7, 2.8**

Property 5: Preservation - POST and purge semantics unchanged

_For any_ request that is not a GET (isBugCondition returns false), the fixed route SHALL produce the same result as the original route. `retentionService.purge()` SHALL issue the same queries with the same `where` objects in the same order and write the same single `DATA_PURGED` entry as before the refactor.

**Validates: Requirements 3.1, 3.2, 3.3, 3.4, 3.5**

## Fix Implementation

### Changes Required

Assuming our root cause analysis is correct:

**File**: `lib/services/retentionService.ts`

**Function**: `buildPurgeCriteria` (new, exported, pure), `purge`, `countPurgeable` (new)

**Specific Changes**:
1. **Extract shared criteria**: Add an exported pure function that takes `now` and the windows and returns the cutoffs and `where` objects. No DB access, no clock access.
   ```ts
   export const SOFT_DELETED_POLL_GRACE_DAYS = 30;

   export interface PurgeCriteria {
     responseCutoff: Date;
     auditLogCutoff: Date;
     pollHardDeleteCutoff: Date;
     responsesWhere: { createdAt: { lt: Date } };
     auditLogsWhere: { createdAt: { lt: Date } };
     pollsToHardDeleteWhere: { isDeleted: true; type: 'pulse'; updatedAt: { lt: Date } };
   }

   export function buildPurgeCriteria(
     now: Date,
     windows: { responsesDays: number; auditDays: number; pollGraceDays?: number }
   ): PurgeCriteria;
   ```
   Cutoffs use the same `new Date(now)` + `setDate(getDate() - days)` arithmetic as today, so results are identical.
2. **Refactor `purge()` to use it**: `purge()` calls `buildPurgeCriteria(new Date(), { responsesDays: config.RETENTION_RESPONSES_DAYS, auditDays: config.RETENTION_AUDIT_DAYS })` and passes the returned `where` objects to the same `deleteMany`/`findMany` calls in the same order. The cascade deletes, result shape and `DATA_PURGED` log stay as they are.
3. **Add `countPurgeable(now?: Date)`** to the `RetentionService` interface and factory. Read-only:
   - `responsesDeleted = db.response.count({ where: responsesWhere })`
   - `auditLogsDeleted = db.auditLog.count({ where: auditLogsWhere })`
   - `pollIds = db.poll.findMany({ where: pollsToHardDeleteWhere, select: { id: true } })`, `pollsHardDeleted = pollIds.length`
   - Informational only (not part of `PurgeResult`): rows that the poll cascade would also remove and that are not already counted above, i.e. responses with `pollId IN pollIds AND createdAt >= responseCutoff`, audit logs with `pollId IN pollIds AND createdAt >= auditLogCutoff`, and questions with `pollId IN pollIds`. This mirrors the purge order, where age-based deletes run before the cascade.
   - Returns `{ dryRun: true, counts: PurgeResult, cascade: { responses, auditLogs, questions }, cutoffs }`. Never calls `deleteMany`, `update*`, `$transaction` or `logger.log`.
   - The existing mocked-db tests only stub the methods `purge()` uses; adding a method does not affect them.

**File**: `lib/system/cronSteps.ts` (new)

**Function**: `runCronSteps`, `cronSteps`

**Specific Changes**:
4. **Minimal ordered step runner** with a documented contract:
   ```ts
   export interface CronStep {
     /** Stable, unique, kebab-case name, e.g. 'jira-evidence-sync'. Appears in the response. */
     name: string;
     /** Must be idempotent and safe to re-run daily. Must not throw secrets in error messages. */
     run: () => Promise<unknown>;
   }

   export type CronStepOutcome = { name: string; ok: true } | { name: string; ok: false };

   export interface CronRunResult {
     purge: PurgeResult;
     steps: CronStepOutcome[];
   }

   /** Additional steps run after the purge, in array order. Empty in this bugfix. */
   export const additionalCronSteps: CronStep[] = [];

   export async function runCronSteps(
     purge: () => Promise<PurgeResult>,
     steps: CronStep[] = additionalCronSteps,
     log: (msg: string) => void = console.error
   ): Promise<CronRunResult>;
   ```
   - The purge is always run first and is not part of the registrable list, so no registration can reorder or remove it. If `purge()` throws, `runCronSteps` rethrows and no later step runs.
   - Each later step runs sequentially in its own `try/catch`. A failure is logged as `cron step "<name>" failed` plus the error name only, and recorded as `{ name, ok: false }`. It never changes `purge`.
   - Contract for jira-evidence-engine: append a `CronStep` to `additionalCronSteps` (one-line import in this module). Steps must finish well inside the function's max duration, must not depend on each other's success, and must not include secrets or tokens in thrown errors or results.

**File**: `app/api/system/purge/route.ts`

**Function**: `GET` (new), `POST` (unchanged)

**Specific Changes**:
5. **Add route segment config** matching the other DB-backed routes:
   ```ts
   // Force dynamic rendering — the cron GET hits the database and must never be cached.
   export const dynamic = 'force-dynamic';
   export const runtime = 'nodejs';
   ```
   The existing route has neither. Without `force-dynamic`, a GET handler with no dynamic APIs may be statically evaluated at build time, which would run the purge during `next build` and cache the result. `runtime = 'nodejs'` is needed for `node:crypto`. Adding these exports does not change POST behavior.
6. **Add `GET`** (not wrapped in `withAuth`):
   ```ts
   export async function GET(request: Request) {
     const secret = process.env.CRON_SECRET;
     if (!secret) {
       console.error('cron purge: CRON_SECRET is not configured');
       return internalError();
     }
     if (!isAuthorizedCronRequest(request.headers.get('authorization'), secret)) {
       return unauthorizedError('Unauthorized');
     }
     try {
       const { purge, steps } = await runCronSteps(() => retentionService.purge());
       return NextResponse.json(steps.length > 0 ? { ...purge, steps } : purge);
     } catch {
       console.error('cron purge: purge step failed');
       return internalError();
     }
   }
   ```
   With no extra steps registered the body is exactly the `PurgeResult`. Logs never include the header, token or secret. The audit entry comes only from `purge()`.

**File**: `lib/system/cronAuth.ts` (new)

**Function**: `isAuthorizedCronRequest`

7. **Constant-time bearer check**:
   ```ts
   import { createHash, timingSafeEqual } from 'node:crypto';

   export function isAuthorizedCronRequest(header: string | null, secret: string | undefined): boolean {
     if (!secret) return false;                       // empty/unset secret never matches
     if (!header || !header.startsWith('Bearer ')) return false;
     const token = header.slice('Bearer '.length);
     if (token.length === 0) return false;
     const a = createHash('sha256').update(token, 'utf8').digest();
     const b = createHash('sha256').update(secret, 'utf8').digest();
     return timingSafeEqual(a, b);                    // both 32 bytes: no length leak, never throws
   }
   ```
   Exact match only: scheme is case-sensitive `Bearer`, single space, no trimming. This matches what Vercel sends.

**File**: `scripts/purge-dry-run.js` (new) and `scripts/purge-dry-run.ts` (new), `package.json`

8. **Env-guarded wrapper (`.js`)**, mirroring `scripts/prisma-dev.js`:
   - Default: requires `.env.local`, reads `DATABASE_URL`/`DIRECT_URL` from it, and refuses to run if the URL contains a `PROD_HOST_MARKERS` entry (`hkndasbxwfreojgigffp`).
   - `--prod`: reads `.env` instead, prints a warning naming only the target host (via the same `maskUrl` approach, no user or password), e.g. `⚠ DRY RUN against PRODUCTION host db.<ref>.supabase.co — read-only COUNT queries`. No interactive prompt (non-interactive by design); the flag is the explicit opt-in.
   - Passes `DATABASE_URL`, `DIRECT_URL` and the `RETENTION_*` values from the chosen file into the child env and spawns `npx tsx scripts/purge-dry-run.ts`.
9. **Runner (`.ts`)**: imports `createRetentionService` via the `@/` alias (tsx honors `tsconfig.json` paths), calls `countPurgeable()`, prints:
   ```
   DRY RUN — nothing deleted
   Target: dev (db.<ref>.supabase.co)
   Cutoffs: responses < 2026-…, audit logs < 2025-…, soft-deleted polls < 2026-…
   Responses older than 90 days:          12
   Audit logs older than 365 days:        40
   Soft-deleted pulse polls (>30 days):    1
     + cascade: 3 responses, 2 audit logs, 5 questions
   ```
   Then `prisma.$disconnect()`. Exit code non-zero on error, with a message that excludes credentials.
10. **npm script and dependency**: add `"purge:dry-run": "node scripts/purge-dry-run.js"` (use `npm run purge:dry-run -- --prod` for production). `tsx` is currently only a transitive dependency (4.21.0, via vite/vercel); add it as a pinned direct devDependency `"tsx": "4.21.0"` so the script does not depend on another package's internals.

**File**: `.env.local` / docs

11. **Docs**: add `CRON_SECRET` to `docs/ENVIRONMENTS.md` (purpose, set in Vercel dashboard for Production, local value in `.env.local`, never commit). Add a placeholder line to any `.env.example` if present. The owner adds the real value; no secret is written by this change.

## Testing Strategy

### Validation Approach

The testing strategy follows a two-phase approach: first, surface counterexamples that demonstrate the bug on unfixed code, then verify the fix works correctly and preserves existing behavior. All tests mock Prisma and run under `npm run test`, except the optional smoke test, which runs only under `vitest.smoke.config.ts` against the dev database.

### Exploratory Bug Condition Checking

**Goal**: Surface counterexamples that demonstrate the bug BEFORE implementing the fix. Confirm or refute the root cause analysis. If we refute, we will need to re-hypothesize.

**Test Plan**: In a new file `tests/unit/api/system-purge-cron.test.ts`, import the route module and assert that `GET` exists and that a GET with a valid bearer token returns 200 and calls the mocked `retentionService.purge()` once. Also send a POST with a valid bearer header but with `withAuth` mocked to reject (no session) to show the header is ignored. Run on UNFIXED code.

**Test Cases**:
1. **GET export missing**: `typeof mod.GET` is `undefined` (will fail on unfixed code)
2. **Authorized GET purges**: valid `Bearer` header, expect 200 and `purge` called once (will fail on unfixed code)
3. **Bearer header ignored on POST**: with a session-rejecting `withAuth` mock, a POST carrying a valid bearer returns 401 and `purge` is not called (confirms cause 2 on unfixed code)
4. **Static caching risk**: `mod.dynamic` is `undefined` on unfixed code (will fail on unfixed code)

**Expected Counterexamples**:
- `GET` is undefined, so Next.js would return 405 for every scheduled call
- Possible causes: missing GET export, session-only auth, missing `CRON_SECRET`

### Fix Checking

**Goal**: Verify that for all inputs where the bug condition holds, the fixed function produces the expected behavior.

**Pseudocode:**
```
FOR ALL X WHERE isBugCondition(X) DO
  result := GET_fixed(X)
  ASSERT expectedBehavior(X, result, process.env.CRON_SECRET)
END FOR
```

### Preservation Checking

**Goal**: Verify that for all inputs where the bug condition does NOT hold, the fixed function produces the same result as the original function.

**Pseudocode:**
```
FOR ALL X WHERE NOT isBugCondition(X) DO
  ASSERT POST_original(X) = POST_fixed(X)
END FOR

FOR ALL fixture, now DO
  ASSERT queries(purge_original, fixture, now) = queries(purge_fixed, fixture, now)
END FOR
```

**Testing Approach**: Property-based testing is recommended for preservation checking because:
- It generates many test cases automatically across the input domain
- It catches edge cases that manual unit tests might miss
- It provides strong guarantees that behavior is unchanged for all non-buggy inputs

**Test Plan**: Observe POST and `purge()` behavior on UNFIXED code first (the existing tests already encode it), then add property tests that pin the exact `where` objects and call order.

**Test Cases**:
1. **POST unchanged**: `tests/unit/api/system-purge.test.ts` runs untouched and passes before and after the fix
2. **Purge queries unchanged**: for random `now` and random window values, record the calls a mocked db receives from `purge()`; assert the sequence of `(model, method, where)` equals the sequence built from the pre-refactor formulas (inline copy of the old cutoff arithmetic in the test)
3. **Single audit entry**: for random fixtures, the logger receives exactly one `DATA_PURGED` call with actor `system` and metadata equal to the counts, both from `purge()` directly and from the cron GET
4. **Existing retention suites**: `retentionService.test.ts`, `retentionPurgeExemption.test.ts`, `retention.prop.test.ts`, `auditLogCompleteness.prop.test.ts` pass unchanged

### Unit Tests

- `isAuthorizedCronRequest`: exact match true; `null` header, `Basic …`, `bearer …`, `Bearer` (no space), `Bearer ` (empty token), extra spaces, prefix/suffix of the secret, multibyte secrets all false; empty or undefined secret always false, including `Bearer `
- `GET`: secret unset → 500 `INTERNAL_ERROR`, purge not called; secret `""` → 500; missing header → 401 `UNAUTHORIZED`; valid → 200 with exact `PurgeResult`; `purge` rejects → 500 `INTERNAL_ERROR`; response text and `console.error`/`console.log` spy output never contain the secret or token
- Route config: `dynamic === 'force-dynamic'` and `runtime === 'nodejs'`
- `runCronSteps`: no extra steps → `{ purge, steps: [] }`; purge throws → rethrows, later steps not run; a throwing later step → recorded `ok: false`, purge unchanged
- `buildPurgeCriteria`: known `now` gives the expected cutoff dates and `where` objects (including `type: 'pulse'`, `isDeleted: true`)
- `countPurgeable` with mocked prisma on a seeded fixture: returns the expected counts and cascade numbers; `deleteMany`, `update`, `$transaction` and `logger.log` are never called; result has `dryRun: true`
- Dry-run wrapper env selection: extract the env-resolution logic into a testable function (`resolveTarget(argv, files)`); default picks `.env.local`, refuses a prod-marker URL without `--prod`, `--prod` picks `.env`, and the printed warning contains the host but no password

### Property-Based Tests

New file `tests/properties/purgeCron.prop.test.ts` (fast-check, `numRuns` ≥ 100):
- **Property 1**: `fc.string({ minLength: 1 })` secret, header `Bearer ${secret}`, random `PurgeResult` of `fc.nat()` counts from the mocked purge → status 200, body deep-equals the counts, purge called once, body text does not contain the secret
- **Property 2**: for all secrets and all header values from `fc.oneof(fc.constant(null), fc.string(), fc.string().map(s => 'Bearer ' + s), mutations of the valid header)` filtered to `header !== 'Bearer ' + secret` → purge never called and status 401; for all headers with secret `undefined` or `''` → purge never called and status 500
- **Property 3**: for random arrays of extra steps that randomly resolve or throw → `runCronSteps` returns the purge result unchanged and `steps` lists every step name in order with the correct `ok` flag
- **Property 4**: for random fixtures of responses/audit logs/polls with ages spread away from the exact boundaries (reuse the boundary-safe arbitrary pattern from `tests/properties/retention.prop.test.ts`) and a fixed `now`, `countPurgeable(now).counts` deep-equals `purge()`'s result on a fresh copy of the same in-memory store; `countPurgeable` leaves the store unchanged
- **Property 5**: for random `now` and window values, `purge()` issues the same ordered `(model, method, where)` calls as the pre-refactor formulas

### Integration Tests

- Optional smoke test `tests/smoke/purgeDryRun.smoke.test.ts` under `vitest.smoke.config.ts` (dev DB only; the config already refuses the prod host): seed one old response, one recent response, one old audit log and one soft-deleted pulse poll backdated past 30 days plus one soft-deleted retro poll, run `countPurgeable()` and assert it reports at least the seeded eligible rows and excludes the retro poll; assert row counts in the DB are unchanged afterwards; clean up seeded rows. It does not call `purge()`, so it never deletes unrelated dev data.
- Local end-to-end with `npm run dev` and `CRON_SECRET` in `.env.local`: `curl -i -H "Authorization: Bearer $CRON_SECRET" http://localhost:3000/api/system/purge` returns 200 with counts; without the header returns 401; with `CRON_SECRET` removed returns 500. This runs a real purge on the dev DB, so run the dry run first.
- `npm run build` succeeds and does not execute the purge at build time (confirms `force-dynamic`).

### Rollout

Nothing is pushed or deployed without the owner's command (deployment-safety rules).

1. **Local tests**: `npm run test` (all existing and new suites), `npm run lint`, `npm run build`. Optionally `npm run test:smoke`.
2. **Dry run against dev**: `npm run purge:dry-run`. Check the output is labelled `DRY RUN — nothing deleted` and shows the dev host.
3. **Local cron check (dev DB)**: set `CRON_SECRET` in `.env.local`, run `npm run dev` manually, and run the curl checks above.
4. **Owner-gated steps**:
   - Owner runs `npm run purge:dry-run -- --prod` and reviews the per-class counts. This is the backlog the first scheduled run will delete permanently.
   - If the counts are too large or unexpected, the owner can adjust `RETENTION_*` in Vercel or hold the rollout before going further.
   - Owner generates a strong random value (e.g. `openssl rand -hex 32`) and adds `CRON_SECRET` for the Production environment in the Vercel dashboard.
   - Owner explicitly approves the push of `phase-2-retro` to `main`, which auto-deploys.
   - After the next 02:00 UTC run, the owner checks the Vercel Cron Jobs log for HTTP 200 and the newest `DATA_PURGED` audit entry for the counts.
