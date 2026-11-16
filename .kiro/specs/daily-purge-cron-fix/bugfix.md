# Bugfix Requirements Document

## Introduction

`vercel.json` schedules a daily cron (`0 2 * * *`) at `/api/system/purge`. Vercel Cron calls that path with an HTTP GET and, when `CRON_SECRET` is set on the project, sends `Authorization: Bearer <CRON_SECRET>`. The route only exports `POST = withAuth(...)`, which needs a Supabase facilitator session. The scheduled GET gets HTTP 405, and a session-less POST would get 401. So `retentionService.purge()` has most likely never run on schedule in production. That covers the response purge (`RETENTION_RESPONSES_DAYS`, default 90), the audit log purge (`RETENTION_AUDIT_DAYS`, default 365) and the hard deletion of soft-deleted pulse polls older than 30 days.

This was found by reading the code. It has not been confirmed from Vercel logs. The Vercel CLI is off-limits, so the owner needs to check the Cron Jobs logs in the Vercel dashboard.

**Rollout risk:** once this is deployed with `CRON_SECRET` set, the purge may run in production for the first time. It will permanently delete the backlog of eligible data. Before approving deployment, the owner needs a read-only count of what would be deleted (see 2.7–2.8). Deployment follows the owner's deployment-safety rules:

- Test locally against the dev DB only.
- Push nothing to GitHub or the live site without the owner's explicit command.
- The owner adds `CRON_SECRET` in the Vercel dashboard.

**Bug condition:**

```pascal
FUNCTION isBugCondition(X)
  INPUT: X of type HttpRequest to /api/system/purge
  OUTPUT: boolean
  RETURN X.method = "GET"
END FUNCTION

// Fix Checking
FOR ALL X WHERE isBugCondition(X) DO
  result ← handler'(X)
  IF serverSecret is non-empty AND X.authorization = "Bearer " + serverSecret (constant-time)
    THEN ASSERT purge ran exactly once AND result.status = 200 AND result.body = PurgeResult counts
    ELSE ASSERT purge NOT run AND result.status ∈ {401, 500}
END FOR

// Preservation Checking
FOR ALL X WHERE NOT isBugCondition(X) DO
  ASSERT handler(X) = handler'(X)
END FOR
```

## Bug Analysis

### Current Behavior (Defect)

1.1 WHEN Vercel Cron sends the scheduled GET to `/api/system/purge` THEN the system returns HTTP 405 because the route exports no GET handler, and the purge does not run

1.2 WHEN the scheduled request carries a valid `Authorization: Bearer <CRON_SECRET>` header THEN the system ignores it, because the only handler accepts nothing except a Supabase facilitator session

1.3 WHEN the scheduled job fails every day THEN the system never applies the retention windows. Responses older than 90 days, audit logs older than 365 days and soft-deleted pulse polls older than 30 days pile up

1.4 WHEN the owner wants to know how much data a first purge would delete THEN the system cannot report counts without deleting

### Expected Behavior (Correct)

2.1 WHEN a GET to `/api/system/purge` carries `Authorization: Bearer <token>`, `CRON_SECRET` is set and non-empty on the server, and `<token>` matches it under a constant-time comparison THEN the system SHALL run `retentionService.purge()` once and return HTTP 200 with JSON holding only the `PurgeResult` counts (`responsesDeleted`, `auditLogsDeleted`, `pollsHardDeleted`)

2.2 WHEN a GET has a missing or malformed `Authorization` header, an empty token or a token that does not match THEN the system SHALL return HTTP 401 with the standard JSON error shape and SHALL NOT run the purge

2.3 WHEN `CRON_SECRET` is unset or empty on the server THEN the system SHALL return an error response for every GET (fail closed), SHALL NOT run the purge, and SHALL NOT treat an empty secret as a match for any header, including `Bearer ` with an empty token

2.4 WHEN the GET handler responds or logs THEN the system SHALL NOT include `CRON_SECRET`, the supplied token or the `Authorization` header in the response body or the logs

2.5 WHEN the cron purge succeeds THEN the system SHALL write one audit log entry with action `DATA_PURGED`, actor `system`, and metadata limited to the three counts. This matches what `retentionService.purge()` already logs and SHALL NOT add a duplicate entry

2.6 WHEN the cron GET runs THEN the system SHALL run the purge through a small, documented extension point: an ordered list of named cron steps where the purge is the first step. Later features (e.g. jira-evidence-engine) can add more steps. A failure in any added step SHALL NOT change or suppress the purge result or the HTTP 200 for a successful purge. This bugfix SHALL register only the purge step and add no diagnostics code

2.7 WHEN the owner asks for a dry run, either through the facilitator-authenticated POST with an explicit dry-run flag or through a local script against the configured database THEN the system SHALL return the counts of responses, audit logs and soft-deleted pulse polls that a purge would delete, using the same cutoffs and filters as `purge()`, and SHALL NOT delete or modify any data

2.8 WHEN a dry run executes THEN the system SHALL NOT write a `DATA_PURGED` audit entry and SHALL clearly label the result as a dry run, so it cannot be mistaken for a completed purge

2.9 WHEN the purge step throws during a cron GET THEN the system SHALL return HTTP 500 with the standard `INTERNAL_ERROR` shape and no secret material

### Unchanged Behavior (Regression Prevention)

3.1 WHEN an authenticated facilitator sends POST `/api/system/purge` without the dry-run flag THEN the system SHALL CONTINUE TO run `retentionService.purge()` through `withAuth`, return 200 with the `PurgeResult`, return 401 without a session and return 500 with `INTERNAL_ERROR` on failure

3.2 WHEN the existing tests in `tests/unit/api/system-purge.test.ts` run THEN the system SHALL CONTINUE TO pass them without changes

3.3 WHEN `retentionService.purge()` runs from any caller THEN the system SHALL CONTINUE TO use the same retention windows (`RETENTION_RESPONSES_DAYS` default 90, `RETENTION_AUDIT_DAYS` default 365, 30 days for soft-deleted polls), exclude retro polls from hard deletion, delete records in the same order and log `DATA_PURGED` with actor `system`

3.4 WHEN `vercel.json` is read THEN the system SHALL CONTINUE TO schedule `/api/system/purge` at `0 2 * * *`

3.5 WHEN any other route or service is used THEN the system SHALL CONTINUE TO behave as before, and the full existing test suite (`npm run test`) SHALL CONTINUE TO pass

3.6 WHEN local verification is performed THEN the system SHALL CONTINUE TO be tested only against the dev database (`.env.local`). Nothing is pushed to GitHub or deployed to the live site without the owner's explicit command
