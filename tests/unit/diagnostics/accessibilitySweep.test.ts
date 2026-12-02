/**
 * Accessibility sweep over every diagnostics screen (task 29.1; R29.6, R29.9,
 * R4.3). Synthetic data only.
 *
 * Covers app/admin/diagnostics/** and components/diagnostics/** (including the
 * experiment and mapping screens). Two parts:
 *  - contrast: every text and background pair in diagnostics.css resolves to
 *    the design tokens and meets WCAG AA (4.5:1 text, 3:1 control boundary);
 *  - source rules that catch the usual keyboard and screen reader mistakes.
 * This does not replace a manual pass with assistive technologies.
 */
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { describe, it, expect } from 'vitest';

const ROOT = join(__dirname, '..', '..', '..');
const globals = readFileSync(join(ROOT, 'app', 'globals.css'), 'utf8');
const css = readFileSync(join(ROOT, 'components', 'diagnostics', 'diagnostics.css'), 'utf8');

// ---------------------------------------------------------------------------
// Contrast
// ---------------------------------------------------------------------------

const tokens = new Map<string, string>();
for (const m of globals.matchAll(/--([a-z0-9-]+):\s*([^;]+);/g)) {
  tokens.set(m[1]!, m[2]!.trim().replace(/\s*\/\*.*$/, ''));
}

function resolve(value: string, depth = 0): string {
  const v = value.trim();
  const ref = v.match(/^var\(--([a-z0-9-]+)\)$/);
  if (ref && depth < 10) return resolve(tokens.get(ref[1]!) ?? '', depth + 1);
  return v;
}

function luminance(hex: string): number {
  const h = hex.replace('#', '');
  const channels = [0, 2, 4].map((i) => parseInt(h.slice(i, i + 2), 16) / 255);
  const [r, g, b] = channels.map((c) => (c <= 0.03928 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4))) as [number, number, number];
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

function ratio(a: string, b: string): number {
  const [x, y] = [luminance(a), luminance(b)];
  return (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05);
}

interface Rule {
  selector: string;
  body: string;
}
function rules(): Rule[] {
  const out: Rule[] = [];
  for (const m of css.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
    const selector = m[1]!.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\s+/g, ' ').trim();
    out.push({ selector, body: m[2]! });
  }
  return out;
}

describe('contrast (tokens resolved from app/globals.css)', () => {
  const pairs = rules().flatMap(({ selector, body }) => {
    if (/gradient/.test(body)) return [];
    const color = body.match(/(?:^|[;\s])color:\s*(var\([^)]*\)|#[0-9a-f]{6})/i);
    const background = body.match(/background(?:-color)?:\s*(var\([^)]*\)|#[0-9a-f]{6})/i);
    const fg = color ? resolve(color[1]!) : null;
    // A rule without its own background sits on the white page surface.
    const bg = background ? resolve(background[1]!) : '#ffffff';
    return fg && /^#[0-9a-f]{6}$/i.test(fg) && /^#[0-9a-f]{6}$/i.test(bg) ? [{ selector, fg, bg }] : [];
  });

  it('finds a meaningful number of text pairs to check', () => {
    expect(pairs.length).toBeGreaterThan(40);
  });

  it.each(pairs.map((p) => [p.selector, p] as const))('%s: text is at least 4.5:1', (_selector, p) => {
    expect(ratio(p.fg, p.bg)).toBeGreaterThanOrEqual(4.5);
  });

  it('white text on both ends of the primary button gradient is at least 4.5:1', () => {
    const text = resolve('var(--color-text-on-primary)');
    for (const stop of ['--color-primary-700', '--color-primary-800', '--color-primary-900']) {
      expect(ratio(text, resolve(`var(${stop})`))).toBeGreaterThanOrEqual(4.5);
    }
  });

  it('form control and button boundaries are at least 3:1 against the page', () => {
    const controls = rules().filter(({ selector }) =>
      /^\.diag-(input|select|textarea|btn)$/.test(selector.split(',')[0]!.trim()),
    );
    expect(controls.length).toBeGreaterThanOrEqual(4);
    for (const { selector, body } of controls) {
      const border = body.match(/border:\s*1px solid\s*(var\([^)]*\)|#[0-9a-f]{6})/i);
      expect(border, `${selector} has a border`).not.toBeNull();
      expect(ratio(resolve(border![1]!), '#ffffff'), selector).toBeGreaterThanOrEqual(3);
    }
  });

  it('the focus ring is at least 3:1 against the page', () => {
    expect(ratio(resolve('var(--color-border-focus)'), '#ffffff')).toBeGreaterThanOrEqual(3);
  });

  it('uses design tokens for colour, apart from the dialog backdrop', () => {
    const hardCoded = [...css.matchAll(/(#[0-9a-fA-F]{3,8}\b|rgba?\([^)]*\))/g)].map((m) => m[1]);
    expect(hardCoded).toEqual(['rgba(0, 0, 0, 0.5)']);
  });
});

// ---------------------------------------------------------------------------
// Source rules
// ---------------------------------------------------------------------------

function walk(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const full = join(dir, name);
    return statSync(full).isDirectory() ? walk(full) : /\.tsx$/.test(name) ? [full] : [];
  });
}

const FILES = [...walk(join(ROOT, 'components', 'diagnostics')), ...walk(join(ROOT, 'app', 'admin', 'diagnostics'))];

/** Opening tags named `tag`, up to their closing `>` (arrow functions inside attributes allowed). */
function openingTags(source: string, tag: string): string[] {
  const code = source.replace(/\{\/\*[\s\S]*?\*\/\}/g, '').replace(/\/\*[\s\S]*?\*\//g, '');
  return [...code.matchAll(new RegExp(`<${tag}\\b(?:=>|[^>])*>`, 'g'))].map((m) => m[0]);
}

const rel = (file: string) => relative(ROOT, file);

describe('source rules across every diagnostics screen', () => {
  it('covers the base, mapping and experiment screens and the route pages', () => {
    const names = FILES.map(rel);
    for (const expected of [
      'components/diagnostics/ConnectionsList.tsx',
      'components/diagnostics/SnapshotDetail.tsx',
      'components/diagnostics/mapping/ThresholdsEditor.tsx',
      'components/diagnostics/experiments/ComparisonView.tsx',
      'app/admin/diagnostics/layout.tsx',
    ]) {
      expect(names).toContain(expected);
    }
  });

  it.each(FILES.map((f) => [rel(f), f] as const))('%s', (_name, file) => {
    const source = readFileSync(file, 'utf8');
    const problems: string[] = [];

    // Click handlers belong on controls, so Tab and Enter or Space reach them.
    for (const tag of ['div', 'span', 'li', 'p', 'td', 'tr', 'section', 'article', 'h2', 'h3']) {
      for (const t of openingTags(source, tag)) {
        if (/\bonClick=/.test(t)) problems.push(`onClick on <${tag}>`);
      }
    }
    for (const t of openingTags(source, 'button')) {
      if (!/\btype=/.test(t)) problems.push('button without a type');
    }
    for (const t of openingTags(source, 'a')) {
      if (/target="_blank"/.test(t) && !/rel="noopener noreferrer"/.test(t)) problems.push('_blank link without rel');
    }
    for (const t of openingTags(source, 'img')) {
      if (!/\balt=/.test(t)) problems.push('img without alt');
    }
    for (const tag of ['input', 'select', 'textarea']) {
      for (const t of openingTags(source, tag)) {
        if (/type="(hidden)"/.test(t)) continue;
        // A label wrapped around the control names it; otherwise it needs an id or aria name.
        const wrapped = source.slice(Math.max(0, source.indexOf(t) - 220), source.indexOf(t)).includes('<label');
        if (!wrapped && !/\b(id|aria-label|aria-labelledby)=/.test(t)) problems.push(`<${tag}> without a label hook`);
      }
    }
    if (/tabIndex=\{?[1-9]/.test(source)) problems.push('positive tabIndex');
    if (/dangerouslySetInnerHTML/.test(source)) problems.push('dangerouslySetInnerHTML');
    if (/style=\{\{[^}]*\bcolor\b/.test(source)) problems.push('inline colour');

    // A table needs a caption or a name.
    const tables = openingTags(source, 'table');
    if (tables.length > 0 && !/<caption\b/.test(source)) {
      for (const t of tables) if (!/aria-label(ledby)?=/.test(t)) problems.push('table without a caption or name');
    }

    // A scrollable region that takes focus must be named.
    for (const t of openingTags(source, 'div')) {
      if (/tabIndex=\{0\}/.test(t) && !/aria-label(ledby)?=/.test(t)) problems.push('focusable region without a name');
    }

    expect(problems).toEqual([]);
  });

  it('keeps a text word beside every colour-coded label class', () => {
    // Colour modifiers exist only on classes whose element also renders its value as text.
    const labelSource = ['labels.tsx', 'connectionLabels.tsx']
      .map((f) => readFileSync(join(ROOT, 'components', 'diagnostics', f), 'utf8'))
      .join('\n');
    expect(labelSource).toMatch(/diag-label__value/);
    expect(labelSource).not.toMatch(/aria-hidden="true"[^>]*>\s*\{[^}]*(status|level|confidence)/i);
  });
});
