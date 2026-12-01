/**
 * Pure row builders for staged Snapshot children. Kept free of Prisma and
 * `server-only` so the privacy rules below are unit-testable.
 */
import type { WorkItem } from '@/lib/diagnostics/core/types';

/**
 * Builds the persisted `data` payload of a SnapshotWorkItem.
 *
 * Privacy (R26.6, FX5): people (`assignee`) and the transient
 * `classificationInputs` (raw labels, components, priority) are NEVER persisted.
 * Excluded items carry only a reason code (R14.5).
 */
export function toSnapshotWorkItemData(
  item: WorkItem,
  reasonCode: string | null,
): Omit<WorkItem, 'assignee' | 'classificationInputs'> | { sourceId: string; reasonCode: string } {
  if (reasonCode !== null) return { sourceId: item.sourceId, reasonCode };
  const {
    assignee: _assignee,
    classificationInputs: _classificationInputs,
    ...persistable
  } = item;
  return persistable;
}
