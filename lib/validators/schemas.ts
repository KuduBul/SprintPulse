import { MAX_LANES } from '@/lib/utils/retroLanes';
import { z } from 'zod';

/**
 * Position schema for canvas-placed questions.
 * All values are percentages (0–100) relative to canvas dimensions.
 */
export const PositionSchema = z.object({
  x: z.number().min(0).max(100),
  y: z.number().min(0).max(100),
  width: z.number().min(0).max(100),
  height: z.number().min(0).max(100),
});

/**
 * Schema for creating a new team.
 */
export const CreateTeamSchema = z.object({
  name: z.string().min(1).max(100),
});

/**
 * Schema for updating an existing team.
 */
export const UpdateTeamSchema = z.object({
  name: z.string().min(1).max(100),
});

/**
 * Schema for validating a team PIN.
 */
export const ValidatePinSchema = z.object({
  pin: z.string().min(4).max(6),
});

/**
 * Schema for creating a new poll.
 * Title: 1–200 chars (required), Description: 0–1000 chars (optional).
 * teamId: optional UUID for team assignment.
 * tokenExpiresAt: optional datetime for access token expiry.
 * type: "pulse" (default) or "retro" — determines which engine handles the activity.
 */
export const CreatePollSchema = z.object({
  title: z.string().min(1).max(200),
  description: z.string().max(1000).optional(),
  teamId: z.string().uuid().optional(),
  tokenExpiresAt: z.string().datetime().nullable().optional(),
  type: z.enum(['pulse', 'retro']).optional(),
  /** Retro-specific fields (required when type is "retro"). */
  template: z.enum(['start_stop_continue', '4ls', 'mad_sad_glad', 'custom']).optional(),
  lanes: z.array(z.string().min(1).max(100)).min(1).max(MAX_LANES).optional(),
  votesPerUser: z.number().int().positive().optional(),
});

/**
 * Schema for updating an existing poll.
 * All fields optional; title must be 1–200 chars if provided.
 */
export const UpdatePollSchema = z.object({
  title: z.string().min(1).max(200).optional(),
  description: z.string().max(1000).optional(),
  backgroundImageUrl: z.string().url().optional(),
  teamId: z.string().uuid().nullable().optional(),
  tokenExpiresAt: z.string().datetime().nullable().optional(),
});

/**
 * Schema for validating an access token path parameter.
 * Token must be 32–64 characters (base64url encoded).
 */
export const AccessTokenParamSchema = z.object({
  token: z.string().min(32).max(64),
});

/**
 * Schema for creating a new question within a poll.
 * Text: 1–500 chars, Options: 2–10 items, each non-empty.
 */
export const CreateQuestionSchema = z.object({
  text: z.string().min(1).max(500),
  options: z.array(z.string().min(1)).min(2).max(10),
  allowCustom: z.boolean().default(false),
  position: PositionSchema.nullable().default(null),
  displayOrder: z.number().int().min(0),
});

/**
 * Schema for updating an existing question.
 * All fields optional; constraints enforced when provided.
 */
export const UpdateQuestionSchema = z.object({
  text: z.string().min(1).max(500).optional(),
  options: z.array(z.string().min(1)).min(2).max(10).optional(),
  allowCustom: z.boolean().optional(),
  position: PositionSchema.nullable().optional(),
  displayOrder: z.number().int().min(0).optional(),
});

/**
 * Schema for a single answer within a response submission.
 */
export const AnswerSchema = z.object({
  questionId: z.string().uuid(),
  selectedOption: z.string().min(1),
  customText: z.string().max(2000).optional(),
});

/**
 * Schema for submitting responses to a poll.
 * Participant name: 2–50 chars, session token: UUID, answers: 1+ items.
 */
export const SubmitResponsesSchema = z.object({
  participantName: z.string().min(2).max(50),
  sessionToken: z.string().uuid(),
  answers: z.array(AnswerSchema).min(1),
  isTest: z.boolean().default(false),
});

/**
 * Schema for facilitator state updates (partial).
 * All fields optional for PATCH-style updates.
 */
export const FacilitatorStateSchema = z.object({
  votingOpen: z.boolean().optional(),
  liveResults: z.boolean().optional(),
  anonymise: z.boolean().optional(),
  revealStage: z.enum(['HIDDEN', 'COUNTS', 'DETAILS']).optional(),
});

/**
 * Schema for adding a retro card (POST /api/retro/[boardId]/cards).
 */
export const AddRetroCardSchema = z.object({
  laneId: z.string().uuid(),
  authorToken: z.string().min(1),
  authorName: z.string().min(1).max(50),
  text: z.string().min(1).max(2000),
});

/**
 * Schema for editing a retro card (PATCH /api/retro/[boardId]/cards/[cardId]).
 */
export const EditRetroCardSchema = z.object({
  authorToken: z.string().min(1),
  text: z.string().min(1).max(2000),
});

/**
 * Schema for deleting a retro card body (DELETE /api/retro/[boardId]/cards/[cardId]).
 */
export const DeleteRetroCardSchema = z.object({
  authorToken: z.string().min(1),
});

/**
 * Schema for casting/removing a retro vote (POST/DELETE /api/retro/[boardId]/votes).
 */
export const RetroVoteSchema = z.object({
  cardId: z.string().uuid(),
  voterToken: z.string().min(1),
});

/**
 * Schema for advancing the retro board phase (POST /api/retro/[boardId]/phase).
 */
export const RetroPhaseSchema = z.object({
  phase: z.enum(['gather', 'vote', 'closed']),
});

/**
 * Schema for the viewer context query params on GET /api/retro/[boardId].
 */
export const RetroBoardQuerySchema = z.object({
  role: z.enum(['facilitator', 'participant']).default('participant'),
  participantToken: z.string().optional(),
});

// Inferred TypeScript types
export type Position = z.infer<typeof PositionSchema>;
export type CreateTeamInput = z.infer<typeof CreateTeamSchema>;
export type UpdateTeamInput = z.infer<typeof UpdateTeamSchema>;
export type ValidatePinInput = z.infer<typeof ValidatePinSchema>;
export type CreatePollInput = z.infer<typeof CreatePollSchema>;
export type UpdatePollInput = z.infer<typeof UpdatePollSchema>;
export type AccessTokenParam = z.infer<typeof AccessTokenParamSchema>;
export type CreateQuestionInput = z.infer<typeof CreateQuestionSchema>;
export type UpdateQuestionInput = z.infer<typeof UpdateQuestionSchema>;
export type Answer = z.infer<typeof AnswerSchema>;
export type SubmitResponsesInput = z.infer<typeof SubmitResponsesSchema>;
export type FacilitatorState = z.infer<typeof FacilitatorStateSchema>;
export type AddRetroCardInput = z.infer<typeof AddRetroCardSchema>;
export type EditRetroCardInput = z.infer<typeof EditRetroCardSchema>;
export type DeleteRetroCardInput = z.infer<typeof DeleteRetroCardSchema>;
export type RetroVoteInput = z.infer<typeof RetroVoteSchema>;
export type RetroPhaseInput = z.infer<typeof RetroPhaseSchema>;
export type RetroBoardQuery = z.infer<typeof RetroBoardQuerySchema>;
