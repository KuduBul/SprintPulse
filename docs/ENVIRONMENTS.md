# Environments & Database Safety

This project uses **two separate Supabase databases**. Understanding which is
which is critical — the production instance is actively in use on Vercel.

## The two databases

| | Production | Development |
|---|---|---|
| Supabase project | `hkndasbxwfreojgigffp` | `jrcnttzdgipoalxxcnuh` |
| Region | eu-central-1 | eu-west-1 |
| Configured in | `.env` (git-ignored) | `.env.local` (git-ignored) |
| Used by | Vercel production deploys | Local `npm run dev` and all local tooling |
| Retro feature flag | off | `NEXT_PUBLIC_RETRO_ENABLED=true` |

### Vercel function region

`vercel.json` pins serverless functions to `fra1` (Frankfurt), next to the
production database in eu-central-1. With the Vercel default (`iad1`,
Washington) every database round trip crossed the Atlantic, and backfill
pages took 16–22 s each instead of about 1 s. If the production database ever
moves, move the region with it. The `X-Vercel-Id` response header shows the
region that served a request (for example `…::fra1::…`).

## How env resolution works (and the trap)

- **Next.js** (the app / `npm run dev`) loads `.env` first, then **`.env.local`
  overrides it**. So the running app uses the **DEV** database. ✅
- **The Prisma CLI** (`npx prisma ...`) only reads **`.env`** by default. So a
  raw `npx prisma migrate dev` or `npx prisma db push` targets **PRODUCTION**. ⚠️
- **The Supabase MCP tool** is connected to the **PRODUCTION** project. Any write
  through it hits prod. ⚠️

This mismatch is what caused Phase 2B columns to be applied to prod while the dev
database (which the app actually uses) was left without them — surfacing as a 500.

## Safe commands — always use these

Never run `npx prisma migrate` / `db push` directly. Use the guarded wrappers,
which force the DEV database and hard-abort if they ever resolve to the prod host:

```bash
npm run db:migrate -- --name your_change   # prisma migrate dev, DEV only
npm run db:push                             # prisma db push, DEV only
npm run db:studio                           # prisma studio, DEV only
npm run db:generate                         # regenerate client (no DB write)
```

## Before handing off for testing

Run the full verification pipeline. It must be green before hand-off:

```bash
npm run verify
```

This runs, in order:
1. `check:schema` — fails if the DEV database is missing any table/column
   declared in `prisma/schema.prisma` (catches un-applied migrations / wrong DB).
2. `test` — the mocked unit + property suite (logic correctness).
3. `test:smoke` — real-database happy-path tests against the DEV database
   (catches schema drift, serialization, and migration gaps mocks cannot see).

## Applying a schema change to DEV

1. Edit `prisma/schema.prisma`.
2. `npm run db:migrate -- --name describe_change` (or apply SQL via the DEV
   `DIRECT_URL`, e.g. `prisma/phase_2b_columns.sql`).
3. `npm run db:generate`.
4. `npm run check:schema` to confirm DEV matches the schema.

## Applying a schema change to PRODUCTION

Production migrations are deliberately **not** automated here. When a feature is
ready to ship, apply the same, reviewed SQL to the production database as an
explicit, intentional step — never as a side effect of local development.

## `CRON_SECRET` (retention purge)

`CRON_SECRET` authorises the daily Vercel Cron `GET` on `/api/system/purge`.
The route fails closed:

- **Unset** → the scheduled `GET` returns **500** and nothing is purged.
- **Wrong** → the `GET` returns **401**.

| | Where it is set |
|---|---|
| Production | Vercel project → Environment Variables, set by the owner. Vercel sends `Authorization: Bearer <CRON_SECRET>` automatically on cron calls. |
| Local | `.env.local`, for testing only. |

Never commit it. Generate a strong value with:

```bash
openssl rand -base64 32
```

### Dry run before the first purge

```bash
npm run purge:dry-run              # DEV database (.env.local), default
npm run purge:dry-run -- --prod    # PRODUCTION (.env) — owner action only
```

The dry run is count-only: no deletes, no audit entry.

> ⚠️ The **first production run permanently deletes all eligible data that has
> accumulated** since retention last ran. Run the `--prod` dry run first and
> review the counts before setting `CRON_SECRET` in Vercel.

## Delivery Diagnostics experiments (feature flags)
Names only; values are set per environment (Vercel dashboard or `.env.local`).
Each flag is on only when the value is exactly `true`.
- `NEXT_PUBLIC_DIAGNOSTICS_ENABLED` — Delivery Diagnostics (existing).
- `DIAGNOSTICS_EXPERIMENTS_ENABLED` — server-side gate for experiment routes.
- `NEXT_PUBLIC_DIAGNOSTICS_EXPERIMENTS_ENABLED` — build-time gate for the
  experiments navigation entry only.
Experiments need both the Diagnostics flag and the experiments flag.

### Operator note: experiment SQL
- `prisma/flow_experiment_support.sql` creates `FlowExperiment`,
  `FlowExperimentIteration` and `BackfillRun`, adds nine nullable or defaulted
  columns to `EvidenceSnapshot` and `ExtractionJob`, and adds one partial unique
  index (one active backfill per scope). It is additive and safe to re-run.
- It is applied by hand, DEV first, and only when the owner orders it:
  `node scripts/prisma-dev.js db execute --file prisma/flow_experiment_support.sql --schema prisma/schema.prisma`.
  Never use a raw `npx prisma` command (it reads `.env`, which is production).
- With either flag off the experiment routes and pages return not-found, and the
  new tables are not read. Turn the flags on only after the SQL is applied to
  that environment.
- The Evidence retention service (`DIAG_RETENTION_RUN`) also purges experiment,
  assignment and backfill rows past 13 months or on a removed scope. That
  class runs only while `DIAGNOSTICS_EXPERIMENTS_ENABLED` is `true`.

### Operator note: daily diagnostics cron steps
- `GET /api/system/purge` (the existing 02:00 UTC cron) runs two extra steps
  after the existing purge, only while `NEXT_PUBLIC_DIAGNOSTICS_ENABLED` is
  exactly `true`: evidence retention and the extraction job sweep. With the flag
  off they are skipped without any database access and the response is unchanged.
- `DIAGNOSTICS_RAW_RETENTION_DAYS` — raw source payload window, whole days from
  30 to 90 (default 60; anything else uses 60 and is noted in the audit row).
- `DIAGNOSTICS_SWEEP_MAX_JOBS` — jobs advanced one step per sweep (default 3).

## Security hardening notes

- **Team PINs** are 6 characters from a cryptographic random source (`crypto.randomInt`).
  Older 4 and 5 character PINs still work until the team is re-created or its PIN is replaced.
- **Rate limits** (`middleware/rateLimit.ts`) count per server instance, so on Vercel they slow
  abuse but are not an exact global limit. `/api/teams/validate-pin` allows 10 attempts a minute
  per address. For an exact, shared limit add a Vercel Firewall rule: Project, Firewall,
  Rules, rate limit `/api/teams/validate-pin` to 10 requests per minute per IP, action Deny.
- **Security headers** are set in `next.config.js`. The Content-Security-Policy that is
  enforced only covers framing, `<base>`, forms and plugins. The full policy is sent as
  `Content-Security-Policy-Report-Only`. After a deploy, open the live site with the browser
  console open. If no "Content Security Policy" messages appear on the main screens
  (landing, poll, retro board, admin, diagnostics), move the full policy into the enforced header.

## Production-safety guarantees in place

- `.env` and `.env.local` are git-ignored; no DB credentials are committed.
- The Vercel deploy path uses dashboard env vars; the deploy script excludes
  `.env*` from the uploaded bundle.
- `scripts/prisma-dev.js` refuses to run if it resolves to the prod host.
- `vitest.smoke.config.ts` throws if smoke tests would run against the prod host.
