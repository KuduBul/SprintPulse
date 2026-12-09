import { z } from 'zod';
import { SIGNAL_CATEGORIES, TICKET_KEY_PATTERN } from '@/lib/diagnostics/signals/categories';

/**
 * Request body for "Start retro from these signals" (flow-experiment-support R22).
 *
 * DATA POLICY: the Discussion signals CSV is held in the browser only. This
 * schema is the server-side allow-list for what may leave it: validated ticket
 * keys, category names from the FIXED list, the Iteration id and the Sprint
 * display name SprintPulse already holds. Every object is strict, so any other
 * field (observation, question, evidence, data gap, raw category text, file
 * name, ...) is rejected with a 400 and nothing is written.
 */

export const MAX_RETRO_CATEGORIES = SIGNAL_CATEGORIES.length; // 15
export const MAX_RETRO_TICKET_KEYS = 500;
const MAX_KEY_LENGTH = 50;

const ticketKey = z
  .string()
  .max(MAX_KEY_LENGTH)
  .regex(TICKET_KEY_PATTERN, 'Not a valid ticket key');

/** Only the fixed category names; anything else must have been mapped to "Other" by the client. */
const categoryName = z.enum(SIGNAL_CATEGORIES);

const categoryEntry = z.strictObject({
  category: categoryName,
  ticketKeys: z.array(ticketKey).min(1).max(MAX_RETRO_TICKET_KEYS),
});

/** Display name only; control characters are refused. */
// eslint-disable-next-line no-control-regex
const NO_CONTROL_CHARS = /^[^\u0000-\u001f\u007f]*$/;
const sprintName = z.string().trim().min(1).max(100).regex(NO_CONTROL_CHARS, 'Invalid characters');

export const discussionRetroBodySchema = z
  .strictObject({
    iterationId: z
      .string()
      .min(1)
      .max(255)
      .regex(/^[A-Za-z0-9_.:-]+$/, 'Invalid Iteration id'),
    sprintName,
    categories: z.array(categoryEntry).min(1).max(MAX_RETRO_CATEGORIES),
  })
  .superRefine((value, ctx) => {
    const seen = new Set<string>();
    let total = 0;
    for (const [index, entry] of value.categories.entries()) {
      if (seen.has(entry.category)) {
        ctx.addIssue({ code: 'custom', path: ['categories', index, 'category'], message: 'Duplicate category' });
      }
      seen.add(entry.category);
      total += entry.ticketKeys.length;
    }
    if (total > MAX_RETRO_TICKET_KEYS) {
      ctx.addIssue({
        code: 'custom',
        path: ['categories'],
        message: `At most ${MAX_RETRO_TICKET_KEYS} ticket keys in total`,
      });
    }
  })
  .transform((value) => ({
    iterationId: value.iterationId,
    sprintName: value.sprintName,
    // Fixed category order, keys de-duplicated within each category.
    categories: SIGNAL_CATEGORIES.flatMap((category) => {
      const entry = value.categories.find((c) => c.category === category);
      return entry ? [{ category, ticketKeys: [...new Set(entry.ticketKeys)] }] : [];
    }),
  }));

export type DiscussionRetroBody = z.output<typeof discussionRetroBodySchema>;
