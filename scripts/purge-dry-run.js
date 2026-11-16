#!/usr/bin/env node
/**
 * Guarded launcher for the retention purge DRY RUN (read-only COUNT/SELECT).
 *
 * Mirrors scripts/prisma-dev.js: by default it loads `.env.local` (the DEV
 * database) and refuses to run if that resolves to the production host.
 * Only an explicit `--prod` flag switches to `.env` (PRODUCTION); it then
 * prints a warning naming the host only. Credentials are never printed.
 *
 * Usage:
 *   npm run purge:dry-run              # dev database (.env.local)
 *   npm run purge:dry-run -- --prod    # production (.env) — owner only
 */

const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

// Host substrings that identify the PRODUCTION database (same as prisma-dev.js).
const PROD_HOST_MARKERS = ['hkndasbxwfreojgigffp'];

/** Parses dotenv-style file contents into a key/value object. */
function parseEnvContent(content) {
  const out = {};
  for (const rawLine of content.split('\n')) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const eq = line.indexOf('=');
    if (eq === -1) continue;
    const key = line.slice(0, eq).trim();
    let value = line.slice(eq + 1).trim();
    if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
      value = value.slice(1, -1);
    }
    out[key] = value;
  }
  return out;
}

/** Returns only the hostname of a connection string (no user, password, port or path). */
function hostOf(url) {
  const afterScheme = url.includes('://') ? url.slice(url.indexOf('://') + 3) : url;
  const afterCreds = afterScheme.slice(afterScheme.lastIndexOf('@') + 1);
  const host = afterCreds.split(/[/?#]/)[0].replace(/:\d+$/, '');
  return host || '(unknown host)';
}

function isProdUrl(url) {
  return PROD_HOST_MARKERS.some((marker) => url.includes(marker));
}

/**
 * Pure: decides which env file and values the dry run uses.
 *
 * @param {string[]} argv  CLI args (without node and script path)
 * @param {{ '.env.local': string | null, '.env': string | null }} files  raw file contents, null if missing
 * @returns {{ ok: true, target: 'dev' | 'production', envFile: string, host: string, env: Record<string, string>, warning: string | null }
 *         | { ok: false, error: string }}
 */
function resolveTarget(argv, files) {
  const unknown = argv.filter((arg) => arg !== '--prod');
  if (unknown.length > 0) {
    return { ok: false, error: `✗ Refusing to run: unknown argument(s): ${unknown.join(' ')}. Only --prod is supported.` };
  }
  const prod = argv.includes('--prod');
  const envFile = prod ? '.env' : '.env.local';
  const content = files[envFile];

  if (content == null) {
    return {
      ok: false,
      error: prod
        ? '✗ Refusing to run: .env (the PRODUCTION config) was not found.'
        : '✗ Refusing to run: .env.local (the DEV database config) was not found. Create .env.local first; use --prod only to target production.',
    };
  }

  const parsed = parseEnvContent(content);
  const databaseUrl = parsed.DATABASE_URL;
  if (!databaseUrl) {
    return { ok: false, error: `✗ Refusing to run: ${envFile} has no DATABASE_URL.` };
  }
  const directUrl = parsed.DIRECT_URL || databaseUrl;
  const host = hostOf(databaseUrl);

  if (!prod && (isProdUrl(databaseUrl) || isProdUrl(directUrl))) {
    return {
      ok: false,
      error: `✗ SAFETY STOP: .env.local resolves to the PRODUCTION database host (${host}). Fix .env.local, or pass --prod to target production explicitly.`,
    };
  }

  const env = { DATABASE_URL: databaseUrl, DIRECT_URL: directUrl };
  for (const [key, value] of Object.entries(parsed)) {
    if (key.startsWith('RETENTION_')) env[key] = value;
  }

  return {
    ok: true,
    target: prod ? 'production' : 'dev',
    envFile,
    host,
    env,
    warning: prod ? `⚠ DRY RUN against PRODUCTION host ${host} — read-only COUNT queries` : null,
  };
}

function readIfExists(filePath) {
  return fs.existsSync(filePath) ? fs.readFileSync(filePath, 'utf8') : null;
}

function main() {
  const root = process.cwd();
  const resolved = resolveTarget(process.argv.slice(2), {
    '.env.local': readIfExists(path.join(root, '.env.local')),
    '.env': readIfExists(path.join(root, '.env')),
  });

  if (!resolved.ok) {
    console.error(resolved.error);
    process.exit(1);
  }

  if (resolved.warning) console.warn(resolved.warning);
  else console.log(`▶ DRY RUN against DEV host ${resolved.host} (${resolved.envFile})`);

  const result = spawnSync('npx', ['tsx', 'scripts/purge-dry-run.ts'], {
    stdio: 'inherit',
    env: {
      ...process.env,
      ...resolved.env,
      PURGE_DRY_RUN_TARGET: resolved.target,
      PURGE_DRY_RUN_HOST: resolved.host,
    },
  });

  process.exit(result.status ?? 1);
}

if (require.main === module) {
  main();
}

module.exports = { resolveTarget, parseEnvContent, hostOf, PROD_HOST_MARKERS };
