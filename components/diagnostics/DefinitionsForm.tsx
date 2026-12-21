'use client';
/**
 * Definitions screen (flow-experiment-support task 11.1; R2, R8–R11, R14.4).
 *
 * Edits the fields Flow Experiment Support added to the Team_Configuration:
 * delivery item types, clone handling, the Backlog_Status_Set, the blocking
 * recorded-since date, blocker categories, demand classification, readiness and
 * testing runway. Saving writes a NEW configuration version through the
 * versioned save with `baseVersion`; the status mapping is never touched.
 *
 * Accessibility: every control has a visible label and plain-language help;
 * status lists are native checkbox groups in a `<fieldset>`; errors name their
 * field and are linked with `aria-describedby`; a polite live region announces
 * the save outcome and a version conflict as text.
 *
 * API routes called:
 * - GET /api/diagnostics/connection-scopes/{id}/definitions
 * - PUT /api/diagnostics/connection-scopes/{id}/definitions  ({ baseVersion, definitions })
 */
import { useCallback, useEffect, useMemo, useState } from 'react';
import Link from 'next/link';
import { PHRASES } from '@/components/diagnostics/experiments/phrases';
import { useApi } from '@/lib/hooks/useApi';
import { DEFINITION_KEYS, type DefinitionStatus, type Definitions } from '@/lib/diagnostics/definitions';
import { computeRetroPoint, RETRO_POINT_FAILURE_TEXT } from '@/lib/diagnostics/core/retroPoint';
import { formatInstantInZone } from '@/lib/diagnostics/retroPointFormat';
import type { IsoWeekday, RetroAnchor } from '@/lib/diagnostics/core/types';
import type { SnapshotListDTO } from '@/lib/services';
import { errorText } from '@/components/diagnostics/errorText';
import { Breadcrumbs, boardCrumbs, withCurrent } from '@/components/diagnostics/Breadcrumbs';
import { useBoardContext } from '@/components/diagnostics/useBoardContext';

export interface DefinitionsFormProps {
  scopeId: string;
}

interface DefinitionsResponse {
  connectionScopeId: string;
  version: number;
  definitions: Definitions;
  statuses: DefinitionStatus[];
  timezone?: string;
  workingWeekdays?: IsoWeekday[];
  holidays?: string[];
}

interface ApiFieldError {
  path: (string | number)[];
  message: string;
}

const DEMAND_CLASSES = ['PLANNED', 'BAU', 'INCIDENT', 'EXPEDITE'] as const;
type DemandClassCode = (typeof DEMAND_CLASSES)[number];

interface CategoryDraft {
  code: string;
  label: string;
  match: string;
}
interface RuleDraft {
  demandClass: DemandClassCode;
  types: string;
  labels: string;
  components: string;
  priorities: string;
}
interface Draft {
  deliveryItemTypes: string;
  excludedItemTypes: string;
  excludeClonedItems: boolean;
  cloneMinItems: string;
  cloneMinShare: string;
  backlogStatusIds: string[];
  blockingRecordedSince: string;
  categoriesOn: boolean;
  categorySourceKind: 'field' | 'label_prefix';
  categorySource: string;
  categories: CategoryDraft[];
  rules: RuleDraft[];
  readyStatusIds: string[];
  notReadyStatusIds: string[];
  lateWindowHours: string;
  targetBlocker: string;
  targetClassification: string;
  /** '' means "Not set". */
  retroAnchor: RetroAnchor | '';
  retroDay: string;
  retroTime: string;
}

const MAX_CATEGORIES = 12;
const MAX_RULES = 30;

const toLines = (list: readonly string[] | undefined): string => (list ?? []).join('\n');
const fromLines = (text: string): string[] =>
  text
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => l.length > 0);

function toDraft(defs: Definitions): Draft {
  const bc = defs.blockerCategory;
  return {
    deliveryItemTypes: toLines(defs.deliveryItemTypes),
    excludedItemTypes: toLines(defs.excludedItemTypes),
    excludeClonedItems: defs.excludeClonedItems === true,
    cloneMinItems: defs.cloneWarning?.minItems?.toString() ?? '',
    cloneMinShare: defs.cloneWarning?.minShare?.toString() ?? '',
    backlogStatusIds: [...(defs.backlogStatusIds ?? [])],
    blockingRecordedSince: defs.blockingRecordedSince ?? '',
    categoriesOn: bc !== undefined,
    categorySourceKind: bc?.source.kind ?? 'field',
    categorySource: bc ? (bc.source.kind === 'field' ? bc.source.fieldName : bc.source.prefix) : '',
    categories: (bc?.categories ?? []).map((c) => ({ code: c.code, label: c.label, match: toLines(c.match) })),
    rules: (defs.demandClassification ?? []).map((r) => ({
      demandClass: r.demandClass,
      types: toLines(r.match.types),
      labels: toLines(r.match.labels),
      components: toLines(r.match.components),
      priorities: toLines(r.match.priorities),
    })),
    readyStatusIds: [...(defs.readiness?.readyStatusIds ?? [])],
    notReadyStatusIds: [...(defs.readiness?.notReadyStatusIds ?? [])],
    lateWindowHours: defs.qaRunway?.lateWindowHours?.toString() ?? '',
    targetBlocker: defs.coverageTargets?.blockerCategory?.toString() ?? '',
    targetClassification: defs.coverageTargets?.classification?.toString() ?? '',
    retroAnchor: defs.retroPoint?.anchor ?? '',
    retroDay: defs.retroPoint?.workingDay?.toString() ?? '',
    retroTime: defs.retroPoint?.time ?? '',
  };
}

/** Builds the submitted group; empty fields are left out so they clear the definition. */
function toDefinitions(d: Draft): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  const delivery = fromLines(d.deliveryItemTypes);
  const excluded = fromLines(d.excludedItemTypes);
  if (delivery.length > 0) out.deliveryItemTypes = delivery;
  if (excluded.length > 0) out.excludedItemTypes = excluded;
  if (d.excludeClonedItems) out.excludeClonedItems = true;
  const clone: Record<string, number> = {};
  if (d.cloneMinItems.trim() !== '') clone.minItems = Number(d.cloneMinItems);
  if (d.cloneMinShare.trim() !== '') clone.minShare = Number(d.cloneMinShare);
  if (Object.keys(clone).length > 0) out.cloneWarning = clone;
  if (d.backlogStatusIds.length > 0) out.backlogStatusIds = d.backlogStatusIds;
  if (d.blockingRecordedSince.trim() !== '') out.blockingRecordedSince = d.blockingRecordedSince.trim();
  if (d.categoriesOn) {
    out.blockerCategory = {
      source:
        d.categorySourceKind === 'field'
          ? { kind: 'field', fieldName: d.categorySource.trim() }
          : { kind: 'label_prefix', prefix: d.categorySource.trim() },
      categories: d.categories.map((c) => ({ code: c.code.trim(), label: c.label.trim(), match: fromLines(c.match) })),
    };
  }
  if (d.rules.length > 0) {
    out.demandClassification = d.rules.map((r) => {
      const match: Record<string, string[]> = {};
      for (const [key, text] of [
        ['types', r.types],
        ['labels', r.labels],
        ['components', r.components],
        ['priorities', r.priorities],
      ] as const) {
        const list = fromLines(text);
        if (list.length > 0) match[key] = list;
      }
      return { demandClass: r.demandClass, match };
    });
  }
  if (d.readyStatusIds.length > 0 || d.notReadyStatusIds.length > 0) {
    out.readiness = { readyStatusIds: d.readyStatusIds, notReadyStatusIds: d.notReadyStatusIds };
  }
  if (d.lateWindowHours.trim() !== '') out.qaRunway = { lateWindowHours: Number(d.lateWindowHours) };
  const targets: Record<string, number> = {};
  if (d.targetBlocker.trim() !== '') targets.blockerCategory = Number(d.targetBlocker);
  if (d.targetClassification.trim() !== '') targets.classification = Number(d.targetClassification);
  if (Object.keys(targets).length > 0) out.coverageTargets = targets;
  if (d.retroAnchor !== '') {
    // A blank day or time is left out so the server names the missing field.
    out.retroPoint = {
      anchor: d.retroAnchor,
      ...(d.retroDay.trim() !== '' ? { workingDay: Number(d.retroDay) } : {}),
      ...(d.retroTime.trim() !== '' ? { time: d.retroTime.trim() } : {}),
    };
  }
  return out;
}

const pathKey = (path: readonly (string | number)[]): string => path.join('.');

/** Adds the breadcrumb trail above the definitions form. */
export function DefinitionsForm({ scopeId }: DefinitionsFormProps) {
  const board = useBoardContext(scopeId);
  return (
    <>
      <Breadcrumbs items={withCurrent(boardCrumbs(scopeId, board), 'Definitions')} />
      <DefinitionsFormBody scopeId={scopeId} />
    </>
  );
}

function DefinitionsFormBody({ scopeId }: DefinitionsFormProps) {
  const { get, request } = useApi();
  const [loaded, setLoaded] = useState<DefinitionsResponse | null>(null);
  const [draft, setDraft] = useState<Draft | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [status, setStatus] = useState('');
  const [fieldErrors, setFieldErrors] = useState<ApiFieldError[]>([]);
  const [conflictVersion, setConflictVersion] = useState<number | null>(null);

  const url = `/api/diagnostics/connection-scopes/${scopeId}/definitions`;
  const [recent, setRecent] = useState<SnapshotListDTO['snapshots']>([]);
  const load = useCallback(async () => {
    setLoading(true);
    setLoadError(null);
    setConflictVersion(null);
    setFieldErrors([]);
    const res = await get<DefinitionsResponse>(url);
    if (res.error) {
      setLoadError(
        res.status === 404
          ? 'No saved mapping was found for this scope. Save the status mapping first, then come back here.'
          : errorText(res.error, 'Failed to load the definitions.'),
      );
    } else if (res.data) {
      setLoaded(res.data);
      setDraft(toDraft(res.data.definitions));
    }
    setLoading(false);
  }, [get, url]);

  useEffect(() => {
    load();
  }, [load]);
  // Stored Sprint names and dates from saved Snapshots feed the preview; Jira is not called.
  useEffect(() => {
    let cancelled = false;
    void (async () => {
      const res = await get<SnapshotListDTO>(`/api/diagnostics/connection-scopes/${scopeId}/snapshots`);
      if (cancelled || res.error || !Array.isArray(res.data?.snapshots)) return;
      setRecent(res.data.snapshots);
    })();
    return () => {
      cancelled = true;
    };
  }, [get, scopeId]);

  const errorsFor = useCallback(
    (prefix: string): ApiFieldError[] =>
      fieldErrors.filter((e) => {
        const key = pathKey(e.path);
        return key === prefix || key.startsWith(`${prefix}.`);
      }),
    [fieldErrors],
  );

  const update = useCallback((patch: Partial<Draft>) => {
    setDraft((prev) => (prev ? { ...prev, ...patch } : prev));
  }, []);

  async function handleSave() {
    if (!loaded || !draft) return;
    setSaving(true);
    setConflictVersion(null);
    setFieldErrors([]);
    setStatus('Saving the definitions…');
    const res = await request<DefinitionsResponse>(url, {
      method: 'PUT',
      body: JSON.stringify({ baseVersion: loaded.version, definitions: toDefinitions(draft) }),
    });
    if (res.status === 409 && res.error?.code === 'CONFIG_CONFLICT') {
      const details = res.error.details as { currentVersion?: number } | undefined;
      const version = details?.currentVersion ?? null;
      setConflictVersion(version);
      setStatus(
        `These definitions were changed elsewhere. The current version is ${version ?? 'unknown'}. Reload to see it before saving again.`,
      );
    } else if (res.error) {
      const details = Array.isArray(res.error.details) ? (res.error.details as ApiFieldError[]) : [];
      setFieldErrors(details);
      setStatus(
        details.length > 0
          ? `Not saved. ${details.length} field${details.length === 1 ? '' : 's'} need attention.`
          : `Save failed: ${errorText(res.error, 'unknown error')}`,
      );
    } else if (res.data) {
      setLoaded(res.data);
      setDraft(toDraft(res.data.definitions));
      setStatus(`Saved as version ${res.data.version}. Refresh an Iteration to see the new definitions.`);
    }
    setSaving(false);
  }

  const statuses = useMemo(() => loaded?.statuses ?? [], [loaded]);

  if (loading) {
    return (
      <section className="diag-section" aria-label="Loading definitions">
        <p className="diag-section__body">Loading the definitions…</p>
      </section>
    );
  }
  if (loadError || !loaded || !draft) {
    return (
      <section className="diag-section" aria-label="Definitions error">
        <p role="alert" className="diag-alert diag-alert--error">
          {loadError ?? 'Failed to load the definitions.'}
        </p>
        <div className="diag-card__actions">
          <button type="button" className="diag-btn" onClick={load}>
            Retry
          </button>
          <Link href={`/admin/diagnostics/scopes/${scopeId}/mapping`} className="diag-btn">
            Go to mapping
          </Link>
          <Link href={`/admin/diagnostics/scopes/${scopeId}`} className="diag-btn">
            Back to board
          </Link>
        </div>
      </section>
    );
  }

  return (
    <section className="diag-section" aria-labelledby="diag-definitions-heading">
      <div className="diag-section__header-row">
        <h2 id="diag-definitions-heading" className="diag-section__heading">
          Definitions
        </h2>
        <Link href={`/admin/diagnostics/scopes/${scopeId}`} className="diag-btn">
          Back to scope
        </Link>
      </div>
      <p className="diag-section__body">
        These definitions decide what is counted and how flow is measured. Saving creates a new
        configuration version (currently version {loaded.version}). Changing a definition makes
        earlier Snapshots not comparable until they are rebuilt.
      </p>

      {/* Polite live region: save outcome, conflict and error count are announced as text. */}
      <p
        role="status"
        aria-live="polite"
        className={conflictVersion !== null || fieldErrors.length > 0 ? 'diag-alert diag-alert--warning' : 'diag-section__body'}
      >
        {status}
      </p>

      <form
        className="diag-form"
        noValidate
        onSubmit={(e) => {
          e.preventDefault();
          void handleSave();
        }}
      >
        {/* ---- Item population ------------------------------------------- */}
        <fieldset className="diag-card">
          <legend className="diag-subheading">Items counted</legend>
          <TextArea
            id="def-delivery"
            label="Delivery item types"
            help="One item type per line. Only these types are counted. Leave empty to count every type except the ones excluded below."
            value={draft.deliveryItemTypes}
            onChange={(v) => update({ deliveryItemTypes: v })}
            errors={errorsFor('deliveryItemTypes')}
          />
          <TextArea
            id="def-excluded"
            label="Excluded item types"
            help="One item type per line. These are never counted, for example container items."
            value={draft.excludedItemTypes}
            onChange={(v) => update({ excludedItemTypes: v })}
            errors={errorsFor('excludedItemTypes')}
          />
          <div className="diag-field">
            <label className="diag-field__label">
              <input
                type="checkbox"
                checked={draft.excludeClonedItems}
                onChange={(e) => update({ excludeClonedItems: e.target.checked })}
              />{' '}
              Leave out cloned items
            </label>
            <p className="diag-field__hint">
              Cloned items are left out of the new counts. They stay in the Snapshot and in earlier
              measures.
            </p>
          </div>
          <TextInput
            id="def-clone-items"
            label="Clone warning: minimum items"
            help="Warn when at least this many items look like clones (default 10)."
            value={draft.cloneMinItems}
            onChange={(v) => update({ cloneMinItems: v })}
            errors={errorsFor('cloneWarning.minItems')}
            inputMode="numeric"
          />
          <TextInput
            id="def-clone-share"
            label="Clone warning: minimum share"
            help="Between 0 and 1 (default 0.2). Both limits must be reached for the warning."
            value={draft.cloneMinShare}
            onChange={(v) => update({ cloneMinShare: v })}
            errors={errorsFor('cloneWarning.minShare')}
            inputMode="decimal"
          />
        </fieldset>

        {/* ---- Backlog_Status_Set --------------------------------------- */}
        <StatusChecklist
          idPrefix="def-backlog"
          legend="Backlog status set"
          help={PHRASES.backlogSetHelp}
          statuses={statuses}
          selected={draft.backlogStatusIds}
          onChange={(ids) => update({ backlogStatusIds: ids })}
          errors={errorsFor('backlogStatusIds')}
        />

        {/* ---- Blocking recorded since ---------------------------------- */}
        <fieldset className="diag-card">
          <legend className="diag-subheading">Blocking</legend>
          <TextInput
            id="def-blocking-since"
            label="Blocking recorded since"
            help="Optional date (YYYY-MM-DD) from which the team records blocking. Iterations starting on or after it show blocking as recorded, including real zeros."
            value={draft.blockingRecordedSince}
            onChange={(v) => update({ blockingRecordedSince: v })}
            errors={errorsFor('blockingRecordedSince')}
            placeholder="YYYY-MM-DD"
          />
        </fieldset>

        {/* ---- Blocker categories --------------------------------------- */}
        <fieldset className="diag-card">
          <legend className="diag-subheading">Blocker categories</legend>
          <div className="diag-field">
            <label className="diag-field__label">
              <input
                type="checkbox"
                checked={draft.categoriesOn}
                onChange={(e) => update({ categoriesOn: e.target.checked })}
              />{' '}
              Split blocked time by category
            </label>
            <p className="diag-field__hint">
              Blocked time is attributed to the category in effect when each block started.
            </p>
          </div>
          {draft.categoriesOn && (
            <>
              <div className="diag-field">
                <label className="diag-field__label" htmlFor="def-cat-kind">
                  Category source
                </label>
                <select
                  id="def-cat-kind"
                  className="diag-select"
                  value={draft.categorySourceKind}
                  onChange={(e) => update({ categorySourceKind: e.target.value as 'field' | 'label_prefix' })}
                >
                  <option value="field">A field on the item</option>
                  <option value="label_prefix">A label prefix</option>
                </select>
              </div>
              <TextInput
                id="def-cat-source"
                label={draft.categorySourceKind === 'field' ? 'Field name' : 'Label prefix'}
                help={
                  draft.categorySourceKind === 'field'
                    ? 'The exact name of the field. It must match exactly one field on the board.'
                    : 'Labels that start with this prefix name the category. The rest of the label is matched against the values below.'
                }
                value={draft.categorySource}
                onChange={(v) => update({ categorySource: v })}
                errors={errorsFor('blockerCategory.source')}
              />
              <ul className="diag-list diag-list--plain" aria-label="Blocker categories">
                {draft.categories.map((c, index) => (
                  <li key={index} className="diag-card">
                    <TextInput
                      id={`def-cat-${index}-code`}
                      label={`Category ${index + 1} code`}
                      help="2 to 30 characters, capital letters A to Z and underscore."
                      value={c.code}
                      onChange={(v) => update({ categories: replaceAt(draft.categories, index, { ...c, code: v }) })}
                      errors={errorsFor(`blockerCategory.categories.${index}.code`)}
                    />
                    <TextInput
                      id={`def-cat-${index}-label`}
                      label={`Category ${index + 1} label`}
                      help="Shown in reports, up to 60 characters."
                      value={c.label}
                      onChange={(v) => update({ categories: replaceAt(draft.categories, index, { ...c, label: v }) })}
                      errors={errorsFor(`blockerCategory.categories.${index}.label`)}
                    />
                    <TextArea
                      id={`def-cat-${index}-match`}
                      label={`Category ${index + 1} values`}
                      help="One source value per line, up to 10. A value must match exactly."
                      value={c.match}
                      onChange={(v) => update({ categories: replaceAt(draft.categories, index, { ...c, match: v }) })}
                      errors={errorsFor(`blockerCategory.categories.${index}.match`)}
                    />
                    <button
                      type="button"
                      className="diag-btn diag-btn--danger"
                      onClick={() => update({ categories: draft.categories.filter((_, i) => i !== index) })}
                    >
                      Remove category {index + 1}
                    </button>
                  </li>
                ))}
              </ul>
              <button
                type="button"
                className="diag-btn"
                disabled={draft.categories.length >= MAX_CATEGORIES}
                onClick={() => update({ categories: [...draft.categories, { code: '', label: '', match: '' }] })}
              >
                Add a category
              </button>
            </>
          )}
        </fieldset>

        {/* ---- Demand classification ------------------------------------ */}
        <fieldset className="diag-card">
          <legend className="diag-subheading">Demand classification</legend>
          <p className="diag-field__hint">
            Rules run in order and the first match decides an item&apos;s class. An item matches a rule
            when every list filled in below contains one of the item&apos;s values.
          </p>
          <ol className="diag-list diag-list--plain" aria-label="Demand classification rules">
            {draft.rules.map((r, index) => (
              <li key={index} className="diag-card">
                <div className="diag-field">
                  <label className="diag-field__label" htmlFor={`def-rule-${index}-class`}>
                    Rule {index + 1} class
                  </label>
                  <select
                    id={`def-rule-${index}-class`}
                    className="diag-select"
                    value={r.demandClass}
                    onChange={(e) =>
                      update({ rules: replaceAt(draft.rules, index, { ...r, demandClass: e.target.value as DemandClassCode }) })
                    }
                  >
                    {DEMAND_CLASSES.map((c) => (
                      <option key={c} value={c}>
                        {c}
                      </option>
                    ))}
                  </select>
                </div>
                {(['types', 'labels', 'components', 'priorities'] as const).map((key) => (
                  <TextArea
                    key={key}
                    id={`def-rule-${index}-${key}`}
                    label={`Rule ${index + 1} ${key}`}
                    help="One value per line, exact match."
                    value={r[key]}
                    onChange={(v) => update({ rules: replaceAt(draft.rules, index, { ...r, [key]: v }) })}
                    errors={key === 'types' ? errorsFor(`demandClassification.${index}.match`) : []}
                  />
                ))}
                <div className="diag-card__actions">
                  <button
                    type="button"
                    className="diag-btn"
                    disabled={index === 0}
                    onClick={() => update({ rules: move(draft.rules, index, -1) })}
                  >
                    Move rule {index + 1} up
                  </button>
                  <button
                    type="button"
                    className="diag-btn"
                    disabled={index === draft.rules.length - 1}
                    onClick={() => update({ rules: move(draft.rules, index, 1) })}
                  >
                    Move rule {index + 1} down
                  </button>
                  <button
                    type="button"
                    className="diag-btn diag-btn--danger"
                    onClick={() => update({ rules: draft.rules.filter((_, i) => i !== index) })}
                  >
                    Remove rule {index + 1}
                  </button>
                </div>
              </li>
            ))}
          </ol>
          <button
            type="button"
            className="diag-btn"
            disabled={draft.rules.length >= MAX_RULES}
            onClick={() =>
              update({
                rules: [...draft.rules, { demandClass: 'PLANNED', types: '', labels: '', components: '', priorities: '' }],
              })
            }
          >
            Add a rule
          </button>
        </fieldset>

        {/* ---- Readiness ------------------------------------------------ */}
        <StatusChecklist
          idPrefix="def-ready"
          legend="Ready statuses"
          help={`${PHRASES.readinessDescription}. Tick the statuses that mean an item was ready at Sprint start.`}
          statuses={statuses}
          selected={draft.readyStatusIds}
          onChange={(ids) => update({ readyStatusIds: ids })}
          errors={errorsFor('readiness.readyStatusIds')}
        />
        <StatusChecklist
          idPrefix="def-notready"
          legend="Not-ready statuses"
          help="Tick the statuses that mean an item was not ready at Sprint start. A status cannot be in both lists."
          statuses={statuses}
          selected={draft.notReadyStatusIds}
          onChange={(ids) => update({ notReadyStatusIds: ids })}
          errors={errorsFor('readiness.notReadyStatusIds')}
        />

        {/* ---- Testing runway and coverage targets ----------------------- */}
        <fieldset className="diag-card">
          <legend className="diag-subheading">Testing and coverage</legend>
          <TextInput
            id="def-late-window"
            label="Late-to-testing window (hours)"
            help="An item that enters testing within this many hours of the Sprint end, or after it, counts as late. 1 to 336, default 72."
            value={draft.lateWindowHours}
            onChange={(v) => update({ lateWindowHours: v })}
            errors={errorsFor('qaRunway.lateWindowHours')}
            inputMode="numeric"
          />
          <TextInput
            id="def-target-blocker"
            label="Blocker category coverage target"
            help="Between 0 and 1, default 0.95. Informational only."
            value={draft.targetBlocker}
            onChange={(v) => update({ targetBlocker: v })}
            errors={errorsFor('coverageTargets.blockerCategory')}
            inputMode="decimal"
          />
          <TextInput
            id="def-target-class"
            label="Classification coverage target"
            help="Between 0 and 1, default 0.95. Informational only."
            value={draft.targetClassification}
            onChange={(v) => update({ targetClassification: v })}
            errors={errorsFor('coverageTargets.classification')}
            inputMode="decimal"
          />
        </fieldset>

        {/* ---- Retro point ---------------------------------------------- */}
        <fieldset className="diag-card">
          <legend className="diag-subheading">Retro point</legend>
          <p className="diag-field__hint">
            When the team holds its retro, as a rule. The Sprint that is measured is always the one the retro
            is about, even while it is still open in Jira; the next Sprint is never read. Every Sprint on this
            board is measured at its own retro point, so Sprints compare like for like. Leave it as Not set to
            measure closed Sprints at completion and active Sprints now.
          </p>
          <div className="diag-field">
            <label className="diag-field__label" htmlFor="def-retro-anchor">
              Retro is held
            </label>
            <select
              id="def-retro-anchor"
              className="diag-input"
              value={draft.retroAnchor}
              aria-invalid={errorsFor('retroPoint.anchor').length > 0}
              aria-describedby={describedBy('def-retro-anchor', errorsFor('retroPoint.anchor').length > 0)}
              onChange={(e) => update({ retroAnchor: e.target.value as RetroAnchor | '' })}
            >
              <option value="">Not set</option>
              <option value="before_sprint_end">Before the Sprint’s planned end (during its last days)</option>
              <option value="after_sprint_end">After the Sprint’s planned end (the Sprint is still open)</option>
            </select>
            <p id="def-retro-anchor-help" className="diag-field__hint">
              Working days and holidays follow the board's working calendar.
            </p>
            <FieldErrors id="def-retro-anchor-error" errors={errorsFor('retroPoint.anchor')} />
          </div>
          {draft.retroAnchor !== '' && (
            <>
              <TextInput
                id="def-retro-day"
                label="Working day"
                help={
                  draft.retroAnchor === 'before_sprint_end'
                    ? 'A whole number from 0 to 9. 0 = the last working day of the Sprint being measured, 1 = the second-last, and so on.'
                    : 'A whole number from 0 to 9. 0 = the first working day after the planned end of the Sprint being measured (usually the first day of the next Sprint, which need not be started in Jira yet), 1 = the second, and so on. The Sprint measured stays the one that is ending.'
                }
                value={draft.retroDay}
                onChange={(v) => update({ retroDay: v })}
                errors={errorsFor('retroPoint.workingDay')}
                inputMode="numeric"
              />
              <div className="diag-field">
                <label className="diag-field__label" htmlFor="def-retro-time">
                  Time
                </label>
                <input
                  id="def-retro-time"
                  type="time"
                  className="diag-input"
                  value={draft.retroTime}
                  aria-invalid={errorsFor('retroPoint.time').length > 0}
                  aria-describedby={describedBy('def-retro-time', errorsFor('retroPoint.time').length > 0)}
                  onChange={(e) => update({ retroTime: e.target.value })}
                />
                <p id="def-retro-time-help" className="diag-field__hint">
                  24-hour time (HH:MM) in the board's business timezone{loaded.timezone ? `, ${loaded.timezone}` : ''}.
                </p>
                <FieldErrors id="def-retro-time-error" errors={errorsFor('retroPoint.time')} />
              </div>
            </>
          )}
          <RetroPointPreview draft={draft} loaded={loaded} recent={recent} />
        </fieldset>
        {/* Errors on fields outside the Definitions group (for example a status in two sets). */}
        <FieldErrors
          id="def-other-errors"
          errors={fieldErrors.filter((e) => !(DEFINITION_KEYS as readonly string[]).includes(String(e.path[0])))}
        />
        <div className="diag-card__actions">
          <button type="submit" className="diag-btn diag-btn--primary" disabled={saving}>
            {saving ? 'Saving…' : 'Save definitions'}
          </button>
          {conflictVersion !== null && (
            <button type="button" className="diag-btn" onClick={load}>
              Reload current version
            </button>
          )}
        </div>
      </form>
    </section>
  );
}

// ---------------------------------------------------------------------------
// Retro point preview
// ---------------------------------------------------------------------------
const PREVIEW_LIMIT = 6;
/** Read-only: the computed retro point for the board's latest saved Snapshots. */
function RetroPointPreview({
  draft,
  loaded,
  recent,
}: {
  draft: Draft;
  loaded: DefinitionsResponse;
  recent: SnapshotListDTO['snapshots'];
}) {
  const heading = <h3 className="diag-subheading">Retro point for recent Sprints</h3>;
  const time = draft.retroTime.trim();
  const day = draft.retroDay.trim();
  if (draft.retroAnchor === '') {
    return (
      <div>
        {heading}
        <p className="diag-section__body">Not set. Sprints are measured at completion (closed) or now (active).</p>
      </div>
    );
  }
  if (day === '' || time === '' || !loaded.timezone || !loaded.workingWeekdays) {
    return (
      <div>
        {heading}
        <p className="diag-section__body">Enter the working day and time to see the preview.</p>
      </div>
    );
  }
  const rule = { anchor: draft.retroAnchor, workingDay: Number(day), time };
  const calendar = {
    tz: loaded.timezone,
    workingWeekdays: loaded.workingWeekdays,
    holidays: loaded.holidays ?? [],
  };
  const sprints = recent.slice(-PREVIEW_LIMIT);
  if (sprints.length === 0) {
    return (
      <div>
        {heading}
        <p className="diag-section__body">No saved Snapshots yet, so there are no Sprints to preview.</p>
      </div>
    );
  }
  return (
    <div>
      {heading}
      <ul className="diag-list diag-list--plain">
        {sprints.map((s) => {
          const endMs = s.iterationEnd ? Date.parse(s.iterationEnd) : Number.NaN;
          const startMs = s.iterationStart ? Date.parse(s.iterationStart) : Number.NaN;
          const result = computeRetroPoint({
            rule,
            plannedEndMs: endMs,
            sprintStartMs: Number.isNaN(startMs) ? null : startMs,
            calendar,
          });
          return (
            <li key={s.id}>
              {s.iterationName}:{' '}
              {result.ok
                ? `${formatInstantInZone(result.asOfMs, calendar.tz)} (${calendar.tz})`
                : `${RETRO_POINT_FAILURE_TEXT[result.reason]}; measured at the default moment`}
            </li>
          );
        })}
      </ul>
    </div>
  );
}

// ---------------------------------------------------------------------------
// Small presentational helpers
// ---------------------------------------------------------------------------

function replaceAt<T>(list: readonly T[], index: number, value: T): T[] {
  return list.map((item, i) => (i === index ? value : item));
}

function move<T>(list: readonly T[], index: number, delta: -1 | 1): T[] {
  const target = index + delta;
  if (target < 0 || target >= list.length) return [...list];
  const next = [...list];
  const [item] = next.splice(index, 1);
  next.splice(target, 0, item as T);
  return next;
}

function FieldErrors({ id, errors }: { id: string; errors: readonly ApiFieldError[] }) {
  if (errors.length === 0) return null;
  return (
    <div id={id} role="alert" className="diag-alert diag-alert--error">
      {errors.map((e, i) => (
        <p key={i} className="diag-section__body">
          {e.message}
        </p>
      ))}
    </div>
  );
}

interface FieldProps {
  id: string;
  label: string;
  help: string;
  value: string;
  onChange: (value: string) => void;
  errors: readonly ApiFieldError[];
}

function describedBy(id: string, hasErrors: boolean): string {
  return hasErrors ? `${id}-help ${id}-error` : `${id}-help`;
}

function TextInput({
  id,
  label,
  help,
  value,
  onChange,
  errors,
  inputMode,
  placeholder,
}: FieldProps & { inputMode?: 'numeric' | 'decimal'; placeholder?: string }) {
  return (
    <div className="diag-field">
      <label className="diag-field__label" htmlFor={id}>
        {label}
      </label>
      <input
        id={id}
        type="text"
        className="diag-input"
        value={value}
        inputMode={inputMode}
        placeholder={placeholder}
        aria-invalid={errors.length > 0}
        aria-describedby={describedBy(id, errors.length > 0)}
        onChange={(e) => onChange(e.target.value)}
      />
      <p id={`${id}-help`} className="diag-field__hint">
        {help}
      </p>
      <FieldErrors id={`${id}-error`} errors={errors} />
    </div>
  );
}

function TextArea({ id, label, help, value, onChange, errors }: FieldProps) {
  return (
    <div className="diag-field">
      <label className="diag-field__label" htmlFor={id}>
        {label}
      </label>
      <textarea
        id={id}
        className="diag-input"
        rows={3}
        value={value}
        aria-invalid={errors.length > 0}
        aria-describedby={describedBy(id, errors.length > 0)}
        onChange={(e) => onChange(e.target.value)}
      />
      <p id={`${id}-help`} className="diag-field__hint">
        {help}
      </p>
      <FieldErrors id={`${id}-error`} errors={errors} />
    </div>
  );
}

/** Plain-words label for the mapping set a status is in. */
export function stageLabel(stage: string): string {
  const labels: Record<string, string> = {
    not_started: 'not started',
    active: 'in progress',
    testing: 'testing',
    blocked: 'blocked',
    terminal: 'done',
    cancelled: 'cancelled',
    unmapped: 'not mapped yet',
    no_longer_on_board: 'no longer on the board',
  };
  return labels[stage] ?? stage.replace(/_/g, ' ');
}

/** A native checkbox group of the board's statuses; nothing is ticked unless saved. */
function StatusChecklist({
  idPrefix,
  legend,
  help,
  statuses,
  selected,
  onChange,
  errors,
}: {
  idPrefix: string;
  legend: string;
  help: string;
  statuses: readonly DefinitionStatus[];
  selected: readonly string[];
  onChange: (ids: string[]) => void;
  errors: readonly ApiFieldError[];
}) {
  const known = new Set(statuses.map((s) => s.id));
  // A saved ID that is no longer on the board stays visible so it can be unticked.
  const orphans = selected.filter((id) => !known.has(id));
  const toggle = (id: string, checked: boolean) =>
    onChange(checked ? [...selected, id] : selected.filter((s) => s !== id));
  return (
    <fieldset className="diag-card" aria-describedby={`${idPrefix}-help`}>
      <legend className="diag-subheading">{legend}</legend>
      <p id={`${idPrefix}-help`} className="diag-field__hint">
        {help}
      </p>
      <ul className="diag-list diag-list--plain">
        {[...statuses.map((s) => ({ ...s, missing: false })), ...orphans.map((id) => ({ id, name: id, stage: 'no_longer_on_board', missing: true }))].map((s) => {
          const inputId = `${idPrefix}-${s.id}`;
          return (
            <li key={s.id}>
              <label htmlFor={inputId}>
                <input
                  id={inputId}
                  type="checkbox"
                  checked={selected.includes(s.id)}
                  onChange={(e) => toggle(s.id, e.target.checked)}
                />{' '}
                {s.name}{' '}
                <span className="diag-muted">
                  ({stageLabel(s.stage)}
                  {s.name !== s.id ? `, Jira ID ${s.id}` : ''})
                </span>
              </label>
            </li>
          );
        })}
      </ul>
      <FieldErrors id={`${idPrefix}-error`} errors={errors} />
    </fieldset>
  );
}
