/**
 * Help sections for flag-gated features sit between HTML comment markers:
 *   <!-- experiments:start --> ... <!-- experiments:end -->
 * When the feature is off the whole block is removed, so no trace of it appears
 * in the help (Requirement 1.3). When on, only the markers are removed.
 */
export function applyGatedSections(markdown: string, name: string, enabled: boolean): string {
  const pattern = new RegExp(`<!-- ${name}:start -->\\r?\\n?([\\s\\S]*?)<!-- ${name}:end -->\\r?\\n?`, 'g');
  return markdown.replace(pattern, (_match, body: string) => (enabled ? body : ''));
}
