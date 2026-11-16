# Implementation Plan

Agent safety rules for every task (from `deployment-safety`):
- Test only locally against the dev database (`.env.local`). Never run anything against production.
- Never push to GitHub, never run the Vercel CLI, never use the `deploy-to-vercel` skill.
- Run Prisma only through `npm run db:*` scripts. Never run raw `npx prisma ...`.
- Never read, print or write the value of `CRON_SECRET` or any credential. Refer to env vars by name only.
- Tests use a fake secret generated inside the test (e.g. by fast-check), never a real one.

- [x] 1. Write bug condition exploration test
  - **Property 1: Bug Condition** - Authorized cron GET runs the purge once and returns its result
  - **CRITICAL**: This test MUST FAIL on unfixed code - failure confirms the bug exists
  - **DO NOT attempt to fix the test or the code when it fails**
  - **NOTE**: This test encodes the expected behavior - it will validate the fix when it passes after implementation
  - **GOAL**: Surface counterexamples that demonstrate the bug exists
  - **Scoped PBT Approach**: The bug is deterministic (route has no GET export), so scope the property to authorized GETs: `isBugCondition(X)` where `X.method = "GET"`, a non-empty server `CRON_SECRET` and header `Authorization: Bearer <CRON_SECRET>`
  - Create `tests/unit/api/system-purge-cron.test.ts`. Mock `@/lib/services/retentionService` so `retentionService.purge` is a `vi.fn()` resolving a `PurgeResult`, and mock `@/middleware/authGuard` the same way the existing `tests/unit/api/system-purge.test.ts` does
  - Set `process.env.CRON_SECRET` per case to a fast-check generated `fc.string({ minLength: 1 })` value and restore it in `afterEach`
  - Assert, per `expectedBehavior` in design: `typeof mod.GET === 'function'`; GET with `Authorization: Bearer <secret>` returns 200, body deep-equals the mocked `PurgeResult` (`responsesDeleted`, `auditLogsDeleted`, `pollsHardDeleted`) and `purge` is called exactly once; response text does not contain the secret
  - Assert route config: `mod.dynamic === 'force-dynamic'` and `mod.runtime === 'nodejs'`
  - Add the design's cause-2 check: with `withAuth` mocked to reject (no session), a POST carrying a valid bearer header returns 401 and `purge` is not called. This part should pass on unfixed code and documents that the header is ignored
  - Run `npx vitest --run tests/unit/api/system-purge-cron.test.ts` on UNFIXED code
  - **EXPECTED OUTCOME**: Test FAILS (`GET` is undefined, `dynamic` is undefined). This proves the bug exists
  - Document counterexamples found (e.g. "`mod.GET` is undefined, so Next.js returns 405 for every scheduled call"; "`mod.dynamic` is undefined")
  - Mark task complete when test is written, run, and failure is documented
  - _Requirements: 1.1, 1.2, 2.1_

- [x] 2. Write preservation property tests (BEFORE implementing fix)
  - **Property 2: Preservation** - POST and purge semantics unchanged
  - **IMPORTANT**: Follow observation-first methodology
  - Covers design Property 5. Non-bug inputs are every request where `isBugCondition(X)` is false (POST and other methods) plus every direct caller of `retentionService.purge()`
  - Observe on UNFIXED code: run `npx vitest --run tests/unit/api/system-purge.test.ts tests/unit/services/retentionService.test.ts tests/unit/services/retentionPurgeExemption.test.ts tests/properties/retention.prop.test.ts tests/properties/auditLogCompleteness.prop.test.ts` and confirm all pass. Do not edit these files
  - Read `lib/services/retentionService.ts` and record the current cutoff arithmetic (`new Date(now)` + `setDate(getDate() - days)`), the `where` objects and the delete order (age-based responses → age-based audit logs → find soft-deleted pulse polls → their responses → their audit logs → their questions → polls) and the single `DATA_PURGED` log with actor `system`
  - Create `tests/properties/purgePreservation.prop.test.ts` (fast-check, `numRuns` ≥ 100):
    - For random `now` (use `vi.useFakeTimers()` / `vi.setSystemTime`) and random `RETENTION_RESPONSES_DAYS` / `RETENTION_AUDIT_DAYS` values, use a recording mock db and assert `purge()` issues the same ordered `(model, method, where)` sequence as an inline copy of the pre-refactor formulas (including `isDeleted: true`, `type: 'pulse'`, `updatedAt: { lt }`)
    - For random mocked counts, the logger receives exactly one `DATA_PURGED` call with actor `system` and metadata equal to the three counts
  - Run the new test on UNFIXED code
  - **EXPECTED OUTCOME**: Tests PASS (this confirms baseline behavior to preserve)
  - Mark task complete when tests are written, run, and passing on unfixed code
  - _Requirements: 3.1, 3.2, 3.3, 3.4, 3.5_

- [x] 3. Fix for the daily purge cron returning 405 and never purging

  - [x] 3.1 Extract `buildPurgeCriteria()` in `lib/services/retentionService.ts`
    - Export `SOFT_DELETED_POLL_GRACE_DAYS = 30`, the `PurgeCriteria` interface and pure `buildPurgeCriteria(now, { responsesDays, auditDays, pollGraceDays? })` exactly as specified in design (no DB access, no clock access)
    - Keep the same `new Date(now)` + `setDate(getDate() - days)` arithmetic
    - Refactor `purge()` to call `buildPurgeCriteria(new Date(), { responsesDays: config.RETENTION_RESPONSES_DAYS, auditDays: config.RETENTION_AUDIT_DAYS })` and pass the returned `where` objects to the same `deleteMany`/`findMany` calls in the same order. Do not change the cascade, result shape or `DATA_PURGED` log
    - Run the retention suites from task 2 plus `tests/properties/purgePreservation.prop.test.ts`; all must pass with no edits
    - _Bug_Condition: n/a (shared criteria for purge and dry run)_
    - _Preservation: purge() cutoffs, where objects, delete order and single DATA_PURGED entry unchanged_
    - _Requirements: 2.7, 3.3_

  - [x] 3.2 Write unit tests for `buildPurgeCriteria()`
    - In `tests/unit/services/retentionCriteria.test.ts`: a known `now` gives the expected cutoff dates and `where` objects, including `type: 'pulse'`, `isDeleted: true` and the 30-day default grace; `pollGraceDays` override is honored; input `now` is not mutated
    - _Requirements: 2.7, 3.3_

  - [x] 3.3 Add read-only `countPurgeable(now?: Date)` to `RetentionService`
    - Add to the interface and factory in `lib/services/retentionService.ts`, using `buildPurgeCriteria()`
    - `responsesDeleted = db.response.count({ where: responsesWhere })`, `auditLogsDeleted = db.auditLog.count({ where: auditLogsWhere })`, `pollsHardDeleted` = length of `db.poll.findMany({ where: pollsToHardDeleteWhere, select: { id: true } })`
    - Informational `cascade` counts: responses with `pollId IN pollIds AND createdAt >= responseCutoff`, audit logs with `pollId IN pollIds AND createdAt >= auditLogCutoff`, questions with `pollId IN pollIds`
    - Return `{ dryRun: true, counts: PurgeResult, cascade: { responses, auditLogs, questions }, cutoffs }`
    - Never call `deleteMany`, `update*`, `$transaction` or `logger.log`
    - _Expected_Behavior: dry-run counts equal purge() counts on identical data; no writes; no audit entry; labelled dryRun_
    - _Preservation: existing mocked-db retention tests unaffected_
    - _Requirements: 1.4, 2.7, 2.8_

  - [x] 3.4 Write unit tests for `countPurgeable()`
    - In `tests/unit/services/retentionCountPurgeable.test.ts` with mocked prisma on a seeded fixture: expected counts and cascade numbers; `deleteMany`, `update`, `updateMany`, `$transaction` and `logger.log` never called; result has `dryRun: true`; empty `pollIds` gives zero cascade counts
    - _Requirements: 2.7, 2.8_

  - [x] 3.5 Write property test for dry-run count parity
    - **Property 4: Dry Run** - Dry-run counts match what purge() would delete
    - Covers design Property 4. In `tests/properties/purgeCron.prop.test.ts` (fast-check, `numRuns` ≥ 100)
    - For random fixtures of responses, audit logs and polls (varying `createdAt`/`updatedAt`, `isDeleted`, `type` `pulse`/`retro`) with ages kept away from exact boundaries (reuse the boundary-safe arbitrary pattern from `tests/properties/retention.prop.test.ts`) and a fixed `now`: `countPurgeable(now).counts` deep-equals `purge()`'s result on a fresh copy of the same in-memory store; `countPurgeable` leaves its store unchanged and never calls the logger
    - _Requirements: 2.7, 2.8_

  - [x] 3.6 Create `lib/system/cronAuth.ts` with `isAuthorizedCronRequest(header, secret)`
    - Implement as in design: return false for unset/empty secret, missing header, header not starting with case-sensitive `Bearer ` (single space), or empty token; otherwise compare SHA-256 digests of token and secret with `timingSafeEqual` from `node:crypto`
    - No trimming, no logging
    - _Bug_Condition: isBugCondition(X) where X.method = "GET"_
    - _Expected_Behavior: exact constant-time match only; empty secret never matches, including `Bearer `_
    - _Requirements: 2.1, 2.2, 2.3, 2.4_

  - [x] 3.7 Write unit tests for `isAuthorizedCronRequest`
    - In `tests/unit/system/cronAuth.test.ts`: exact match true; `null`, `Basic …`, `bearer …`, `Bearer` (no space), `Bearer ` (empty token), extra or trailing spaces, prefix and suffix of the secret all false; multibyte secret matches only exactly; empty or undefined secret always false, including header `Bearer `
    - _Requirements: 2.2, 2.3_

  - [x] 3.8 Create `lib/system/cronSteps.ts`
    - Export `CronStep`, `CronStepOutcome`, `CronRunResult`, `additionalCronSteps: CronStep[] = []` and `runCronSteps(purge, steps = additionalCronSteps, log = console.error)` as specified in design
    - Purge always runs first and is not part of the registrable list. If it throws, rethrow and run no later step
    - Each later step runs sequentially in its own `try/catch`; on failure log `cron step "<name>" failed` plus the error name only, record `{ name, ok: false }`, never change `purge`
    - Add a TSDoc block documenting the contract for later features (e.g. jira-evidence-engine): append a `CronStep`, idempotent, no inter-step dependencies, finish well inside the function max duration, no secrets in errors or results
    - Register no extra steps and add no diagnostics code
    - _Expected_Behavior: purge result returned unchanged regardless of later step failures_
    - _Requirements: 2.6_

  - [x] 3.9 Write unit tests for `runCronSteps`
    - In `tests/unit/system/cronSteps.test.ts`: no extra steps → `{ purge, steps: [] }`; purge throws → rethrows and later steps not run; a throwing later step → recorded `ok: false`, purge unchanged; logged message contains the step name and error name but not the error message
    - _Requirements: 2.6_

  - [x] 3.10 Write property test for cron step isolation
    - **Property 3: Step Isolation** - Later cron step failures do not affect the purge result
    - Covers design Property 3. In `tests/properties/purgeCron.prop.test.ts` (`numRuns` ≥ 100)
    - For random arrays of extra steps with unique names that randomly resolve or throw: `runCronSteps` returns the purge result unchanged and `steps` lists every step name in order with the correct `ok` flag; outcomes carry no error messages
    - _Requirements: 2.6_

  - [x] 3.11 Add the `GET` handler and route segment config to `app/api/system/purge/route.ts`
    - Add `export const dynamic = 'force-dynamic'` and `export const runtime = 'nodejs'` with the comment from design
    - Add `GET(request: Request)` (not wrapped in `withAuth`): read `process.env.CRON_SECRET` at request time; unset/empty → log `cron purge: CRON_SECRET is not configured` and return the standard `INTERNAL_ERROR` response; failed `isAuthorizedCronRequest` → standard 401 `UNAUTHORIZED`; otherwise `runCronSteps(() => retentionService.purge())` and return `purge` alone when `steps` is empty, else `{ ...purge, steps }`; on throw log `cron purge: purge step failed` and return `INTERNAL_ERROR`
    - Use the existing error helpers in `lib/api/` (read them first; match the names actually exported)
    - Do not touch the `POST` export. Do not change `lib/config.ts` or `vercel.json`
    - Never log or return the header, token or secret. Add no audit entry (only `purge()` logs `DATA_PURGED`)
    - _Bug_Condition: isBugCondition(X) where X.method = "GET"_
    - _Expected_Behavior: expectedBehavior(X, result, serverSecret) from design: 200 + PurgeResult and one purge call when authorized; 401 when secret set and header wrong; 500 when secret unset/empty or purge throws; no secret material anywhere_
    - _Preservation: POST byte-for-byte unchanged; other methods still 405; vercel.json unchanged_
    - _Requirements: 2.1, 2.2, 2.3, 2.4, 2.5, 2.6, 2.9, 3.1, 3.4_

  - [x] 3.12 Extend unit tests for the cron `GET`
    - Add to `tests/unit/api/system-purge-cron.test.ts`: secret unset → 500 `INTERNAL_ERROR`, purge not called; secret `""` with header `Bearer ` → 500; missing header → 401 `UNAUTHORIZED`; `purge` rejects → 500 `INTERNAL_ERROR` with no error detail; spy on `console.error`/`console.log` and assert no output and no response text contains the secret or token
    - Assert that a successful cron GET results in exactly one `DATA_PURGED` logger call (via a mocked logger and the real `purge()` on a mocked db)
    - _Requirements: 2.2, 2.3, 2.4, 2.5, 2.9_

  - [x] 3.13 Write property test for unauthorized and misconfigured GETs
    - **Property 5: Fail Closed** - Unauthorized or misconfigured cron GET never purges
    - Covers design Properties 1 and 2 at scale. In `tests/properties/purgeCron.prop.test.ts` (`numRuns` ≥ 100)
    - Authorized: `fc.string({ minLength: 1 })` secret, header `Bearer ${secret}`, random `PurgeResult` of `fc.nat()` counts → 200, body deep-equals counts, purge called once, body text excludes the secret
    - Unauthorized: headers from `fc.oneof(fc.constant(null), fc.string(), fc.string().map(s => 'Bearer ' + s), mutations of the valid header)` filtered to `header !== 'Bearer ' + secret` → purge never called, status 401
    - Misconfigured: secret `undefined` or `''`, any header → purge never called, status 500
    - _Requirements: 2.1, 2.2, 2.3, 2.4_

  - [x] 3.14 Add the local dry-run script, npm script and pinned `tsx`
    - Read `scripts/prisma-dev.js` first and mirror its env-loading and `maskUrl` approach
    - Create `scripts/purge-dry-run.js` with an exported, testable `resolveTarget(argv, files)`: default uses `.env.local` and refuses to run if the URL contains a `PROD_HOST_MARKERS` entry; `--prod` selects `.env` and prints a warning with the host only (no user or password). Pass `DATABASE_URL`, `DIRECT_URL` and `RETENTION_*` from the chosen file into the child env and spawn `npx tsx scripts/purge-dry-run.ts`
    - Create `scripts/purge-dry-run.ts`: call `createRetentionService(...).countPurgeable()`, print the `DRY RUN — nothing deleted` report from design (target label and masked host, cutoffs, three counts, cascade line), then `prisma.$disconnect()`. Non-zero exit on error with a message that excludes credentials
    - Add `"purge:dry-run": "node scripts/purge-dry-run.js"` to `package.json` and `"tsx": "4.21.0"` as a pinned direct devDependency; run `npm install` to update the lockfile
    - The `--prod` path is implemented for the owner. The agent must never invoke it
    - _Expected_Behavior: read-only COUNT/SELECT queries, no audit entry, labelled dry run, dev by default_
    - _Requirements: 1.4, 2.7, 2.8, 3.6_

  - [x] 3.15 Write unit tests for `resolveTarget`
    - In `tests/unit/scripts/purgeDryRun.test.ts` with fake env-file contents (fake hosts and fake passwords only): default picks `.env.local`; a prod-marker URL without `--prod` is refused; `--prod` picks `.env`; the warning contains the host but not the password or user
    - Do not read the real `.env` or `.env.local` in tests
    - _Requirements: 2.7, 3.6_

  - [x] 3.16 Document `CRON_SECRET`
    - Read `docs/ENVIRONMENTS.md` first and follow its existing format
    - Add `CRON_SECRET`: purpose (authenticates the Vercel Cron GET to `/api/system/purge`), set by the owner in the Vercel dashboard for Production, local value goes in `.env.local`, never commit it, generate with e.g. `openssl rand -hex 32`; note that the route fails closed with 500 when it is unset
    - Add a `.env.local` guidance note naming `CRON_SECRET` only, with no value. Document `npm run purge:dry-run` (dev by default) and that `-- --prod` is an owner-only action
    - If a tracked `.env.example` exists, add `CRON_SECRET=` with an empty placeholder. Do not open or edit `.env` or `.env.local`
    - _Requirements: 2.3, 2.4, 3.6_

  - [ ]* 3.17 Write optional dev-DB smoke test for the dry run
    - Create `tests/smoke/purgeDryRun.smoke.test.ts` under `vitest.smoke.config.ts` (dev DB only; the config refuses the prod host)
    - Seed one old response, one recent response, one old audit log, one soft-deleted pulse poll backdated past 30 days and one soft-deleted retro poll; run `countPurgeable()`; assert it reports at least the seeded eligible rows and excludes the retro poll; assert DB row counts are unchanged afterwards; clean up seeded rows
    - Never call `purge()` in this test
    - _Requirements: 2.7, 2.8, 3.6_

  - [x] 3.18 Verify bug condition exploration test now passes
    - **Property 1: Expected Behavior** - Authorized cron GET runs the purge once and returns its result
    - **IMPORTANT**: Re-run the SAME test from task 1 - do NOT write a new test
    - The test from task 1 encodes the expected behavior
    - When this test passes, it confirms the expected behavior is satisfied
    - Run `npx vitest --run tests/unit/api/system-purge-cron.test.ts`
    - **EXPECTED OUTCOME**: Test PASSES (confirms bug is fixed)
    - _Requirements: 2.1, 2.2, 2.3, 2.4, 2.5, 2.6, 2.9_

  - [x] 3.19 Verify preservation tests still pass
    - **Property 2: Preservation** - POST and purge semantics unchanged
    - **IMPORTANT**: Re-run the SAME tests from task 2 - do NOT write new tests
    - Run `tests/properties/purgePreservation.prop.test.ts` and the unchanged suites listed in task 2
    - **EXPECTED OUTCOME**: Tests PASS (confirms no regressions)
    - Confirm `git diff` shows no change to `vercel.json`, `lib/config.ts`, the `POST` export or `tests/unit/api/system-purge.test.ts`
    - _Requirements: 3.1, 3.2, 3.3, 3.4, 3.5_

- [x] 4. Checkpoint - Ensure all tests pass
  - Run `npx tsc --noEmit` and fix all type errors
  - Run `npm run lint` and fix new lint errors
  - Run `npm test` and ensure the full suite is green
  - Run `npm run build` and ensure it succeeds without executing the purge at build time (confirms `force-dynamic`)
  - Ensure all tests pass, ask the user if questions arise.
  - _Requirements: 3.5_

- [x] 5. Final local verification against the DEV database only
  - Run `npm run purge:dry-run` with no flags. Confirm the output starts with `DRY RUN — nothing deleted` and the target is the dev host
  - **Do NOT run `npm run purge:dry-run -- --prod`** and do not run anything else against production
  - Do not run a real purge or the curl checks as part of this task; the owner runs those with `npm run dev` if wanted
  - Report the dev counts to the owner, then stop. Do not commit, push or deploy unless the owner explicitly asks
  - _Requirements: 2.7, 2.8, 3.6_

## Owner Actions (not agent tasks)

The agent must never perform these. They are listed so the owner can run the rollout from the design.

- Optional local cron check on the dev DB: put `CRON_SECRET` in `.env.local`, run `npm run dev`, then call `/api/system/purge` with and without the bearer header (expect 200 / 401), and with the secret removed (expect 500). This runs a real purge on the dev DB.
- Run `npm run purge:dry-run -- --prod` and review the per-class counts. This is the backlog the first scheduled run will permanently delete. Adjust `RETENTION_*` in Vercel or hold the rollout if the numbers are unexpected.
- Generate a strong random value and add `CRON_SECRET` for the Production environment in the Vercel dashboard.
- Approve and perform the push of `phase-2-retro` to `main`, which auto-deploys to the live site.
- After the next 02:00 UTC run, check the Vercel Cron Jobs log for HTTP 200 and the newest `DATA_PURGED` audit entry for the counts.
