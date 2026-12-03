'use client';
/**
 * Resolves the human board name and owning connection id for a board
 * (Connection_Scope) from the existing list endpoint, so breadcrumbs can show
 * "Connection > Board name". It is best effort: while loading, or on any error,
 * both values stay null and the breadcrumbs fall back to generic labels. The
 * list is tenant-scoped and tiny (one row per linked board), so this is cheap.
 */
import { useEffect, useState } from 'react';
import { useApi } from '@/lib/hooks/useApi';

export interface BoardContext {
  boardName: string | null;
  connectionId: string | null;
}

const EMPTY: BoardContext = { boardName: null, connectionId: null };

export function useBoardContext(scopeId: string | null | undefined): BoardContext {
  const { get } = useApi();
  const [ctx, setCtx] = useState<BoardContext>(EMPTY);

  useEffect(() => {
    if (!scopeId) return;
    let cancelled = false;
    (async () => {
      const res = await get<unknown>('/api/diagnostics/connection-scopes');
      if (cancelled || res.error || !Array.isArray(res.data)) return;
      const row = (res.data as Array<Record<string, unknown>>).find(
        (r) => r && r.id === scopeId,
      );
      if (!row) return;
      setCtx({
        boardName: typeof row.scopeName === 'string' ? row.scopeName : null,
        connectionId: typeof row.connectionId === 'string' ? row.connectionId : null,
      });
    })();
    return () => {
      cancelled = true;
    };
  }, [get, scopeId]);

  return ctx;
}
