// Feature: jira-evidence-engine, Property 27: Sweep eligibility
// **Validates: Requirements 11.8**
import { describe, it, expect, vi } from 'vitest';
import fc from 'fast-check';

vi.mock('server-only', () => ({}));
vi.mock('@/lib/db/client', () => ({ prisma: {} }));

import { isSweepEligible } from '@/lib/services/extractionJobRunner';

const STATES = ['queued', 'running', 'waiting_rate_limit', 'completed', 'failed', 'cancelled'] as const;
const OPEN = new Set(['queued', 'running', 'waiting_rate_limit']);
const BASE = new Date('2030-06-01T02:00:00.000Z').getTime();

// Offsets in ms from "now"; null models a never-claimed lease or no resume time.
const offsetArb = fc.option(fc.integer({ min: -3_600_000, max: 3_600_000 }), { nil: null });
const jobArb = fc.record({
  state: fc.constantFrom(...STATES),
  lease: offsetArb,
  resume: offsetArb,
});

describe('Property 27: sweep eligibility', () => {
  it('selects exactly non-terminal jobs with an expired or absent lease and a reached resume time', () => {
    fc.assert(
      fc.property(fc.array(jobArb, { maxLength: 40 }), (jobs) => {
        const now = new Date(BASE);
        const at = (o: number | null) => (o === null ? null : new Date(BASE + o));
        for (const j of jobs) {
          const expected =
            OPEN.has(j.state) && (j.lease === null || j.lease < 0) && (j.resume === null || j.resume <= 0);
          expect(
            isSweepEligible({ state: j.state, leaseExpiresAt: at(j.lease), resumeAt: at(j.resume) }, now),
          ).toBe(expected);
        }
      }),
    );
  });

  it('never selects a terminal job, whatever its lease and resume time', () => {
    fc.assert(
      fc.property(
        fc.constantFrom('completed', 'failed', 'cancelled'),
        offsetArb,
        offsetArb,
        (state, lease, resume) => {
          const at = (o: number | null) => (o === null ? null : new Date(BASE + o));
          expect(isSweepEligible({ state, leaseExpiresAt: at(lease), resumeAt: at(resume) }, new Date(BASE))).toBe(
            false,
          );
        },
      ),
    );
  });
});
