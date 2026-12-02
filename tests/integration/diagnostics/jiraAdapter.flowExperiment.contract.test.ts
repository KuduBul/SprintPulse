// @vitest-environment node
/**
 * Contract tests for the Flow Experiment Support adapter changes (tasks 3.1-3.3).
 * A fake fetch serves synthetic payloads only (example.atlassian.net, TST-n keys).
 */
import { describe, it, expect } from 'vitest';
import { createJiraAdapter } from '@/lib/diagnostics/connectors/jira/jiraAdapter';
import { mapJiraIssue } from '@/lib/diagnostics/connectors/jira/mapJiraPayload';
import { normalize } from '@/lib/diagnostics/core/normalizer';
import { capabilityLevel } from '@/lib/diagnostics/connectors/capabilities';
import type { ConnectorContext, RequestOptions } from '@/lib/diagnostics/connectors/port';

interface Captured {
  method: string;
  path: string;
  body: Record<string, unknown> | null;
}

const SITE = 'https://example.atlassian.net';
const CATEGORY_ID = 'customfield_20001';

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

/** Fake fetch routing by path; records every request. */
function makeFetch(routes: Record<string, unknown>) {
  const calls: Captured[] = [];
  const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input));
    calls.push({
      method: init?.method ?? 'GET',
      path: url.pathname,
      body: typeof init?.body === 'string' ? (JSON.parse(init.body) as Record<string, unknown>) : null,
    });
    const hit = routes[url.pathname];
    return jsonResponse(hit ?? {}, hit === undefined ? 404 : 200);
  }) as typeof fetch;
  return { fetchImpl, calls };
}

function makeCtx(requestOptions?: RequestOptions): ConnectorContext {
  return {
    connectionId: 'conn-1',
    tenantKey: 'tenant-1',
    credentials: {
      mode: 'api_token',
      siteUrl: SITE,
      email: 'person-a@example.invalid',
      apiToken: 'synthetic-token',
    },
    fields: {
      iterationFieldId: 'customfield_10020',
      blockingFieldId: 'customfield_10021',
    },
    ...(requestOptions ? { requestOptions } : {}),
  };
}

// Opaque on purpose: the ref must not contain the raw account ID.
const pseudonymize = (raw: string): string => `ref-${raw.length}`;

async function searchFields(requestOptions?: RequestOptions): Promise<string[]> {
  const { fetchImpl, calls } = makeFetch({ '/rest/api/3/search/jql': { issues: [] } });
  const adapter = createJiraAdapter({ fetchImpl, pseudonymize });
  await adapter.fetch_work_items(
    makeCtx(requestOptions),
    '1',
    { kind: 'iteration_members', iterationId: '7' },
    { sequenceKey: 'search', cursor: null },
  );
  const body = calls[0]?.body;
  return (body?.fields as string[]) ?? [];
}

const BASE = [
  'summary',
  'issuetype',
  'status',
  'created',
  'updated',
  'resolutiondate',
  'assignee',
  'project',
  'customfield_10020',
  'customfield_10021',
];

describe('iteration member JQL', () => {
  async function memberJql(iterationId: string): Promise<string> {
    const { fetchImpl, calls } = makeFetch({ '/rest/api/3/search/jql': { issues: [] } });
    const adapter = createJiraAdapter({ fetchImpl, pseudonymize });
    await adapter.fetch_work_items(
      makeCtx(),
      '1',
      { kind: 'iteration_members', iterationId },
      { sequenceKey: 'search', cursor: null },
    );
    return String(calls[0]?.body?.jql ?? '');
  }

  it('uses an unquoted numeric Sprint ID (a quoted value is read as a Sprint name)', async () => {
    expect(await memberJql('8045')).toBe('cf[10020] = 8045');
  });

  it('still quotes a non-numeric value', async () => {
    expect(await memberJql('abc')).toBe('cf[10020] = "abc"');
  });
});

describe('item field list by configuration', () => {
  it('is unchanged from today when no request options are supplied', async () => {
    expect(await searchFields()).toEqual(BASE);
  });

  it('adds labels, components and priority for classification', async () => {
    const fields = await searchFields({ labels: true, components: true, priority: true });
    expect(fields).toEqual([...BASE, 'labels', 'components', 'priority']);
  });

  it('adds only issuelinks when only clone detection applies', async () => {
    const fields = await searchFields({ links: true });
    expect(fields).toEqual([...BASE, 'issuelinks']);
  });

  it('does not add optional fields for all-false options', async () => {
    expect(await searchFields({ labels: false, components: false, priority: false, links: false })).toEqual(BASE);
  });

  it('uses the same list for the by-ids search path', async () => {
    const { fetchImpl, calls } = makeFetch({ '/rest/api/3/search/jql': { issues: [] } });
    const adapter = createJiraAdapter({ fetchImpl, pseudonymize });
    // The by-ids empty-result probe issues a single-issue GET per id (404 here).
    await adapter.fetch_work_items(
      makeCtx({ links: true, labels: true }),
      '1',
      { kind: 'by_ids', ids: ['10001'] },
      { sequenceKey: 'recheck:10001', cursor: null },
    );
    expect(calls[0]?.body?.fields).toEqual([...BASE, 'labels', 'issuelinks']);
  });
});

describe('changelog field ids', () => {
  const bulk = { '/rest/api/3/changelog/bulkfetch': { issueChangeLogs: [] } };

  async function bulkFieldIds(requestOptions?: RequestOptions): Promise<string[]> {
    const { fetchImpl, calls } = makeFetch(bulk);
    const adapter = createJiraAdapter({ fetchImpl, pseudonymize });
    await adapter.fetch_flow_events(
      makeCtx(requestOptions),
      { itemIds: ['10001'], fieldIds: [], mode: 'bulk' },
      { sequenceKey: 'hist:bulk:0', cursor: null },
    );
    return (calls[0]?.body?.fieldIds as string[]) ?? [];
  }

  it('is unchanged without a category field', async () => {
    expect(await bulkFieldIds()).toEqual(['status', 'assignee', 'customfield_10020', 'customfield_10021']);
  });

  it('includes the resolved category field id', async () => {
    expect(await bulkFieldIds({ blockerCategoryFieldId: CATEGORY_ID })).toEqual([
      'status',
      'assignee',
      'customfield_10020',
      'customfield_10021',
      CATEGORY_ID,
    ]);
  });
});

describe('resolve_fields by exact name and BLOCKER_CATEGORY capability', () => {
  const fieldList = (names: string[]) =>
    names.map((name, i) => ({
      id: `customfield_${30000 + i}`,
      name,
      schema: { custom: 'com.example:select' },
    }));

  async function resolve(names: string[], wanted?: string) {
    const { fetchImpl } = makeFetch({ '/rest/api/3/field': fieldList(names) });
    const adapter = createJiraAdapter({ fetchImpl, pseudonymize });
    return adapter.resolve_fields(
      makeCtx(),
      wanted === undefined ? undefined : { blockerCategoryFieldName: wanted },
    );
  }

  it('resolves exactly one exact-name match', async () => {
    const r = await resolve(['Other', 'Blocker Category'], 'Blocker Category');
    expect(r.blockerCategoryFieldId).toBe('customfield_30001');
  });

  it('resolves to null for zero matches and for case differences', async () => {
    expect((await resolve(['Other'], 'Blocker Category')).blockerCategoryFieldId).toBeNull();
    expect((await resolve(['blocker category'], 'Blocker Category')).blockerCategoryFieldId).toBeNull();
  });

  it('resolves to null when the name is ambiguous', async () => {
    const r = await resolve(['Blocker Category', 'Blocker Category'], 'Blocker Category');
    expect(r.blockerCategoryFieldId).toBeNull();
  });

  it('leaves the key absent when no name is requested', async () => {
    const r = await resolve(['Blocker Category']);
    expect('blockerCategoryFieldId' in r).toBe(false);
  });

  it('reports BLOCKER_CATEGORY unsupported / partial / supported', async () => {
    const adapter = createJiraAdapter({ fetchImpl: makeFetch({}).fetchImpl, pseudonymize });
    const none = await adapter.describe_capabilities(makeCtx());
    expect(capabilityLevel(none, 'BLOCKER_CATEGORY')).toBe('unsupported');
    expect(none.entries.find((e) => e.capability === 'BLOCKER_CATEGORY')?.reason).toBe(
      'No blocker category field configured',
    );

    const unresolved = await adapter.describe_capabilities(
      makeCtx({ blockerCategoryFieldConfigured: true, blockerCategoryFieldId: null }),
    );
    expect(capabilityLevel(unresolved, 'BLOCKER_CATEGORY')).toBe('partial');
    expect(unresolved.entries.find((e) => e.capability === 'BLOCKER_CATEGORY')?.reason).toBe(
      'No unique field matched the configured name',
    );

    const resolved = await adapter.describe_capabilities(
      makeCtx({ blockerCategoryFieldConfigured: true, blockerCategoryFieldId: CATEGORY_ID }),
    );
    expect(capabilityLevel(resolved, 'BLOCKER_CATEGORY')).toBe('supported');
    expect(capabilityLevel(resolved, 'ITEM_CLASSIFICATION')).toBe('supported');
    expect(capabilityLevel(resolved, 'ITEM_LINKS')).toBe('supported');
  });
});

describe('payload mapping', () => {
  const fieldIds = {
    iterationFieldId: 'customfield_10020',
    flaggedFieldId: 'customfield_10021',
    blockerCategoryFieldId: CATEGORY_ID,
  };

  const issue = (extra: Record<string, unknown>) => ({
    id: '10001',
    key: 'TST-1',
    fields: {
      summary: 'Synthetic item',
      issuetype: { name: 'Story' },
      status: { id: '3' },
      created: '2025-01-06T09:00:00.000+0000',
      project: { id: '1' },
      ...extra,
    },
  });

  it('maps labels, component names and priority name', () => {
    const item = mapJiraIssue(
      issue({
        labels: ['alpha', 'beta'],
        components: [{ id: '1', name: 'Core' }, { id: '2', name: 'UI' }],
        priority: { id: '2', name: 'High', iconUrl: 'https://example.atlassian.net/i.png' },
      }),
      fieldIds,
      pseudonymize,
    );
    expect(item.classificationInputs).toEqual({
      labels: ['alpha', 'beta'],
      components: ['Core', 'UI'],
      priority: 'High',
    });
  });

  it('omits classificationInputs and links when the fields were not returned', () => {
    const item = mapJiraIssue(issue({}), fieldIds, pseudonymize);
    expect('classificationInputs' in item).toBe(false);
    expect('links' in item).toBe(false);
  });

  it('maps an outward Cloners link to cloned_from and drops linked keys', () => {
    const item = mapJiraIssue(
      issue({
        issuelinks: [
          {
            id: '1',
            type: { name: 'Cloners', inward: 'is cloned by', outward: 'clones' },
            outwardIssue: { id: '99', key: 'TST-99' },
          },
        ],
      }),
      fieldIds,
      pseudonymize,
    );
    expect(item.links).toEqual([{ kind: 'cloned_from' }]);
    const serialised = JSON.stringify({ links: item.links, ci: item.classificationInputs });
    expect(serialised).not.toContain('TST-99');
    expect(serialised).not.toContain('99');
  });

  it('does not treat an inward Cloners link or other link types as clones', () => {
    const item = mapJiraIssue(
      issue({
        issuelinks: [
          { type: { name: 'Cloners' }, inwardIssue: { id: '5', key: 'TST-5' } },
          { type: { name: 'Blocks' }, outwardIssue: { id: '6', key: 'TST-6' } },
        ],
      }),
      fieldIds,
      pseudonymize,
    );
    expect(item.links).toEqual([]);
  });

  it('never carries account details', () => {
    const item = mapJiraIssue(
      issue({
        assignee: { accountId: 'synthetic-account-1', emailAddress: 'a@example.invalid', avatarUrls: {} },
        labels: [],
      }),
      fieldIds,
      pseudonymize,
    );
    const { rawPayload: _raw, ...neutral } = item;
    expect(JSON.stringify(neutral)).not.toContain('synthetic-account-1');
    expect(JSON.stringify(neutral)).not.toContain('example.invalid');
  });
});

describe('normalizer carry-through', () => {
  const config = {
    sets: {
      not_started: ['1'],
      active: ['3'],
      testing: [],
      blocked: [],
      terminal: ['5'],
      cancelled: [],
    },
    statuses: {},
  };
  const fieldIds = {
    iterationFieldId: null,
    flaggedFieldId: null,
    blockerCategoryFieldId: CATEGORY_ID,
  };
  const raw = (extra: Record<string, unknown>) => ({
    id: '10001',
    key: 'TST-1',
    fields: {
      summary: 'Synthetic',
      issuetype: { name: 'Story' },
      status: { id: '3' },
      created: '2025-01-06T09:00:00.000+0000',
      project: { id: '1' },
      ...extra,
    },
  });

  it('sets isClone true for an outward Cloners link and false otherwise', () => {
    const clone = mapJiraIssue(
      raw({ issuelinks: [{ type: { name: 'Cloners' }, outwardIssue: { id: '9', key: 'TST-9' } }] }),
      fieldIds,
      pseudonymize,
    );
    const plain = { ...mapJiraIssue(raw({ issuelinks: [] }), fieldIds, pseudonymize), sourceId: '10002' };
    const notRequested = { ...mapJiraIssue(raw({}), fieldIds, pseudonymize), sourceId: '10003' };
    const out = normalize({ items: [clone, plain, notRequested], histories: [], config });
    expect(out.workItems.map((w) => w.isClone)).toEqual([true, false, undefined]);
  });

  it('carries classificationInputs onto the WorkItem', () => {
    const item = mapJiraIssue(
      raw({ labels: ['x'], components: [{ name: 'Core' }], priority: { name: 'Low' } }),
      fieldIds,
      pseudonymize,
    );
    const out = normalize({ items: [item], histories: [], config });
    expect(out.workItems[0]?.classificationInputs).toEqual({
      labels: ['x'],
      components: ['Core'],
      priority: 'Low',
    });
  });

  it('turns a category changelog change into a field_update event and drops irrelevant items', async () => {
    const { fetchImpl } = makeFetch({
      '/rest/api/3/changelog/bulkfetch': {
        issueChangeLogs: [
          {
            issueId: '10001',
            changeHistories: [
              {
                id: '500',
                created: '2025-01-07T10:00:00.000+0000',
                items: [
                  {
                    fieldId: CATEGORY_ID,
                    from: '1',
                    fromString: 'Dependency',
                    to: '2',
                    toString: 'Environment',
                  },
                  { fieldId: 'summary', fromString: 'a', toString: 'b' },
                ],
              },
            ],
          },
        ],
      },
    });
    const adapter = createJiraAdapter({ fetchImpl, pseudonymize });
    const page = await adapter.fetch_flow_events(
      makeCtx({ blockerCategoryFieldId: CATEGORY_ID }),
      { itemIds: ['10001'], fieldIds: [], mode: 'bulk' },
      { sequenceKey: 'hist:bulk:0', cursor: null },
    );
    expect(page.items[0]?.entries[0]?.items).toEqual([
      { field: 'blocker_category', from: 'Dependency', to: 'Environment' },
    ]);

    const out = normalize({
      items: [mapJiraIssue(raw({}), fieldIds, pseudonymize)],
      histories: page.items,
      config,
    });
    expect(out.flowEvents).toHaveLength(1);
    expect(out.flowEvents[0]).toMatchObject({
      type: 'field_update',
      fieldKey: 'blocker_category',
      from: 'Dependency',
      to: 'Environment',
    });
  });
});
