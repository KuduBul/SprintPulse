/**
 * Property 82: Pseudonymous references (R26.1, R26.2).
 *
 * *For any* tenant keys and account IDs, the reference is stable for the same
 * (tenant, account), differs between tenants for the same account (with
 * overwhelming probability), never contains the account ID, and the mapper
 * output for any source payload contains no email address, avatar URL or raw
 * account ID.
 *
 * These tests inject a fixed 32-byte test key (a non-secret fixture) so they do
 * not depend on `DIAGNOSTICS_PSEUDONYM_KEY` being set in the environment.
 */
import { describe, it, expect } from 'vitest';
import fc from 'fast-check';

import { createPseudonymService } from '@/lib/services/pseudonymService';
import {
  mapJiraIssue,
  mapJiraChangelog,
  type Pseudonymize,
} from '@/lib/diagnostics/connectors/jira/mapJiraPayload';

// `JiraChangelogEntry` is not exported; recover the raw entry-array type from
// the mapper's second parameter so inline fixtures type-check without
// redeclaring the Jira-specific shapes.
type RawChangelogEntries = Parameters<typeof mapJiraChangelog>[1];

// A fixed, non-secret 32-byte test key (base64). Fine to inline as a fixture.
const TEST_KEY = Buffer.from(
  'c3ByaW50cHVsc2UtZGlhZy10ZXN0LXBzZXVkb255bS1rMzI=',
  'base64',
);
// Sanity: the service requires a real buffer; length is irrelevant to HMAC but
// we keep a representative 32-byte value.
const service = createPseudonymService(() => TEST_KEY);

/** Non-empty opaque strings for tenant keys and account IDs. */
const tokenArb = fc.string({ minLength: 1, maxLength: 64 });
/** Account IDs resembling Atlassian accountIds but synthetic. */
const accountIdArb = fc.string({ minLength: 1, maxLength: 64 });

describe('Property 82: Pseudonymous references', () => {
  it('is stable for the same (tenant, account)', () => {
    fc.assert(
      fc.property(tokenArb, accountIdArb, (tenant, account) => {
        const a = service.ref(tenant, account);
        const b = service.ref(tenant, account);
        expect(a).toBe(b);
      }),
    );
  });

  it('differs between tenants for the same account (with overwhelming probability)', () => {
    fc.assert(
      fc.property(tokenArb, tokenArb, accountIdArb, (tenantA, tenantB, account) => {
        fc.pre(tenantA !== tenantB);
        const refA = service.ref(tenantA, account);
        const refB = service.ref(tenantB, account);
        expect(refA).not.toBe(refB);
      }),
    );
  });

  it('carries the "p_" prefix and never equals or contains the raw account ID', () => {
    // A distinctive account token: long enough that "ref contains account" can
    // only be true if the raw ID genuinely leaked, not by a 1-char coincidence
    // with the opaque base64url digest body.
    const distinctiveAccountArb = fc
      .hexaString({ minLength: 16, maxLength: 32 })
      .map((s) => `ACC-${s}`);
    fc.assert(
      fc.property(tokenArb, distinctiveAccountArb, (tenant, account) => {
        const ref = service.ref(tenant, account);
        expect(ref.startsWith('p_')).toBe(true);
        expect(ref).not.toBe(account);
        // The opaque digest must not embed the raw account ID.
        expect(ref.includes(account)).toBe(false);
      }),
    );
  });

  it('distinct accounts within one tenant map to distinct refs (with overwhelming probability)', () => {
    fc.assert(
      fc.property(tokenArb, accountIdArb, accountIdArb, (tenant, a, b) => {
        fc.pre(a !== b);
        expect(service.ref(tenant, a)).not.toBe(service.ref(tenant, b));
      }),
    );
  });

  // Distinctive tokens so a substring match genuinely means the raw value
  // leaked. A pathological value like " " or "0" is trivially a substring of
  // unrelated serialized text and would make a naive substring check report a
  // false positive — the property is about the *raw identifier* surviving, not
  // about an incidental one-character coincidence. Atlassian account IDs are
  // long opaque tokens, so modelling them as unique prefixed alphanumerics is
  // faithful and keeps the test honest: it still fails if the mapper emits the
  // accountId, email or avatar URL.
  const distinctiveTokenArb = fc
    .hexaString({ minLength: 16, maxLength: 32 })
    .map((s) => `ACC-${s}`);

  it('mapper output for any issue payload contains no email, avatar URL or raw account ID', () => {
    const pseudonymize: Pseudonymize = (raw) => service.ref('tenant-synthetic', raw);

    const emailArb = distinctiveTokenArb.map((s) => `${s}@example.com`);
    const avatarArb = distinctiveTokenArb.map((s) => `https://avatar.example.net/${s}.png`);
    const accountArb = distinctiveTokenArb;

    fc.assert(
      fc.property(accountArb, emailArb, avatarArb, (accountId, email, avatar) => {
        const rawIssue = {
          id: '10001',
          key: 'TST-1',
          fields: {
            issuetype: { name: 'Task' },
            summary: 'Synthetic item',
            status: { id: '3' },
            created: '2024-01-01T00:00:00.000+02:00',
            updated: '2024-01-02T00:00:00.000+02:00',
            resolutiondate: null,
            project: { id: 'P1' },
            assignee: {
              accountId,
              emailAddress: email,
              displayName: 'Person A',
              avatarUrls: { '48x48': avatar },
            },
            customfield_10020: [{ id: 42 }],
            customfield_10021: [{ value: 'Impediment' }],
          },
        };

        const item = mapJiraIssue(
          rawIssue,
          { iterationFieldId: 'customfield_10020', flaggedFieldId: 'customfield_10021' },
          pseudonymize,
        );

        // The only person data retained is the opaque ref. rawPayload is excluded
        // from the structural check because the mapper deliberately keeps the
        // verbatim payload for the Page_Ledger; PII leakage is about the neutral
        // fields the core consumes.
        const { rawPayload, ...neutral } = item;
        void rawPayload;
        const serialized = JSON.stringify(neutral);

        expect(serialized.includes(accountId)).toBe(false);
        expect(serialized.includes(email)).toBe(false);
        expect(serialized.includes(avatar)).toBe(false);
        expect(serialized.includes('avatarUrls')).toBe(false);
        expect(serialized.includes('emailAddress')).toBe(false);
        // The assignee ref is present and pseudonymous.
        expect(item.assignee?.ref.startsWith('p_')).toBe(true);
      }),
    );
  });

  it('mapper output for any changelog payload contains no raw account ID', () => {
    const pseudonymize: Pseudonymize = (raw) => service.ref('tenant-synthetic', raw);
    const accountArb = fc.hexaString({ minLength: 16, maxLength: 32 }).map((s) => `ACC-${s}`);

    fc.assert(
      fc.property(accountArb, accountArb, (authorId, assigneeFrom) => {
        const history = mapJiraChangelog(
          '10001',
          [
            {
              id: '900',
              created: '2024-01-03T12:00:00.000+02:00',
              author: { accountId: authorId },
              items: [
                { fieldId: 'assignee', field: 'assignee', from: assigneeFrom, to: null },
                { fieldId: 'status', field: 'status', from: '1', to: '3' },
              ],
            },
          ] as RawChangelogEntries,
          { iterationFieldId: 'customfield_10020', flaggedFieldId: 'customfield_10021' },
          pseudonymize,
        );

        const { rawPayload, ...neutral } = history;
        void rawPayload;
        const serialized = JSON.stringify(neutral);

        expect(serialized.includes(authorId)).toBe(false);
        expect(serialized.includes(assigneeFrom)).toBe(false);
        // Author ref, when present, is pseudonymous.
        const authorRef = history.entries[0]?.author?.ref;
        expect(authorRef?.startsWith('p_')).toBe(true);
      }),
    );
  });
});
