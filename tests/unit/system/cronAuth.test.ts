// @vitest-environment node
import { randomBytes } from 'node:crypto';
import { describe, it, expect } from 'vitest';
import { isAuthorizedCronRequest } from '@/lib/system/cronAuth';

/**
 * Unit tests for isAuthorizedCronRequest.
 * Secrets are generated per test run; no real values are used.
 * Validates: Requirements 2.2, 2.3
 */
const secret = randomBytes(24).toString('hex');

describe('isAuthorizedCronRequest', () => {
  it('returns true for an exact "Bearer <secret>" match', () => {
    expect(isAuthorizedCronRequest(`Bearer ${secret}`, secret)).toBe(true);
  });

  it.each<[string, string | null]>([
    ['null header', null],
    ['wrong token', `Bearer ${randomBytes(24).toString('hex')}`],
    ['Basic scheme', `Basic ${secret}`],
    ['lowercase bearer', `bearer ${secret}`],
    ['no space', `Bearer${secret}`],
    ['extra space', `Bearer  ${secret}`],
    ['leading whitespace', ` Bearer ${secret}`],
    ['trailing whitespace', `Bearer ${secret} `],
    ['empty token', 'Bearer '],
    ['prefix of the secret', `Bearer ${secret.slice(0, -1)}`],
    ['extension of the secret', `Bearer ${secret}x`],
  ])('returns false for %s', (_label, header) => {
    expect(isAuthorizedCronRequest(header, secret)).toBe(false);
  });

  it('matches a multibyte secret only exactly', () => {
    const mb = `ключ-${randomBytes(8).toString('hex')}-秘密`;
    expect(isAuthorizedCronRequest(`Bearer ${mb}`, mb)).toBe(true);
    expect(isAuthorizedCronRequest(`Bearer ${mb.slice(0, -1)}`, mb)).toBe(false);
    expect(isAuthorizedCronRequest(`Bearer ${mb.normalize('NFD')}x`, mb)).toBe(false);
  });

  it.each<[string, string | undefined]>([
    ['empty', ''],
    ['undefined', undefined],
  ])('returns false when the secret is %s', (_label, badSecret) => {
    expect(isAuthorizedCronRequest('Bearer ', badSecret)).toBe(false);
    expect(isAuthorizedCronRequest(`Bearer ${secret}`, badSecret)).toBe(false);
    expect(isAuthorizedCronRequest(null, badSecret)).toBe(false);
  });
});
