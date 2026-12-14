import { describe, it, expect, vi, beforeEach } from 'vitest';
import * as fc from 'fast-check';

/**
 * Feature: shoprite-x-polling-app
 * Property 13: Anonymisation removes every reference to the submitter
 *
 * For any set of responses with participant names, when anonymisation is enabled,
 * the results SHALL carry NO per-person reference at all: no real name and no
 * "Participant N" style label, neither on options nor on custom responses.
 * (Owner decision: anonymised details behave like the COUNTS stage with regard to
 * people. This supersedes the earlier "Participant N" labels of Req 5.5 / 7.5.)
 *
 * **Validates: Requirements 5.5, 7.5**
 */

// ─── Mock Store ──────────────────────────────────────────────────────────────

interface MockResponse {
  id: string;
  pollId: string;
  questionId: string;
  participantName: string;
  sessionToken: string;
  selectedOption: string;
  customText: string | null;
  isTest: boolean;
  createdAt: Date;
  updatedAt: Date;
}

interface MockQuestion {
  id: string;
  pollId: string;
  text: string;
  options: string[];
  allowCustom: boolean;
  position: null;
  displayOrder: number;
  createdAt: Date;
  updatedAt: Date;
}

interface MockStore {
  questions: MockQuestion[];
  responses: MockResponse[];
}

let store: MockStore;

function createMockStore(): MockStore {
  return {
    questions: [],
    responses: [],
  };
}

// ─── Mock Prisma Client ──────────────────────────────────────────────────────

vi.mock('@/lib/db/client', () => {
  return {
    prisma: {
      $transaction: vi.fn(async (fn: any) => {
        return fn({
          poll: { findUniqueOrThrow: vi.fn() },
          response: { findFirst: vi.fn(), createMany: vi.fn() },
          auditLog: { create: vi.fn() },
        });
      }),
      question: {
        findMany: vi.fn(({ where, orderBy }: any) => {
          return store.questions
            .filter((q) => q.pollId === where.pollId)
            .sort((a, b) => a.displayOrder - b.displayOrder);
        }),
      },
      response: {
        findMany: vi.fn(({ where }: any) => {
          return store.responses.filter((r) => {
            let match = r.pollId === where.pollId;
            if (where.isTest !== undefined) {
              match = match && r.isTest === where.isTest;
            }
            return match;
          });
        }),
        deleteMany: vi.fn(({ where }: any) => {
          const before = store.responses.length;
          store.responses = store.responses.filter((r) => {
            if (r.pollId !== where.pollId) return true;
            if (where.isTest !== undefined && r.isTest !== where.isTest) return true;
            return false;
          });
          return { count: before - store.responses.length };
        }),
        findFirst: vi.fn(),
      },
    },
  };
});

// Mock the audit logger
vi.mock('@/lib/services/auditLogger', () => ({
  auditLogger: {
    log: vi.fn(async () => {}),
  },
  createAuditLogger: vi.fn(() => ({
    log: vi.fn(async () => {}),
  })),
}));

// Mock the sanitise utility (pass-through for these tests)
vi.mock('@/lib/utils', () => ({
  sanitise: vi.fn((text: string) => text),
}));

// Import after mocks are set up
import { createResponseService } from '@/lib/services/responseService';

// ─── Arbitraries ─────────────────────────────────────────────────────────────

const pollIdArb = fc.uuid();
const questionIdArb = fc.uuid();
const sessionTokenArb = fc.uuid();

/**
 * Generates a participant name that is non-empty, distinct, and does NOT match
 * the "Participant N" pattern (to avoid false positives in assertions).
 */
const participantNameArb = fc
  .string({ minLength: 3, maxLength: 30 })
  .filter((s) => s.trim().length >= 3 && !/^Participant \d+$/.test(s.trim()));

/** Generates a list of predefined options (2–6 items) */
const optionsArb = fc
  .array(fc.string({ minLength: 1, maxLength: 30 }), { minLength: 2, maxLength: 6 })
  .filter((opts) => new Set(opts).size === opts.length);

/** Generates a free-text string (non-empty) */
const freeTextArb = fc.string({ minLength: 1, maxLength: 200 });

// ─── Property 13: Anonymisation removes every reference to the submitter ─────

const optionsAndCustomArb = fc.record({
  pollId: pollIdArb,
  questionIds: fc.uniqueArray(questionIdArb, { minLength: 1, maxLength: 4 }),
  options: optionsArb,
  participants: fc.array(
    fc.record({ name: participantNameArb, text: freeTextArb, sessionToken: sessionTokenArb }),
    { minLength: 2, maxLength: 12 },
  ),
});

function seed(input: {
  pollId: string;
  questionIds: string[];
  options: string[];
  participants: { name: string; text: string; sessionToken: string }[];
}) {
  const seenTokens = new Set<string>();
  const unique = input.participants
    .filter((p) => (seenTokens.has(p.sessionToken) ? false : (seenTokens.add(p.sessionToken), true)))
    // Unique custom text per participant so set comparisons below are exact.
    .map((p) => ({ ...p, text: `${p.sessionToken}::${p.text}` }));
  store = createMockStore();
  input.questionIds.forEach((id, qi) =>
    store.questions.push({
      id,
      pollId: input.pollId,
      text: `Question ${qi + 1}`,
      options: input.options,
      allowCustom: true,
      position: null,
      displayOrder: qi,
      createdAt: new Date(),
      updatedAt: new Date(),
    }),
  );
  for (const p of unique) {
    input.questionIds.forEach((questionId, qi) =>
      store.responses.push({
        id: crypto.randomUUID(),
        pollId: input.pollId,
        questionId,
        participantName: p.name,
        sessionToken: p.sessionToken,
        selectedOption: input.options[qi % input.options.length],
        customText: p.text,
        isTest: false,
        createdAt: new Date(),
        updatedAt: new Date(),
      }),
    );
  }
  return unique;
}

describe('Property 13: Anonymisation removes every reference to the submitter', () => {
  beforeEach(() => {
    store = createMockStore();
    vi.clearAllMocks();
  });

  it('when anonymised, no option lists participants and no custom response carries a label', async () => {
    await fc.assert(
      fc.asyncProperty(optionsAndCustomArb, async (input) => {
        const unique = seed(input);
        fc.pre(unique.length >= 2);
        const results = await createResponseService().getResults(input.pollId, {
          includeTest: false,
          revealStage: 'DETAILS',
          anonymise: true,
        });
        for (const q of results.questions) {
          for (const opt of q.options) {
            expect('participants' in opt && opt.participants !== undefined).toBe(false);
          }
          for (const cr of q.customResponses) {
            expect('participantLabel' in cr && cr.participantLabel !== undefined).toBe(false);
          }
        }
      }),
      { numRuns: 100 },
    );
  });

  it('still returns every custom text exactly once, in an order that does not follow submission order', async () => {
    await fc.assert(
      fc.asyncProperty(optionsAndCustomArb, async (input) => {
        const unique = seed(input);
        fc.pre(unique.length >= 2);
        const results = await createResponseService().getResults(input.pollId, {
          includeTest: false,
          revealStage: 'DETAILS',
          anonymise: true,
        });
        const expected = unique.map((p) => p.text);
        for (const q of results.questions) {
          const texts = q.customResponses.map((cr) => cr.text);
          expect([...texts].sort()).toEqual([...expected].sort());
          // Sorted by text, whatever the submission order was.
          expect(texts).toEqual([...texts].sort((a, b) => a.localeCompare(b)));
        }
      }),
      { numRuns: 100 },
    );
  });

  it('when NOT anonymised, real names are still returned (control)', async () => {
    await fc.assert(
      fc.asyncProperty(optionsAndCustomArb, async (input) => {
        const unique = seed(input);
        fc.pre(unique.length >= 2);
        const results = await createResponseService().getResults(input.pollId, {
          includeTest: false,
          revealStage: 'DETAILS',
          anonymise: false,
        });
        const names = new Set(unique.map((p) => p.name));
        for (const q of results.questions) {
          for (const cr of q.customResponses) expect(names.has(cr.participantLabel as string)).toBe(true);
        }
      }),
      { numRuns: 50 },
    );
  });
});
