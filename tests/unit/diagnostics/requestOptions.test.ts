import { describe, it, expect } from 'vitest';
import {
  blockerCategoryFieldNameOf,
  deriveRequestOptions,
  requestedFieldNames,
} from '@/lib/diagnostics/connectors/jira/requestOptions';

const rule = { demandClass: 'BAU' as const, match: { labels: ['x'] } };

describe('deriveRequestOptions', () => {
  it('requests only links by default (clone detection is always on)', () => {
    const o = deriveRequestOptions({}, null);
    expect(o).toMatchObject({ labels: false, components: false, priority: false, links: true });
    expect(requestedFieldNames(o)).toEqual(['issuelinks']);
  });

  it('requests classification fields for a non-empty demandClassification', () => {
    const o = deriveRequestOptions({ demandClassification: [rule] }, null);
    expect(requestedFieldNames(o)).toEqual(['components', 'issuelinks', 'labels', 'priority']);
  });

  it('ignores an empty demandClassification', () => {
    const o = deriveRequestOptions({ demandClassification: [] }, null);
    expect(o.labels).toBe(false);
  });

  it('requests classification fields for a label_prefix blocker source', () => {
    const o = deriveRequestOptions(
      { blockerCategory: { source: { kind: 'label_prefix', prefix: 'blk-' }, categories: [] } },
      'customfield_1',
    );
    expect(o.labels && o.components && o.priority).toBe(true);
    // A label_prefix source never uses a category field, even if one was passed.
    expect(o.blockerCategoryFieldId).toBeNull();
    expect(requestedFieldNames(o)).not.toContain('blocker_category');
  });

  it('records the category field only when a field source resolved', () => {
    const cfg = {
      blockerCategory: { source: { kind: 'field' as const, fieldName: 'Cat' }, categories: [] },
    };
    const resolved = deriveRequestOptions(cfg, 'customfield_9');
    expect(resolved.blockerCategoryFieldId).toBe('customfield_9');
    expect(resolved.blockerCategoryFieldConfigured).toBe(true);
    expect(requestedFieldNames(resolved)).toEqual(['blocker_category', 'issuelinks']);

    const unresolved = deriveRequestOptions(cfg, null);
    expect(unresolved.blockerCategoryFieldConfigured).toBe(true);
    expect(requestedFieldNames(unresolved)).toEqual(['issuelinks']);
  });

  it('returns a sorted list', () => {
    const names = requestedFieldNames({
      labels: true,
      components: true,
      priority: true,
      links: true,
      blockerCategoryFieldId: 'customfield_9',
    });
    expect(names).toEqual([...names].sort());
  });
});

describe('blockerCategoryFieldNameOf', () => {
  it('returns the name only for a field source', () => {
    expect(
      blockerCategoryFieldNameOf({
        blockerCategory: { source: { kind: 'field', fieldName: 'Cat' }, categories: [] },
      }),
    ).toBe('Cat');
    expect(
      blockerCategoryFieldNameOf({
        blockerCategory: { source: { kind: 'label_prefix', prefix: 'b-' }, categories: [] },
      }),
    ).toBeUndefined();
    expect(blockerCategoryFieldNameOf({})).toBeUndefined();
  });
});
