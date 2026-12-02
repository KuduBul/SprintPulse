import { describe, it, expect, vi } from 'vitest';
import { fillMissingScopeNames } from '@/lib/services/scopeNames';

function fakeDb(rows: { id: string; scopeId: string; scopeName: string }[]) {
  const update = vi.fn().mockResolvedValue({});
  const findMany = vi.fn().mockResolvedValue(rows);
  return { db: { connectionScope: { findMany, update } } as never, update, findMany };
}

describe('fillMissingScopeNames', () => {
  it('replaces an ID-as-name with the source board name', async () => {
    const { db, update, findMany } = fakeDb([{ id: 'r1', scopeId: '101', scopeName: '101' }]);
    const n = await fillMissingScopeNames('t1', 'c1', [{ id: '101', name: 'Team Alpha board' }], db);
    expect(n).toBe(1);
    expect(findMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: { tenantKey: 't1', connectionId: 'c1', isDeleted: false } }),
    );
    expect(update).toHaveBeenCalledWith({ where: { id: 'r1' }, data: { scopeName: 'Team Alpha board' } });
  });

  it('never overwrites a name that is already set, and skips unknown boards', async () => {
    const { db, update } = fakeDb([
      { id: 'r1', scopeId: '101', scopeName: 'Existing name' },
      { id: 'r2', scopeId: '202', scopeName: '202' },
    ]);
    const n = await fillMissingScopeNames('t1', 'c1', [{ id: '101', name: 'New name' }], db);
    expect(n).toBe(0);
    expect(update).not.toHaveBeenCalled();
  });

  it('swallows database errors', async () => {
    const db = { connectionScope: { findMany: vi.fn().mockRejectedValue(new Error('down')), update: vi.fn() } } as never;
    await expect(fillMissingScopeNames('t1', 'c1', [], db)).resolves.toBe(0);
  });
});
