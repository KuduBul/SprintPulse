'use client';

/**
 * Status-to-set mapping editor for the Delivery Diagnostics Evidence_View
 * (task 21.1, "set selectors" part: R6.1, R6.2, R6.4, R6.5, R6.11).
 *
 * One row per board status, keyed by source status ID with the name as display
 * context (R6.2). Each row has a labelled `<select>` choosing exactly one set.
 * Rows merge the statuses of the saved configuration and the computed mapping
 * proposal, so every board status appears; a status in no set shows "Unmapped".
 *
 * Two save paths:
 * - No configuration yet: the selects start from the proposal and Save posts
 *   `{ baseVersion: 0, config: { scopeId, sets, stageRanks } }` (version 1;
 *   the server fills every other field via `withDefaults`, R6.3).
 * - A configuration exists: Save posts the FULL loaded config with only `sets`
 *   replaced and `baseVersion` = the loaded version, so every other field
 *   (thresholds, timezone, backlogStatusIds, definitions, ...) is preserved
 *   exactly. A successful save creates a new immutable version (R6.4).
 *
 * Errors: API field-level errors (for example a `backlogStatusIds` entry that
 * is now terminal) are listed as text; a 409 CONFIG_CONFLICT shows the current
 * version and offers a reload (R6.11). If the proposal cannot be fetched but a
 * configuration exists, the saved configuration stays editable (R6.13).
 *
 * The rest of the editor (stage ranks, backward overrides, business calendar,
 * thresholds; R6.6, R6.8, R23.8) lives in `./mapping/`. Those groups are
 * written into the posted config only when edited, so an untouched group is
 * posted exactly as loaded. Client-side range checks block the save; API field
 * errors are shown next to the matching control as well as in the summary.
 *
 * Accessibility: each select has an accessible label naming the status; the
 * current set is also text in the select; the save outcome is announced in a
 * polite live region; every control is a native, keyboard-operable element.
 *
 * API routes called:
 * - GET  /api/diagnostics/connection-scopes/{id}/configuration     (may 404)
 * - GET  /api/diagnostics/connection-scopes/{id}/mapping-proposal
 * - POST /api/diagnostics/connection-scopes/{id}/configuration     ({ baseVersion, config })
 */
import { useCallback, useEffect, useState } from 'react';
import Link from 'next/link';
import { useApi } from '@/lib/hooks/useApi';
import type {
  MappingProposal,
  TeamConfigurationDTO,
} from '@/lib/services';
import {
  applyDraft,
  buildDraft,
  fieldKeyForPath,
  validateDraft,
  type ErrorMap,
  type SettingsDraft,
} from './mapping/mappingModel';
import { StageRanksEditor } from './mapping/StageRanksEditor';
import { BackwardOverridesEditor } from './mapping/BackwardOverridesEditor';
import { CalendarEditor } from './mapping/CalendarEditor';
import { ThresholdsEditor } from './mapping/ThresholdsEditor';
import type { ResolvedThresholdView } from './mapping/mappingModel';
import { errorText } from '@/components/diagnostics/errorText';
import { Breadcrumbs, boardCrumbs, withCurrent } from '@/components/diagnostics/Breadcrumbs';
import { useBoardContext } from '@/components/diagnostics/useBoardContext';

export interface MappingProposalViewProps {
  scopeId: string;
}

const SET_NAMES = [
  'not_started',
  'active',
  'testing',
  'blocked',
  'terminal',
  'cancelled',
] as const;
type SetName = (typeof SET_NAMES)[number];

/** Human-readable set names, in the order the selector lists them. */
const SET_LABEL: Record<SetName, string> = {
  not_started: 'Not started',
  active: 'Active',
  testing: 'Testing',
  blocked: 'Blocked',
  terminal: 'Terminal (done)',
  cancelled: 'Cancelled',
};

/** A row's selection: one set, or '' for "Unmapped". */
type Selection = SetName | '';

interface StatusRow {
  statusId: string;
  name: string;
  selection: Selection;
}

interface ApiFieldError {
  path: (string | number)[];
  message: string;
}

type SetsShape = Record<SetName, string[]>;

function setOf(sets: Partial<Record<SetName, string[]>> | undefined, id: string): Selection {
  for (const name of SET_NAMES) if (sets?.[name]?.includes(id)) return name;
  return '';
}

/**
 * Merge saved-config statuses and proposal statuses into one row per ID.
 * Selections come from the saved config when there is one, else the proposal.
 * Names prefer the fresh proposal name and fall back to the saved name.
 */
function buildRows(
  current: TeamConfigurationDTO | null,
  proposal: MappingProposal | null,
): StatusRow[] {
  const rows = new Map<string, StatusRow>();
  for (const s of proposal?.statuses ?? []) {
    rows.set(s.statusId, {
      statusId: s.statusId,
      name: s.name,
      selection: current ? setOf(current.config.sets, s.statusId) : s.proposedSet,
    });
  }
  if (current) {
    const ids = new Set<string>(Object.keys(current.config.statuses ?? {}));
    for (const name of SET_NAMES) for (const id of current.config.sets?.[name] ?? []) ids.add(id);
    for (const id of ids) {
      if (rows.has(id)) continue;
      rows.set(id, {
        statusId: id,
        name: current.config.statuses?.[id]?.name ?? id,
        selection: setOf(current.config.sets, id),
      });
    }
  }
  return [...rows.values()];
}

function groupSets(rows: readonly StatusRow[]): SetsShape {
  const sets: SetsShape = {
    not_started: [],
    active: [],
    testing: [],
    blocked: [],
    terminal: [],
    cancelled: [],
  };
  for (const row of rows) if (row.selection) sets[row.selection].push(row.statusId);
  return sets;
}

/** The API wraps the body as `config`; drop that prefix so paths read naturally. */
function pathText(path: (string | number)[]): string {
  const trimmed = path[0] === 'config' ? path.slice(1) : path;
  return trimmed.join('.');
}

/** Adds the breadcrumb trail above the mapping editor. */
export function MappingProposalView({ scopeId }: MappingProposalViewProps) {
  const board = useBoardContext(scopeId);
  return (
    <>
      <Breadcrumbs items={withCurrent(boardCrumbs(scopeId, board), 'Mapping')} />
      <MappingEditorBody scopeId={scopeId} />
    </>
  );
}

function MappingEditorBody({ scopeId }: MappingProposalViewProps) {
  const { get, post } = useApi();

  const [proposal, setProposal] = useState<MappingProposal | null>(null);
  const [loading, setLoading] = useState(true);
  /** Set when the proposal could not be loaded (source unreachable, R6.13). */
  const [error, setError] = useState<string | null>(null);

  /** Resolved thresholds of the latest published Snapshot, by rule ID. */
  const [resolved, setResolved] = useState<Partial<Record<string, ResolvedThresholdView>>>({});
  /** The loaded current configuration, if one exists. */
  const [current, setCurrent] = useState<TeamConfigurationDTO | null>(null);
  const [rows, setRows] = useState<StatusRow[]>([]);
  /** Editable non-set settings, and the loaded values they are diffed against. */
  const [draft, setDraft] = useState<SettingsDraft>(() => buildDraft(null, undefined));
  const [baseline, setBaseline] = useState<SettingsDraft>(() => buildDraft(null, undefined));
  /** Errors returned by the API, keyed by control. Cleared on the next save. */
  const [apiErrors, setApiErrors] = useState<ErrorMap>({});

  const [saving, setSaving] = useState(false);
  const [status, setStatus] = useState('');
  const [fieldErrors, setFieldErrors] = useState<ApiFieldError[]>([]);
  /** Set to the current version when a concurrent save wins (R6.11). */
  const [conflictVersion, setConflictVersion] = useState<number | null>(null);
  const [conflictUnknown, setConflictUnknown] = useState(false);

  const resetDraft = useCallback((config: TeamConfigurationDTO | null, p: MappingProposal | null) => {
    const fresh = buildDraft(config?.config, p?.stageRanks);
    setDraft(fresh);
    setBaseline(fresh);
    setApiErrors({});
  }, []);

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    setConflictVersion(null);
    setConflictUnknown(false);
    setFieldErrors([]);
    setStatus('');
    // A 404 on the configuration just means "none yet" (the state before the
    // first save), so only the data is used here, never the error.
    const existing = await get<TeamConfigurationDTO>(
      `/api/diagnostics/connection-scopes/${scopeId}/configuration`,
    );
    const config = existing.data ?? null;

    const res = await get<MappingProposal>(
      `/api/diagnostics/connection-scopes/${scopeId}/mapping-proposal`,
    );
    const loadedProposal = res.data ?? null;
    if (res.error) setError(errorText(res.error, 'Failed to load the mapping proposal'));

    // Best effort: what the latest published Snapshot actually applied. Only
    // asked for when an advanced source is configured; failures are ignored.
    const resolvedByRule: Partial<Record<string, ResolvedThresholdView>> = {};
    const hasAdvancedSource = Object.values(config?.config.thresholds ?? {}).some(
      (t) => t?.source !== undefined && t.source !== 'fixed',
    );
    if (hasAdvancedSource) {
      const resolvedRes = await get<{ thresholds: ResolvedThresholdView[] }>(
        `/api/diagnostics/connection-scopes/${scopeId}/resolved-thresholds`,
      );
      for (const t of resolvedRes.data?.thresholds ?? []) resolvedByRule[t.ruleId] = t;
    }
    setResolved(resolvedByRule);

    setCurrent(config);
    setProposal(loadedProposal);
    setRows(buildRows(config, loadedProposal));
    resetDraft(config, loadedProposal);
    setLoading(false);
  }, [get, scopeId, resetDraft]);

  useEffect(() => {
    load();
  }, [load]);

  const clientErrors = validateDraft(draft);

  function handleSelect(statusId: string, selection: Selection) {
    setRows((prev) => prev.map((r) => (r.statusId === statusId ? { ...r, selection } : r)));
  }

  async function handleSave() {
    setConflictVersion(null);
    setConflictUnknown(false);
    setFieldErrors([]);
    setApiErrors({});

    const problems = Object.keys(clientErrors).length;
    if (problems > 0) {
      setStatus(`Not saved. ${problems} problem${problems === 1 ? '' : 's'} need${problems === 1 ? 's' : ''} attention.`);
      return;
    }
    setSaving(true);

    const sets = groupSets(rows);
    let baseVersion = 0;
    let config: unknown;
    if (current) {
      // Preserve every other field exactly; only `sets` and edited groups change.
      baseVersion = current.version;
      config = applyDraft({ ...current.config, sets }, draft, baseline, false);
      setStatus(`Saving a new version based on version ${current.version}…`);
    } else {
      if (!proposal) {
        setSaving(false);
        return;
      }
      config = applyDraft({ scopeId: proposal.scopeId, sets, stageRanks: proposal.stageRanks }, draft, baseline, true);
      setStatus('Saving the mapping as version 1…');
    }

    const res = await post<TeamConfigurationDTO>(
      `/api/diagnostics/connection-scopes/${scopeId}/configuration`,
      { baseVersion, config },
    );

    if (res.status === 409 && res.error?.code === 'CONFIG_CONFLICT') {
      const details = res.error.details as { currentVersion?: number } | undefined;
      const version = details?.currentVersion ?? null;
      setConflictVersion(version);
      setConflictUnknown(version === null);
      setStatus(
        `Not saved. Another change was saved first. The current version is ${
          version ?? 'unknown'
        }. Reload to see it before saving again.`,
      );
    } else if (res.error) {
      const details = Array.isArray(res.error.details)
        ? (res.error.details as ApiFieldError[])
        : [];
      setFieldErrors(details);
      const mapped: ErrorMap = {};
      for (const d of details) {
        const key = fieldKeyForPath(d.path);
        if (key) mapped[key] = mapped[key] ? `${mapped[key]} ${d.message}` : d.message;
      }
      setApiErrors(mapped);
      setStatus(
        details.length > 0
          ? `Not saved. ${details.length} problem${details.length === 1 ? '' : 's'} need${
              details.length === 1 ? 's' : ''
            } attention.`
          : `Save failed: ${errorText(res.error, 'unknown error')}`,
      );
    } else if (res.data) {
      setCurrent(res.data);
      setRows(buildRows(res.data, proposal));
      resetDraft(res.data, proposal);
      setStatus(`Saved as version ${res.data.version}.`);
    }
    setSaving(false);
  }

  if (loading) {
    return (
      <section className="diag-section" aria-label="Loading mapping">
        <p className="diag-section__body">Loading the mapping…</p>
      </section>
    );
  }

  // No saved configuration and no proposal: nothing to edit, offer a retry (R6.13).
  if (!current && !proposal) {
    return (
      <section className="diag-section" aria-label="Mapping error">
        <p role="alert" className="diag-alert diag-alert--error">
          {error ?? 'Failed to load the mapping proposal'}
        </p>
        <div className="diag-card__actions">
          <button type="button" className="diag-btn" onClick={load}>
            Retry
          </button>
          <Link href={`/admin/diagnostics/scopes/${scopeId}`} className="diag-btn">
            Back to scope
          </Link>
        </div>
      </section>
    );
  }

  const hasConflict = conflictVersion !== null || conflictUnknown;
  const shownErrors: ErrorMap = { ...apiErrors, ...clientErrors };
  const statusOptions = rows.map((r) => ({ statusId: r.statusId, name: r.name }));

  return (
    <section className="diag-section" aria-labelledby="diag-mapping-heading">
      <div className="diag-section__header-row">
        <h2 id="diag-mapping-heading" className="diag-section__heading">
          Mapping
        </h2>
        <Link href={`/admin/diagnostics/scopes/${scopeId}`} className="diag-btn">
          Back to scope
        </Link>
      </div>

      <p className="diag-section__body">
        {current
          ? `Choose one set for each source status. You are editing version ${current.version}. `
          : 'This is the default mapping proposed from the source status categories. Change any status before saving. '}
        Each status is keyed by its ID, with its name shown as context. Saving
        creates a new version{current ? '' : ' (version 1)'}. Existing Snapshots
        keep the definitions they were built with until you rebuild them with
        &ldquo;Rebuild with current definitions&rdquo;.
      </p>

      {error && current && (
        <div role="alert" className="diag-alert diag-alert--warning">
          <p className="diag-section__body">
            The source could not be reached ({error}). The saved version{' '}
            {current.version} is shown and can still be edited, but statuses that
            are not in it may be missing.
          </p>
          <button type="button" className="diag-btn" onClick={load}>
            Retry
          </button>
        </div>
      )}

      {hasConflict && (
        <div role="alert" className="diag-alert diag-alert--error">
          <p className="diag-section__body">
            This mapping was changed by someone else first. The current version
            is {conflictVersion ?? 'unknown'}. Reload to see it before saving
            again.
          </p>
          <button type="button" className="diag-btn" onClick={load}>
            Reload current version
          </button>
        </div>
      )}

      {fieldErrors.length > 0 && (
        <div role="alert" className="diag-alert diag-alert--error">
          <ul className="diag-list diag-list--plain" aria-label="Problems to fix">
            {fieldErrors.map((e, i) => (
              <li key={i}>
                {pathText(e.path) ? <code className="diag-code">{pathText(e.path)}</code> : null}
                {pathText(e.path) ? ': ' : ''}
                {e.message}
              </li>
            ))}
          </ul>
        </div>
      )}

      {/* Polite live region for the save outcome. */}
      <p className="diag-section__body" role="status" aria-live="polite">
        {status}
      </p>

      {rows.length > 0 ? (
        <div className="diag-table-wrap">
          <table className="diag-table" aria-describedby="diag-mapping-caption">
            <caption id="diag-mapping-caption" className="diag-table__caption">
              Status to set mapping
            </caption>
            <thead>
              <tr>
                <th scope="col">Status</th>
                <th scope="col">Status ID</th>
                <th scope="col">Set</th>
              </tr>
            </thead>
            <tbody>
              {rows.map((row) => {
                const selectId = `diag-map-${row.statusId}`;
                return (
                  <tr key={row.statusId}>
                    <td className="diag-table__rowhead">{row.name}</td>
                    <td>
                      <code className="diag-code">{row.statusId}</code>
                    </td>
                    <td>
                      <select
                        id={selectId}
                        className="diag-select"
                        aria-label={`Set for status ${row.name} (ID ${row.statusId})`}
                        value={row.selection}
                        onChange={(e) => handleSelect(row.statusId, e.target.value as Selection)}
                      >
                        <option value="">Unmapped</option>
                        {SET_NAMES.map((name) => (
                          <option key={name} value={name}>
                            {SET_LABEL[name]}
                          </option>
                        ))}
                      </select>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      ) : (
        <p className="diag-section__body">No source statuses to map.</p>
      )}

      <StageRanksEditor
        draft={draft}
        errors={shownErrors}
        onChange={(stage, value) =>
          setDraft((d) => ({ ...d, stageRanks: { ...d.stageRanks, [stage]: value } }))
        }
      />
      <BackwardOverridesEditor
        overrides={draft.backwardOverrides}
        statuses={statusOptions}
        errors={shownErrors}
        onChange={(next) => setDraft((d) => ({ ...d, backwardOverrides: next }))}
      />
      <CalendarEditor
        draft={draft}
        errors={shownErrors}
        onTimezone={(timezone) => setDraft((d) => ({ ...d, timezone }))}
        onHolidays={(holidays) => setDraft((d) => ({ ...d, holidays }))}
        onWeekdays={(workingWeekdays) => setDraft((d) => ({ ...d, workingWeekdays }))}
      />
      <ThresholdsEditor
        draft={draft}
        errors={shownErrors}
        saved={current?.config.thresholds}
        resolved={resolved}
        onChange={(rule, value) =>
          setDraft((d) => ({ ...d, thresholds: { ...d.thresholds, [rule]: value } }))
        }
      />

      <div className="diag-card__actions">
        <button
          type="button"
          className="diag-btn diag-btn--primary"
          onClick={handleSave}
          disabled={saving || rows.length === 0 || (!current && !proposal)}
        >
          {saving ? 'Saving…' : current ? 'Save as new version' : 'Save as version 1'}
        </button>
        <Link href={`/admin/diagnostics/scopes/${scopeId}`} className="diag-btn">
          Go to iterations
        </Link>
      </div>
    </section>
  );
}
