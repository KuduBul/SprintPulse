import { describe, expect, it } from 'vitest';
import { AuditMetadataError, buildAuditMetadata } from '@/lib/diagnostics/auditMetadata';

const UUID = '123e4567-e89b-12d3-a456-426614174000';

describe('buildAuditMetadata: experiment keys', () => {
  it('accepts experimentId, backfillRunId and iterationCount', () => {
    const out = buildAuditMetadata({ experimentId: UUID, backfillRunId: UUID, iterationCount: 4 });
    expect(out).toEqual({ experimentId: UUID, backfillRunId: UUID, iterationCount: 4 });
  });

  it('accepts a zero count', () => {
    expect(buildAuditMetadata({ iterationCount: 0 })).toEqual({ iterationCount: 0 });
  });

  it.each(['not an id', 'Experiment Alpha', '', 'a'.repeat(40)])('rejects id value %j', (bad) => {
    expect(() => buildAuditMetadata({ experimentId: bad })).toThrow(AuditMetadataError);
    expect(() => buildAuditMetadata({ backfillRunId: bad })).toThrow(AuditMetadataError);
  });

  it.each([-1, 1.5, Number.NaN, '3', Number.MAX_SAFE_INTEGER + 2])('rejects count %j', (bad) => {
    expect(() => buildAuditMetadata({ iterationCount: bad as number })).toThrow(AuditMetadataError);
  });

  it('error names the key and not the value', () => {
    try {
      buildAuditMetadata({ experimentId: 'secret free text' });
      expect.unreachable();
    } catch (err) {
      expect((err as AuditMetadataError).key).toBe('experimentId');
      expect((err as Error).message).not.toContain('secret free text');
    }
  });

  it('still rejects unknown keys', () => {
    expect(() => buildAuditMetadata({ experimentName: 'x' } as never)).toThrow(AuditMetadataError);
  });
});
