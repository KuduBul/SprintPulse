import { describe, it, expect } from 'vitest';
import {
  buildPurgeCriteria,
  SOFT_DELETED_POLL_GRACE_DAYS,
} from '@/lib/services/retentionService';

// Local-time constructors: buildPurgeCriteria subtracts calendar days via setDate.
const NOW = new Date(2025, 5, 15, 12, 0, 0); // 15 Jun 2025 12:00 local

describe('buildPurgeCriteria', () => {
  it('computes cutoffs and where filters from a known now (default 30-day grace)', () => {
    const c = buildPurgeCriteria(NOW, { responsesDays: 90, auditDays: 365 });

    expect(SOFT_DELETED_POLL_GRACE_DAYS).toBe(30);
    expect(c.responseCutoff).toEqual(new Date(2025, 2, 17, 12, 0, 0));
    expect(c.auditLogCutoff).toEqual(new Date(2024, 5, 15, 12, 0, 0));
    expect(c.pollHardDeleteCutoff).toEqual(new Date(2025, 4, 16, 12, 0, 0));

    expect(c.responsesWhere).toEqual({ createdAt: { lt: c.responseCutoff } });
    expect(c.auditLogsWhere).toEqual({ createdAt: { lt: c.auditLogCutoff } });
    expect(c.pollsToHardDeleteWhere).toEqual({
      isDeleted: true,
      type: 'pulse',
      updatedAt: { lt: c.pollHardDeleteCutoff },
    });
  });

  it('honours a pollGraceDays override', () => {
    const c = buildPurgeCriteria(NOW, { responsesDays: 90, auditDays: 365, pollGraceDays: 7 });

    expect(c.pollHardDeleteCutoff).toEqual(new Date(2025, 5, 8, 12, 0, 0));
    expect(c.pollsToHardDeleteWhere.updatedAt.lt).toEqual(new Date(2025, 5, 8, 12, 0, 0));
  });

  it('does not mutate the input now', () => {
    const now = new Date(NOW);
    const before = now.getTime();

    const c = buildPurgeCriteria(now, { responsesDays: 1, auditDays: 2, pollGraceDays: 3 });

    expect(now.getTime()).toBe(before);
    expect(c.responseCutoff).not.toBe(now);
    expect(c.auditLogCutoff).not.toBe(now);
    expect(c.pollHardDeleteCutoff).not.toBe(now);
  });
});
