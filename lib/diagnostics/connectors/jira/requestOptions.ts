/**
 * Derives which optional item data the Jira adapter requests, from the frozen
 * Team_Configuration of a job. Pure: no I/O, no clock.
 *
 * Rules (design "Jira_Adapter changes"):
 *   - `labels`, `components`, `priority` are requested only when
 *     `demandClassification` is non-empty OR the blocker source is `label_prefix`.
 *   - `issuelinks` is requested when clone detection applies or
 *     `excludeClonedItems` is true. The configuration has no switch that turns
 *     clone detection off (`cloneWarning` only tunes thresholds), and R12.1
 *     makes detection default-on, so links are ALWAYS requested.
 *   - the resolved blocker category field ID is requested in the changelog only
 *     when the source is a `field` and exactly one field resolved.
 */
import type { RequestOptions } from '../port';
import type { TeamConfiguration } from '../../core/types';

type RequestConfig = Pick<
  TeamConfiguration,
  'demandClassification' | 'blockerCategory' | 'excludeClonedItems'
>;

export function deriveRequestOptions(
  config: Partial<RequestConfig>,
  resolvedCategoryFieldId: string | null | undefined,
): RequestOptions {
  const needsClassification =
    (config.demandClassification?.length ?? 0) > 0 ||
    config.blockerCategory?.source.kind === 'label_prefix';
  const categoryFieldId =
    config.blockerCategory?.source.kind === 'field' ? (resolvedCategoryFieldId ?? null) : null;

  return {
    labels: needsClassification,
    components: needsClassification,
    priority: needsClassification,
    links: true,
    blockerCategoryFieldId: categoryFieldId,
    blockerCategoryFieldConfigured: config.blockerCategory?.source.kind === 'field',
  };
}

/**
 * Logical names of the optional fields actually requested, sorted. Recorded on
 * `ExtractionJob.requestedFields` so a restage can tell what was retrieved.
 */
export function requestedFieldNames(options: RequestOptions): string[] {
  const names: string[] = [];
  if (options.labels) names.push('labels');
  if (options.components) names.push('components');
  if (options.priority) names.push('priority');
  if (options.links) names.push('issuelinks');
  if (options.blockerCategoryFieldId) names.push('blocker_category');
  return names.sort();
}

/** The exact category field name to resolve, or undefined when the source is not a field. */
export function blockerCategoryFieldNameOf(
  config: Partial<Pick<TeamConfiguration, 'blockerCategory'>>,
): string | undefined {
  const source = config.blockerCategory?.source;
  return source?.kind === 'field' ? source.fieldName : undefined;
}
