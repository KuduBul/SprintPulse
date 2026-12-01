import { describe, it, expect } from 'vitest';
import { mapJiraChangelog, mapJiraIssue } from '@/lib/diagnostics/connectors/jira/mapJiraPayload';
import { normalize } from '@/lib/diagnostics/core/normalizer';
import type { TeamConfiguration } from '@/lib/diagnostics/core/types';

const fields = { iterationFieldId: null, flaggedFieldId: null };
type Entries = Parameters<typeof mapJiraChangelog>[1];
const pseudo = (raw: string) => `ref-${raw}`;
const config = {
  statuses: {},
  sets: { not_started: ['1'], active: ['2'], testing: [], blocked: [], terminal: ['3'], cancelled: [] },
} as unknown as Pick<TeamConfiguration, 'sets' | 'statuses'>;

describe('unparseable timestamps fail loudly', () => {
  it('mapper emits null createdAt instead of epoch 0', () => {
    const item = mapJiraIssue(
      { id: '1', key: 'DEMO-1', fields: { status: { id: '1' }, created: 'garbage' } },
      fields,
      pseudo,
    );
    expect(item.createdAt).toBeNull();
  });

  it('normalizer reports such an item as malformed and drops it', () => {
    const item = mapJiraIssue({ id: '1', key: 'DEMO-1', fields: { status: { id: '1' } } }, fields, pseudo);
    const out = normalize({ items: [item], histories: [], config });
    expect(out.workItems).toHaveLength(0);
    expect(out.malformed).toEqual([{ kind: 'item', sourceId: '1', reason: 'UNPARSEABLE_TIMESTAMP' }]);
  });

  it('rejects epoch-0 createdAt even if a connector supplies it', () => {
    const item = mapJiraIssue(
      { id: '1', key: 'DEMO-1', fields: { status: { id: '1' }, created: '2026-01-01T00:00:00.000Z' } },
      fields,
      pseudo,
    );
    const out = normalize({
      items: [{ ...item, createdAt: { utcMs: 0, sourceOffset: '+00:00' } }],
      histories: [],
      config,
    });
    expect(out.workItems).toHaveLength(0);
    expect(out.malformed[0]?.reason).toBe('UNPARSEABLE_TIMESTAMP');
  });

  it('drops a changelog entry with a bad date and records it as malformed', () => {
    const history = mapJiraChangelog(
      '1',
      [
        { id: 'h1', created: 'nope', items: [{ field: 'status', from: '1', to: '2' }] },
        { id: 'h2', created: '2026-01-05T10:00:00.000+0000', items: [{ field: 'status', from: '2', to: '3' }] },
      ] as Entries,
      fields,
      pseudo,
    );
    expect(history.entries.map((e) => e.entryId)).toEqual(['h2']);
    expect(history.droppedEntries).toEqual([{ entryId: 'h1', reason: 'UNPARSEABLE_TIMESTAMP' }]);

    const out = normalize({ items: [], histories: [history], config });
    expect(out.flowEvents.every((e) => e.at.utcMs > 0)).toBe(true);
    expect(out.malformed).toEqual([
      { kind: 'history', sourceId: '1', entryId: 'h1', reason: 'UNPARSEABLE_TIMESTAMP' },
    ]);
  });

  it('does not report irrelevant entries or valid ones', () => {
    const history = mapJiraChangelog(
      '1',
      [{ id: 'h1', created: 'nope', items: [{ field: 'summary', from: 'a', to: 'b' }] }] as Entries,
      fields,
      pseudo,
    );
    expect(history.droppedEntries).toBeUndefined();
  });
});
