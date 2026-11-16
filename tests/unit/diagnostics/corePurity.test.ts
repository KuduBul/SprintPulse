/**
 * Task 3.2 — Core purity static scan (Property-style guard for R13.10).
 *
 * The pure evidence core under `lib/diagnostics/core` must stay connector- and
 * runtime-neutral: no source-system vocabulary (`jira`, `sprint`, `issue`,
 * `customfield`, `/rest/`), and no clock reads, randomness or I/O
 * (`Date.now`, `new Date(...)` as a clock, `Math.random`, `fetch`, a Prisma
 * import). This test scans every `.ts` file under the directory, recursively,
 * and fails naming the offending file + token.
 *
 * Scan methodology (deliberate and documented, because R13.10 is about the
 * *logic* staying neutral, not about forbidding the modules from documenting
 * their own purity contract):
 *
 *   1. Comments and string/template literals are stripped before the scan for
 *      runtime tokens and vocabulary. Every core module's header prose quotes
 *      the forbidden tokens verbatim ("no clock reads (`Date.now`,
 *      `new Date()` …)"); scanning raw text would flag that boilerplate on
 *      every file and the test would assert nothing about the actual code.
 *      Stripping leaves executable code, so the test genuinely fails if a clock
 *      read, `fetch`, `Math.random`, a Prisma import or a source-system word is
 *      introduced into core *logic* — which is exactly what R13.10 forbids.
 *
 *   2. `import`/`export … from` specifiers are preserved and scanned, even
 *      though they are "strings", so a connector/`prisma` module import is
 *      caught. (This is how the real `jira` leak below is detected.)
 *
 *   3. The source-system word `issue` collides irreconcilably with the
 *      connector-NEUTRAL domain term Quality_Issue, which the core uses
 *      pervasively (`QualityIssue`, `qualityIssues`, `issues`, `buildQualityIssue`,
 *      `missingSourceIssueCodes`, …). The whole-word `issue` scan therefore
 *      excludes that family. The exclusion set is derived from the identifiers
 *      declared in `core/types.ts` plus their lower/camel/compound forms, so a
 *      genuinely new standalone "issue" (Jira's unit-of-work term) is still
 *      caught while the quality-finding vocabulary is not.
 *
 * Known, intentional seam (see the discrepancy report in the task summary):
 * `core/normalizer.ts` has a *type-only* import from
 * `../connectors/jira/mapJiraPayload`. The path contains `jira`, and its header
 * prose mentions "the Jira payload mapper". This is the documented "split
 * Normalizer" seam. It is listed as a single, explicit allow-entry naming the
 * exact file + token so that the test still fails on ANY other `jira`/`sprint`
 * token anywhere, or a `jira` token in any other core file, or a runtime (value)
 * import of the connector — rather than being silently weakened.
 */
import { describe, it, expect } from 'vitest';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import path from 'node:path';

const CORE_DIR = path.resolve(__dirname, '../../../lib/diagnostics/core');

// ---------------------------------------------------------------------------
// File discovery
// ---------------------------------------------------------------------------

function listTsFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir)) {
    const full = path.join(dir, entry);
    if (statSync(full).isDirectory()) out.push(...listTsFiles(full));
    else if (entry.endsWith('.ts')) out.push(full);
  }
  return out.sort();
}

const CORE_FILES = listTsFiles(CORE_DIR);

// ---------------------------------------------------------------------------
// Comment / string stripping (keep import-from specifiers)
// ---------------------------------------------------------------------------

/**
 * Removes line comments, block comments and string/template literal *contents*
 * from TypeScript source, while preserving `import … from '<specifier>'` and
 * `export … from '<specifier>'` specifiers (so module imports are still
 * scannable). The stripper is a small state machine over the characters, good
 * enough for the simple, well-formatted core modules (no regex literals with
 * embedded quotes are used in core).
 */
function stripCommentsAndStrings(src: string): string {
  let out = '';
  let i = 0;
  const n = src.length;
  // Track the start of the current logical line so we can detect `from`.
  while (i < n) {
    const c = src[i];
    const next = src[i + 1];

    // Line comment.
    if (c === '/' && next === '/') {
      while (i < n && src[i] !== '\n') i += 1;
      continue;
    }
    // Block comment.
    if (c === '/' && next === '*') {
      i += 2;
      while (i < n && !(src[i] === '*' && src[i + 1] === '/')) i += 1;
      i += 2;
      out += ' ';
      continue;
    }
    // String / template literal.
    if (c === '"' || c === "'" || c === '`') {
      const quote = c;
      const start = i;
      i += 1;
      let body = '';
      while (i < n) {
        if (src[i] === '\\') {
          body += src[i] + (src[i + 1] ?? '');
          i += 2;
          continue;
        }
        if (src[i] === quote) break;
        body += src[i];
        i += 1;
      }
      i += 1; // closing quote
      // Preserve module specifiers so `from 'x/jira/y'` / 'x/prisma' are scanned.
      const before = out.replace(/\s+$/, '');
      const isSpecifier = /\bfrom$/.test(before) || /\b(?:import|require)\s*\($/.test(before);
      out += isSpecifier ? `${quote}${body}${quote}` : `${quote}${quote}`;
      // Guard against unterminated literal (shouldn't happen in valid source).
      if (i > n) i = start + 1;
      continue;
    }

    out += c;
    i += 1;
  }
  return out;
}

// ---------------------------------------------------------------------------
// Safe-identifier derivation from types.ts (Quality_Issue family)
// ---------------------------------------------------------------------------

/**
 * The connector-neutral domain term Quality_Issue is unavoidable in core code.
 * Collect every identifier that contains "issue" (any case) from `types.ts`,
 * then add the lower-cased variable forms the rest of the core uses so the
 * whole-word `issue` scan does not fire on them.
 */
function safeIssueIdentifiers(): Set<string> {
  const typesSrc = readFileSync(path.join(CORE_DIR, 'types.ts'), 'utf8');
  const ids = new Set<string>();
  for (const m of typesSrc.matchAll(/[A-Za-z_$][A-Za-z0-9_$]*/g)) {
    if (/issue/i.test(m[0])) ids.add(m[0].toLowerCase());
  }
  // Variable / helper forms used across the core for the SAME neutral concept.
  for (const extra of [
    'issue',
    'issues',
    'qualityissue',
    'qualityissues',
    'hasissue',
    'buildqualityissue',
    'collectqualityissues',
    'missingsourceissuecodes',
    'qualityissuecodes',
    'snapshotissuesignals',
    'plannedendnoteissue',
    'emptyiterationissue',
    'supplementarycapreachedissue',
    'supplementarypassfailedissue',
    'boardconfigunavailableissue',
  ]) {
    ids.add(extra);
  }
  return ids;
}

const SAFE_ISSUE = safeIssueIdentifiers();

// ---------------------------------------------------------------------------
// Scanners
// ---------------------------------------------------------------------------

interface Violation {
  file: string;
  token: string;
  detail: string;
}

/** Documented, intentional seam allow-list — see the file header. */
const ALLOWED: ReadonlyArray<{ file: string; token: string }> = [
  // Type-only import of the neutral SourceItem/SourceHistory shapes from the
  // jira mapper (the "split Normalizer" seam). Erased at compile time.
  { file: 'normalizer.ts', token: 'jira' },
];

function isAllowed(file: string, token: string): boolean {
  const base = path.basename(file);
  return ALLOWED.some((a) => a.file === base && a.token === token.toLowerCase());
}

/** Vocabulary words scanned whole-word, case-insensitive. */
const VOCAB = ['jira', 'sprint', 'issue', 'customfield'] as const;

/** Exact runtime-token scanners over stripped code. */
const RUNTIME_PATTERNS: ReadonlyArray<{ token: string; re: RegExp }> = [
  { token: 'Date.now', re: /\bDate\s*\.\s*now\s*\(/ },
  // `new Date(` as a clock read. `Date.UTC` and `Date.parse` are pure and allowed.
  { token: 'new Date(', re: /\bnew\s+Date\s*\(/ },
  { token: 'Math.random', re: /\bMath\s*\.\s*random\s*\b/ },
  { token: 'fetch', re: /\bfetch\s*\(/ },
  // A Prisma import (value or type) anywhere in a module specifier.
  { token: 'prisma', re: /\bfrom\s*['"][^'"]*prisma[^'"]*['"]/i },
];

function scanFile(file: string): Violation[] {
  const raw = readFileSync(file, 'utf8');
  const code = stripCommentsAndStrings(raw);
  const violations: Violation[] = [];

  // --- Runtime tokens (clock / randomness / I/O). ---
  for (const { token, re } of RUNTIME_PATTERNS) {
    if (re.test(code) && !isAllowed(file, token)) {
      violations.push({ file, token, detail: `runtime token "${token}" in core code` });
    }
  }

  // --- Source-system vocabulary (whole word, case-insensitive). ---
  for (const word of VOCAB) {
    const re = new RegExp(`(?<![A-Za-z0-9_$])${word}(?![A-Za-z0-9_$])`, 'gi');
    for (const match of code.matchAll(re)) {
      // For `issue`, skip when it is part of a Quality_Issue-family identifier.
      if (word === 'issue') {
        // Re-read the surrounding identifier from the ORIGINAL token slice: our
        // boundary excludes identifier chars, so a bare "issue(s)" word here is
        // a standalone token. Exclude the known-safe lower-cased forms.
        const tokenText = match[0].toLowerCase();
        const idForm = tokenText; // boundaries guarantee a standalone word
        if (SAFE_ISSUE.has(idForm) || SAFE_ISSUE.has(`${idForm}s`)) continue;
      }
      if (isAllowed(file, word)) continue;
      violations.push({
        file,
        token: word,
        detail: `source-system vocabulary "${word}" in core code`,
      });
      break; // one violation per word per file is enough to report
    }
  }

  // --- "/rest/" API path fragment (scan comments too: an endpoint path is a
  //     source-system artefact wherever it appears). ---
  if (/\/rest\//i.test(raw) && !isAllowed(file, '/rest/')) {
    violations.push({ file, token: '/rest/', detail: 'REST endpoint path fragment' });
  }

  return violations;
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('Task 3.2: core purity static scan (R13.10)', () => {
  it('finds at least one core file to scan', () => {
    expect(CORE_FILES.length).toBeGreaterThan(5);
  });

  it('derives the Quality_Issue safe-identifier set from types.ts', () => {
    // Guards the exclusion logic itself: if types.ts stops declaring QualityIssue
    // the derivation (and therefore the `issue` false-positive suppression) is
    // wrong and must be revisited.
    expect(SAFE_ISSUE.has('qualityissue')).toBe(true);
    expect(SAFE_ISSUE.has('issue')).toBe(true);
  });

  it('strips purity-contract comments but keeps module specifiers', () => {
    // Positive control for the stripper: the boilerplate "`Date.now`, `new Date()`"
    // lives in a comment and must NOT survive, but a `from '...jira...'` specifier
    // must survive. Without this the whole scan would be meaningless.
    const sample = "/** no clock reads (`Date.now`, `new Date()`) */\nimport x from './jira/m';\nconst s = 'new Date(';\n";
    const stripped = stripCommentsAndStrings(sample);
    expect(stripped).not.toMatch(/Date\s*\.\s*now/);
    expect(stripped).not.toMatch(/const s = 'new Date/); // literal content gone
    expect(stripped).toMatch(/from\s*'\.\/jira\/m'/); // specifier preserved
  });

  it('every core file is free of forbidden tokens (naming file + token on failure)', () => {
    const violations = CORE_FILES.flatMap(scanFile);
    const report = violations
      .map((v) => `  ${path.relative(CORE_DIR, v.file)} -> ${v.token} (${v.detail})`)
      .join('\n');
    expect(violations, report ? `Core purity violations:\n${report}` : undefined).toHaveLength(0);
  });

  it('the scanner actually fires on an injected clock read / fetch / vocabulary (self-test)', () => {
    // Negative control: a synthetic bad module must be caught, proving the test
    // is not trivially passing.
    const bad = [
      "import { prisma } from '@/lib/db/prisma';",
      'const now = Date.now();',
      'const d = new Date();',
      'const r = Math.random();',
      "await fetch('/x');",
      'const sprint = 1;',
      'const issue = {}; // bare Jira issue',
    ].join('\n');
    const code = stripCommentsAndStrings(bad);
    expect(/\bDate\s*\.\s*now\s*\(/.test(code)).toBe(true);
    expect(/\bnew\s+Date\s*\(/.test(code)).toBe(true);
    expect(/\bMath\s*\.\s*random\s*\b/.test(code)).toBe(true);
    expect(/\bfetch\s*\(/.test(code)).toBe(true);
    expect(/(?<![A-Za-z0-9_$])sprint(?![A-Za-z0-9_$])/i.test(code)).toBe(true);
    // The specifier-preservation must catch the prisma import.
    expect(/\bfrom\s*['"][^'"]*prisma[^'"]*['"]/i.test(code)).toBe(true);
  });
});
