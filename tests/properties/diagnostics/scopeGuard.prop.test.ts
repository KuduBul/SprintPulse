/**
 * Property 2: Read-only scope guard (R2.1, R2.2, R2.14).
 *
 * `isAllowedScope` accepts a scope iff it is one of the seven allow-listed
 * scopes; it rejects write:/delete:/manage: scopes and every admin scope other
 * than exactly `read:board-scope.admin:jira-software`.
 */
import { describe, it, expect } from 'vitest';
import fc from 'fast-check';

import {
  JIRA_OAUTH_SCOPES,
  ScopeGuardError,
  assertReadOnlyScopes,
  buildScopeString,
  isAllowedScope,
} from '@/lib/diagnostics/connectors/jira/scopes';

const ADMIN_OK = 'read:board-scope.admin:jira-software';
const allowList: readonly string[] = JIRA_OAUTH_SCOPES;

const anyString = fc.string({ maxLength: 40 });
const forbiddenFragment = fc.constantFrom('write:', 'delete:', 'manage:');
const forbiddenScope = fc
  .tuple(anyString, forbiddenFragment, anyString)
  .map(([a, f, b]) => `${a}${f}${b}`);
const adminScope = fc
  .tuple(anyString, anyString)
  .map(([a, b]) => `${a}admin${b}`)
  .filter((s) => s !== ADMIN_OK);
const disallowedScope = fc.oneof(
  forbiddenScope,
  adminScope,
  anyString.filter((s) => !allowList.includes(s)),
);

describe('Property 2: Read-only scope guard', () => {
  it('has exactly the seven allow-listed scopes', () => {
    expect([...JIRA_OAUTH_SCOPES].sort()).toEqual(
      [
        'offline_access',
        'read:jira-work',
        'read:jira-user',
        'read:board-scope:jira-software',
        'read:sprint:jira-software',
        ADMIN_OK,
        'read:project:jira',
      ].sort(),
    );
  });

  it('(a) accepts every allow-listed scope', () => {
    fc.assert(
      fc.property(fc.constantFrom(...allowList), (s) => isAllowedScope(s) === true),
    );
  });

  it('(b) rejects any scope containing write:, delete: or manage:', () => {
    fc.assert(fc.property(forbiddenScope, (s) => isAllowedScope(s) === false));
    for (const s of ['write:jira-work', 'delete:issue:jira', 'manage:jira-project']) {
      expect(isAllowedScope(s)).toBe(false);
    }
  });

  it('(c) rejects any admin scope other than the read-only board-scope admin', () => {
    fc.assert(fc.property(adminScope, (s) => isAllowedScope(s) === false));
    expect(isAllowedScope('manage:jira-configuration')).toBe(false);
    expect(isAllowedScope('read:board-scope.admin:jira-software ')).toBe(false);
    expect(isAllowedScope('admin:jira')).toBe(false);
    expect(isAllowedScope(ADMIN_OK)).toBe(true);
  });

  it('(d) assertReadOnlyScopes throws for any list with a disallowed scope', () => {
    fc.assert(
      fc.property(
        fc.array(fc.constantFrom(...allowList), { maxLength: 7 }),
        disallowedScope,
        fc.nat(7),
        (good, bad, at) => {
          const list = [...good];
          list.splice(Math.min(at, list.length), 0, bad);
          try {
            assertReadOnlyScopes(list);
          } catch (err) {
            expect(err).toBeInstanceOf(ScopeGuardError);
            const e = err as ScopeGuardError;
            expect(e.code).toBe('SCOPE_NOT_ALLOWED');
            expect(e.scopes).toContain(bad);
            return;
          }
          throw new Error('expected assertReadOnlyScopes to throw');
        },
      ),
    );
  });

  it('(d) never throws for a subset of the allow-list; builds the scope string', () => {
    fc.assert(
      fc.property(fc.subarray([...allowList]), (subset) => {
        expect(() => assertReadOnlyScopes(subset)).not.toThrow();
        expect(buildScopeString(subset)).toBe(subset.join(' '));
      }),
    );
    expect(buildScopeString()).toBe(allowList.join(' '));
  });

  it('buildScopeString throws before returning a disallowed scope', () => {
    expect(() => buildScopeString(['read:jira-work', 'write:jira-work'])).toThrow(
      ScopeGuardError,
    );
  });

  it('(e) rejects arbitrary strings not in the allow-list', () => {
    fc.assert(
      fc.property(
        fc.oneof(anyString, fc.string({ unit: 'binary', maxLength: 40 })),
        (s) => isAllowedScope(s) === allowList.includes(s),
      ),
    );
  });

  it('rejects empty and non-string input and is case-sensitive / untrimmed', () => {
    expect(isAllowedScope('')).toBe(false);
    for (const v of [undefined, null, 1, {}, []]) {
      expect(isAllowedScope(v as unknown as string)).toBe(false);
    }
    expect(isAllowedScope('READ:JIRA-WORK')).toBe(false);
    expect(isAllowedScope(' read:jira-work')).toBe(false);
  });
});
