import { describe, it, expect } from 'vitest';
import { toSnapshotWorkItemData } from '@/lib/services/snapshotRows';
import type { WorkItem } from '@/lib/diagnostics/core/types';

const item: WorkItem = {
  sourceId: '10001',
  key: 'TST-1',
  type: 'Story',
  title: 'Synthetic',
  currentStatusId: '3',
  currentStage: 'active',
  createdAt: { utcMs: 1_700_000_000_000, sourceOffset: '+00:00' },
  updatedAt: null,
  resolvedAt: null,
  currentIterationIds: ['7'],
  currentBlocked: false,
  projectId: '1',
  sourceLink: null,
  assignee: { ref: 'ref-1', displayName: 'ref-1' },
  isClone: true,
  classificationInputs: { labels: ['secret-label'], components: ['Core'], priority: 'High' },
};

describe('toSnapshotWorkItemData (FX5 privacy)', () => {
  it('omits classificationInputs and assignee but keeps isClone', () => {
    const data = toSnapshotWorkItemData(item, null);
    expect('classificationInputs' in data).toBe(false);
    expect('assignee' in data).toBe(false);
    expect((data as { isClone?: boolean }).isClone).toBe(true);
    const json = JSON.stringify(data);
    expect(json).not.toContain('secret-label');
    expect(json).not.toContain('Core');
    expect(json).not.toContain('High');
  });

  it('persists only a reason for excluded items', () => {
    expect(toSnapshotWorkItemData(item, 'EXCLUDED_PERMISSION')).toEqual({
      sourceId: '10001',
      reasonCode: 'EXCLUDED_PERMISSION',
    });
  });
});
