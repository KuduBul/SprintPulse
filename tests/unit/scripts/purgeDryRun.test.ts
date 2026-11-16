/**
 * Unit tests for the guarded purge dry-run launcher (scripts/purge-dry-run.js).
 * Uses FAKE env-file contents only. Never reads the real .env / .env.local,
 * never spawns processes and never touches a database.
 *
 * **Validates: Requirements 1.4, 2.7, 2.8, 3.6**
 */
import { describe, it, expect } from 'vitest';
import { createRequire } from 'module';

const require = createRequire(import.meta.url);
const { resolveTarget, hostOf, PROD_HOST_MARKERS } = require('../../../scripts/purge-dry-run.js');

const FAKE_USER = 'fakeuser';
const FAKE_PASS = 'fakeP4ssw0rd';
const DEV_HOST = 'dev-fake-host.example.test';
const PROD_HOST = `db.${PROD_HOST_MARKERS[0]}.example.test`;

const url = (host: string) => `postgresql://${FAKE_USER}:${FAKE_PASS}@${host}:5432/postgres?sslmode=require`;

const DEV_ENV = [
  `DATABASE_URL="${url(DEV_HOST)}"`,
  `DIRECT_URL="${url(DEV_HOST)}"`,
  'RETENTION_RESPONSES_DAYS=30',
  'RETENTION_AUDIT_DAYS=180',
  'SUPABASE_SERVICE_ROLE_KEY=fake-secret-key',
  'NEXT_PUBLIC_RETRO_ENABLED=true',
].join('\n');

const PROD_ENV = `DATABASE_URL="${url(PROD_HOST)}"\nRETENTION_RESPONSES_DAYS=90\n`;

describe('resolveTarget', () => {
  it('defaults to dev when .env.local is present', () => {
    const r = resolveTarget([], { '.env.local': DEV_ENV, '.env': PROD_ENV });
    expect(r.ok).toBe(true);
    expect(r.target).toBe('dev');
    expect(r.envFile).toBe('.env.local');
    expect(r.host).toBe(DEV_HOST);
    expect(r.warning).toBeNull();
  });

  it('refuses when .env.local is missing and --prod is not given', () => {
    const r = resolveTarget([], { '.env.local': null, '.env': PROD_ENV });
    expect(r.ok).toBe(false);
    expect(r.error).toMatch(/\.env\.local/);
  });

  it('refuses when .env.local points at a production host marker', () => {
    const r = resolveTarget([], { '.env.local': PROD_ENV, '.env': PROD_ENV });
    expect(r.ok).toBe(false);
    expect(r.error).toMatch(/SAFETY STOP/);
    expect(r.error).not.toContain(FAKE_PASS);
    expect(r.error).not.toContain(FAKE_USER);
  });

  it('--prod uses .env and warns with the host only', () => {
    const r = resolveTarget(['--prod'], { '.env.local': DEV_ENV, '.env': PROD_ENV });
    expect(r.ok).toBe(true);
    expect(r.target).toBe('production');
    expect(r.envFile).toBe('.env');
    expect(r.warning).toContain(PROD_HOST);
    expect(r.warning).not.toContain(FAKE_PASS);
    expect(r.warning).not.toContain(FAKE_USER);
  });

  it('refuses --prod when .env is missing', () => {
    const r = resolveTarget(['--prod'], { '.env.local': DEV_ENV, '.env': null });
    expect(r.ok).toBe(false);
    expect(r.error).toMatch(/\.env/);
  });

  it('refuses a file without DATABASE_URL', () => {
    const r = resolveTarget([], { '.env.local': 'RETENTION_AUDIT_DAYS=10\n', '.env': null });
    expect(r.ok).toBe(false);
    expect(r.error).toMatch(/DATABASE_URL/);
  });

  it('refuses an unknown argument', () => {
    const r = resolveTarget(['--force'], { '.env.local': DEV_ENV, '.env': PROD_ENV });
    expect(r.ok).toBe(false);
    expect(r.error).toContain('--force');
  });

  it('passes only DATABASE_URL, DIRECT_URL and RETENTION_* to the child env', () => {
    const r = resolveTarget([], { '.env.local': DEV_ENV, '.env': null });
    expect(r.ok).toBe(true);
    expect(Object.keys(r.env).sort()).toEqual(
      ['DATABASE_URL', 'DIRECT_URL', 'RETENTION_AUDIT_DAYS', 'RETENTION_RESPONSES_DAYS'].sort(),
    );
    expect(r.env.DATABASE_URL).toBe(url(DEV_HOST));
  });
});

describe('hostOf', () => {
  it('strips user, password, port and path', () => {
    expect(hostOf(url(DEV_HOST))).toBe(DEV_HOST);
    expect(hostOf('postgresql://u:p@w@host.example.test:6543/db')).toBe('host.example.test');
  });
});
