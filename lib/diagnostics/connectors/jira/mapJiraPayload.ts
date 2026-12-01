/**
 * Jira payload mapper (R13.1, R13.2, R13.5, R26.2, R26.3).
 *
 * The ONLY module that knows Jira field names. It turns raw Jira issue and
 * changelog JSON into connector-neutral `SourceRecord` shapes (`SourceItem` /
 * `SourceHistory`) consumed by `lib/diagnostics/core/normalizer.ts`. Those
 * neutral shapes carry no Jira vocabulary, so Jira terms stay out of the core
 * (R13.10).
 *
 * This module is pure: no `fetch`, no Prisma, no clock, no randomness. Person
 * references are pseudonymised and all PII is dropped (R26):
 *   - `accountId`, `emailAddress`, `avatarUrls`, `displayName` are NEVER carried
 *     to the output;
 *   - a person is emitted only when account context is present — missing
 *     context yields `undefined`, never a placeholder person.
 *
 * Example (synthetic data only):
 *   const toItem = mapJiraIssue(
 *     { id: '10001', key: 'DEMO-1', fields: { ... } },
 *     { iterationFieldId: 'customfield_10020', flaggedFieldId: 'customfield_10021' },
 *     (raw) => pseudonymService.ref('tenant-demo', raw),
 *   );
 */
import type { Instant } from '../../core/types';

// ---------------------------------------------------------------------------
// Neutral output shapes (SourceRecord). No Jira vocabulary leaks past here.
// ---------------------------------------------------------------------------

/**
 * A pseudonymous person reference. Carries only the opaque `ref` produced by
 * the pseudonym service — never a name, email, account ID or avatar (R26.2).
 */
export interface SourcePerson {
  ref: string;
}

/** The connector-neutral changelog fields the core cares about (R13.2). */
export type SourceFieldKind =
  | 'status'
  | 'iteration'
  | 'blocking'
  | 'assignee'
  | 'blocker_category';

/**
 * One relevant changelog entry item, normalised away from Jira field IDs.
 * Irrelevant Jira changelog items are dropped before this shape is produced.
 */
export interface SourceHistoryItem {
  field: SourceFieldKind;
  /** Prior value(s): status/assignee → single ID; iteration → list of IDs. */
  from: string | null;
  to: string | null;
  /** iteration only: parsed from/to membership, order preserved from source. */
  fromIds?: string[];
  toIds?: string[];
  /** blocking only: whether the item is flagged after this change. */
  blocked?: boolean;
}

/**
 * A neutral item link. Carries only the relation kind; NEVER the linked item's
 * key or id (the linked item may be outside the tenant's scope).
 */
export interface SourceLink {
  /** This item is a clone of another item. */
  kind: 'cloned_from';
}

/** Raw classification inputs, transient: consumed by the core, never persisted. */
export interface SourceClassificationInputs {
  labels: string[];
  components: string[];
  priority: string | null;
}

/** One changelog entry (a group of relevant items changed at one instant). */
export interface SourceHistoryEntry {
  entryId: string;
  at: Instant;
  /** Pseudonymous author; omitted when the source gave no account context. */
  author?: SourcePerson;
  items: SourceHistoryItem[];
}

/**
 * A neutral work-item record (`SourceItem`): the current snapshot of an issue
 * plus the raw payload for the Page_Ledger. No PII.
 */
export interface SourceItem {
  sourceId: string;
  key: string;
  type: string;
  title: string;
  statusId: string;
  /** Null when the source date is absent/unparseable; the Normalizer reports it as malformed. */
  createdAt: Instant | null;
  updatedAt: Instant | null;
  resolvedAt: Instant | null;
  iterationIds: string[];
  blocked: boolean;
  projectId: string;
  /** Pseudonymous assignee; omitted when unassigned or context missing. */
  assignee?: SourcePerson;
  /** Present only when labels/components/priority were requested and returned. */
  classificationInputs?: SourceClassificationInputs;
  /** Present only when item links were requested and returned (even if empty). */
  links?: SourceLink[];
  /** Stored verbatim in the Page_Ledger (R13.5). */
  rawPayload: unknown;
}

/**
 * A neutral history record (`SourceHistory`): the relevant changelog for one
 * work item plus the raw payload.
 */
export interface SourceHistory {
  sourceId: string;
  entries: SourceHistoryEntry[];
  /**
   * Relevant entries dropped because their timestamp was absent/unparseable.
   * The Normalizer records each as malformed and the history is treated as
   * partial, so the gap lowers quality instead of appearing at 1970.
   */
  droppedEntries?: { entryId: string; reason: 'UNPARSEABLE_TIMESTAMP' }[];
  /** Stored verbatim in the Page_Ledger (R13.5). */
  rawPayload: unknown;
}

// ---------------------------------------------------------------------------
// Dependencies and raw-input shapes
// ---------------------------------------------------------------------------

/**
 * Injected pseudonym function (R26.2). Prefer passing
 * `(raw) => pseudonymService.ref(tenantKey, raw)` so the mapper stays pure and
 * testable; the singleton can also be imported from `@/lib/services`.
 */
export type Pseudonymize = (raw: string) => string;

/** The two custom field IDs resolved for a connection (neutral names). */
export interface FieldIds {
  iterationFieldId: string | null;
  flaggedFieldId: string | null;
  /** Resolved blocker category field ID (exact-name match); absent/null when none. */
  blockerCategoryFieldId?: string | null;
}

/** Minimal structural view of raw Jira JSON. Everything is optional/unknown. */
interface JiraUser {
  accountId?: string;
}

interface JiraRawIssue {
  id?: string;
  key?: string;
  fields?: Record<string, unknown> & {
    issuetype?: { name?: string };
    summary?: string;
    status?: { id?: string };
    created?: string;
    updated?: string;
    resolutiondate?: string | null;
    assignee?: JiraUser | null;
    project?: { id?: string };
  };
}

interface JiraChangelogItem {
  fieldId?: string;
  field?: string;
  from?: string | null;
  to?: string | null;
  fromString?: string | null;
  toString?: string | null;
}

interface JiraChangelogEntry {
  id?: string;
  /** ISO string from per-issue changelog; epoch ms number from bulkfetch. */
  created?: string | number;
  author?: JiraUser | null;
  items?: JiraChangelogItem[];
}

// ---------------------------------------------------------------------------
// Instant parsing (pure: no clock reads)
// ---------------------------------------------------------------------------

const OFFSET_RE = /([+-]\d{2}):?(\d{2})$|Z$/;

/**
 * Parses an ISO-8601 timestamp into an `Instant` (UTC ms + original offset).
 * Also accepts epoch milliseconds (number or digit-only string): the bulk
 * changelog endpoint returns `created` that way. Returns null for absent or
 * unparseable input, and for non-positive epoch values.
 */
export function parseInstant(value: unknown): Instant | null {
  if (typeof value === 'number' || (typeof value === 'string' && /^\d+$/.test(value))) {
    const utcMs = Number(value);
    if (!Number.isFinite(utcMs) || utcMs <= 0) return null;
    return { utcMs, sourceOffset: '+00:00' };
  }
  if (typeof value !== 'string' || value.length === 0) return null;
  const utcMs = Date.parse(value);
  if (Number.isNaN(utcMs)) return null;
  const match = value.match(OFFSET_RE);
  let sourceOffset = '+00:00';
  if (match && match[0] !== 'Z' && match[1] && match[2]) {
    sourceOffset = `${match[1]}:${match[2]}`;
  }
  return { utcMs, sourceOffset };
}

// ---------------------------------------------------------------------------
// Person mapping (drops all PII)
// ---------------------------------------------------------------------------

/**
 * Pseudonymises a Jira user. Returns `undefined` when there is no account
 * context (null user or missing `accountId`) so callers emit no person at all
 * (R26.3). The `accountId` is used only to derive the ref and never retained.
 */
function toPerson(
  user: JiraUser | null | undefined,
  pseudonymize: Pseudonymize,
): SourcePerson | undefined {
  const accountId = user?.accountId;
  if (typeof accountId !== 'string' || accountId.length === 0) return undefined;
  return { ref: pseudonymize(accountId) };
}

// ---------------------------------------------------------------------------
// Sprint field parsing
// ---------------------------------------------------------------------------

/** Extracts sprint IDs from a Jira sprint custom-field value (array of objects or raw). */
function extractIterationIds(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const ids: string[] = [];
  for (const entry of value) {
    if (entry && typeof entry === 'object' && 'id' in entry) {
      const id = (entry as { id?: unknown }).id;
      if (id != null) ids.push(String(id));
    } else if (entry != null) {
      ids.push(String(entry));
    }
  }
  return ids;
}

/** Parses a comma/space-separated changelog iteration value into an ID list. */
function parseIterationChangeValue(value: string | null | undefined): string[] {
  if (!value) return [];
  return value
    .split(',')
    .map((part) => part.trim())
    .filter((part) => part.length > 0);
}

// ---------------------------------------------------------------------------
// Classification inputs and links
// ---------------------------------------------------------------------------

/** Jira's built-in clone link type name. */
const CLONE_LINK_TYPE_NAME = 'Cloners';

/**
 * Maps labels, component names and priority name. Returns undefined when none of
 * the three keys is in the payload (they were not requested), so absence stays
 * distinguishable from "requested but empty".
 */
function mapClassificationInputs(
  f: Record<string, unknown>,
): SourceClassificationInputs | undefined {
  if (f.labels === undefined && f.components === undefined && f.priority === undefined) {
    return undefined;
  }
  const labels = Array.isArray(f.labels)
    ? f.labels.filter((l): l is string => typeof l === 'string')
    : [];
  const components = Array.isArray(f.components)
    ? f.components
        .map((c) => (c && typeof c === 'object' ? (c as { name?: unknown }).name : undefined))
        .filter((n): n is string => typeof n === 'string')
    : [];
  const priorityName =
    f.priority && typeof f.priority === 'object' ? (f.priority as { name?: unknown }).name : null;
  return {
    labels,
    components,
    priority: typeof priorityName === 'string' ? priorityName : null,
  };
}

/**
 * Maps `issuelinks` to neutral links, or undefined when the field was not
 * requested.
 *
 * Direction: Jira's "Cloners" link type has outward description "clones" and
 * inward description "is cloned by". In an issue's `issuelinks` array, an entry
 * holding `outwardIssue` means THIS issue is the outward side of the link, i.e.
 * this issue "clones" the linked one, so this issue is the clone. An entry holding
 * `inwardIssue` means the linked issue clones this one (this is the original) and
 * does not make this item a clone. Only kind is kept; the linked key/id is dropped.
 */
function mapLinks(f: Record<string, unknown>): SourceLink[] | undefined {
  if (!Array.isArray(f.issuelinks)) return undefined;
  const links: SourceLink[] = [];
  for (const raw of f.issuelinks) {
    if (!raw || typeof raw !== 'object') continue;
    const link = raw as { type?: { name?: unknown }; outwardIssue?: unknown };
    if (link.type?.name === CLONE_LINK_TYPE_NAME && link.outwardIssue != null) {
      links.push({ kind: 'cloned_from' });
    }
  }
  return links;
}

// ---------------------------------------------------------------------------
// Mapping entry points
// ---------------------------------------------------------------------------

/**
 * Maps one raw Jira issue into a neutral `SourceItem`. The original payload is
 * preserved verbatim in `rawPayload` for the Page_Ledger.
 */
export function mapJiraIssue(
  raw: JiraRawIssue,
  fields: FieldIds,
  pseudonymize: Pseudonymize,
): SourceItem {
  const f = raw.fields ?? {};
  const iterationRaw = fields.iterationFieldId ? f[fields.iterationFieldId] : undefined;
  const flaggedRaw = fields.flaggedFieldId ? f[fields.flaggedFieldId] : undefined;

  const classificationInputs = mapClassificationInputs(f);
  const links = mapLinks(f);

  return {
    sourceId: String(raw.id ?? ''),
    key: String(raw.key ?? ''),
    type: f.issuetype?.name ?? '',
    title: f.summary ?? '',
    statusId: String(f.status?.id ?? ''),
    createdAt: parseInstant(f.created),
    updatedAt: parseInstant(f.updated),
    resolvedAt: parseInstant(f.resolutiondate),
    iterationIds: extractIterationIds(iterationRaw),
    blocked: Array.isArray(flaggedRaw) && flaggedRaw.length > 0,
    projectId: String(f.project?.id ?? ''),
    assignee: toPerson(f.assignee, pseudonymize),
    ...(classificationInputs ? { classificationInputs } : {}),
    ...(links ? { links } : {}),
    rawPayload: raw,
  };
}

/**
 * Classifies a raw changelog item to a neutral field kind, or `null` to drop
 * it. Only status, the sprint field, the flagged field and assignee are kept
 * (R13.2); everything else is discarded.
 */
function classifyField(item: JiraChangelogItem, fields: FieldIds): SourceFieldKind | null {
  const id = item.fieldId;
  const name = item.field;
  if (id === 'status' || name === 'status') return 'status';
  if (id === 'assignee' || name === 'assignee') return 'assignee';
  if (fields.iterationFieldId && id === fields.iterationFieldId) return 'iteration';
  if (fields.flaggedFieldId && id === fields.flaggedFieldId) return 'blocking';
  if (fields.blockerCategoryFieldId && id === fields.blockerCategoryFieldId) {
    return 'blocker_category';
  }
  // Jira exposes the flagged field under the display name "Flagged".
  if (name === 'Flagged') return 'blocking';
  return null;
}

/** Builds a neutral history item from a classified changelog item. */
function toHistoryItem(
  kind: SourceFieldKind,
  item: JiraChangelogItem,
  pseudonymize: Pseudonymize,
): SourceHistoryItem {
  if (kind === 'iteration') {
    return {
      field: 'iteration',
      from: item.from ?? null,
      to: item.to ?? null,
      fromIds: parseIterationChangeValue(item.from),
      toIds: parseIterationChangeValue(item.to),
    };
  }
  if (kind === 'blocking') {
    const to = item.toString ?? item.to ?? null;
    return { field: 'blocking', from: item.from ?? null, to, blocked: Boolean(to) };
  }
  if (kind === 'assignee') {
    // Changelog carries assignee as accountId in `from`/`to`; pseudonymise both
    // and never retain the raw account ID.
    return {
      field: 'assignee',
      from: item.from ? pseudonymize(item.from) : null,
      to: item.to ? pseudonymize(item.to) : null,
    };
  }
  if (kind === 'blocker_category') {
    // Display values (option names), not option IDs, so the core can match
    // them against configured category values.
    // `toString` may resolve to Object.prototype.toString on plain JSON, so
    // only accept an own string value.
    const toDisplay = typeof item.toString === 'string' ? item.toString : null;
    return {
      field: 'blocker_category',
      from: item.fromString ?? item.from ?? null,
      to: toDisplay ?? item.to ?? null,
    };
  }
  return { field: 'status', from: item.from ?? null, to: item.to ?? null };
}

/**
 * Maps a raw Jira changelog for one issue into a neutral `SourceHistory`,
 * keeping only relevant items and dropping entries that have none. The original
 * payload is preserved verbatim in `rawPayload`.
 */
export function mapJiraChangelog(
  sourceId: string,
  rawEntries: JiraChangelogEntry[],
  fields: FieldIds,
  pseudonymize: Pseudonymize,
  rawPayload: unknown = rawEntries,
): SourceHistory {
  const entries: SourceHistoryEntry[] = [];
  const droppedEntries: NonNullable<SourceHistory['droppedEntries']> = [];

  for (const rawEntry of rawEntries) {
    const items: SourceHistoryItem[] = [];
    for (const rawItem of rawEntry.items ?? []) {
      const kind = classifyField(rawItem, fields);
      if (kind === null) continue; // Drop irrelevant changelog items (R13.2).
      items.push(toHistoryItem(kind, rawItem, pseudonymize));
    }
    if (items.length === 0) continue; // No relevant change in this entry.

    const at = parseInstant(rawEntry.created);
    if (!at) {
      // Never substitute epoch 0: drop the entry and report it (R13.9).
      droppedEntries.push({
        entryId: String(rawEntry.id ?? ''),
        reason: 'UNPARSEABLE_TIMESTAMP',
      });
      continue;
    }

    entries.push({
      entryId: String(rawEntry.id ?? ''),
      at,
      author: toPerson(rawEntry.author, pseudonymize),
      items,
    });
  }

  return {
    sourceId,
    entries,
    ...(droppedEntries.length > 0 ? { droppedEntries } : {}),
    rawPayload,
  };
}
