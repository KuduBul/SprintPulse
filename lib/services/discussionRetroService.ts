import { prisma } from '@/lib/db/client';
import { NotFoundError } from '@/lib/api/diagnosticsGuard';
import type { DiscussionRetroBody } from '@/lib/validators/discussionRetro';
import { pollService } from './pollService';
import { retroService } from './retroService';
import type { PrismaTransactionClient } from './auditLogger';

/**
 * Creates a SprintPulse retro board from Discussion signals (flow-experiment-support R22).
 *
 * Receives ONLY validated ticket keys, fixed category names, the Iteration id
 * and the Sprint display name (see `discussionRetroBodySchema`). Signal text
 * never reaches this service. Reuses the existing creation path: a retro Poll
 * shell via pollService.createPoll and a "custom" board via
 * retroService.createBoard, all inside ONE transaction so the poll, board,
 * lanes, starter cards and both audit rows commit or roll back together.
 */

export interface DiscussionRetroResult {
  pollId: string;
  boardId: string;
  accessToken: string;
  title: string;
  laneCount: number;
  cardCount: number;
}

/** The linked team is not owned by the caller (same rule as POST /api/polls). */
export class TeamNotOwnedError extends Error {
  constructor() {
    super('Cannot assign to a team you do not own');
    this.name = 'TeamNotOwnedError';
  }
}

export interface DiscussionRetroService {
  createFromSignals(
    userId: string,
    experimentId: string,
    input: DiscussionRetroBody,
  ): Promise<DiscussionRetroResult>;
}

const TITLE_PREFIX = 'Discussion signals — ';

export function createDiscussionRetroService(): DiscussionRetroService {
  return {
    async createFromSignals(userId, experimentId, input) {
      // Ownership: experiment (tenant), its Connection_Scope, and the Iteration.
      const experiment = await prisma.flowExperiment.findFirst({
        where: { id: experimentId, tenantKey: userId, isDeleted: false },
        select: { id: true, connectionScopeId: true },
      });
      if (!experiment) throw new NotFoundError();

      const assigned = await prisma.flowExperimentIteration.findFirst({
        where: { experimentId: experiment.id, tenantKey: userId, iterationId: input.iterationId },
        select: { id: true },
      });
      if (!assigned) throw new NotFoundError();

      const scope = await prisma.connectionScope.findFirst({
        where: { id: experiment.connectionScopeId, tenantKey: userId, isDeleted: false },
        select: { teamId: true },
      });
      if (!scope) throw new NotFoundError();

      // Same ownership rule as retro creation in POST /api/polls (teamService.getTeam).
      const team = await prisma.team.findFirst({
        where: { id: scope.teamId, userId, isDeleted: false },
        select: { id: true },
      });
      if (!team) throw new TeamNotOwnedError();

      const laneTitles = input.categories.map((c) => c.category);
      const starterCards = input.categories.flatMap((c, laneIndex) =>
        c.ticketKeys.map((key) => ({ laneIndex, text: key })),
      );
      const title = `${TITLE_PREFIX}${input.sprintName}`.slice(0, 200);

      return prisma.$transaction(async (tx: PrismaTransactionClient) => {
        const poll = await pollService.createPoll(
          { title, teamId: team.id, type: 'retro' },
          userId,
          tx,
        );
        const board = await retroService.createBoard(
          poll.id,
          {
            template: 'custom',
            lanes: laneTitles,
            maxLanes: laneTitles.length,
            createdBy: userId,
            starterCards,
            // Counts only; keys and sprint text stay out of the audit row.
            auditExtra: { source: 'discussion_signals', starterCardCount: starterCards.length },
          },
          tx,
        );
        return {
          pollId: poll.id,
          boardId: board.id,
          accessToken: poll.accessToken,
          title: poll.title,
          laneCount: laneTitles.length,
          cardCount: starterCards.length,
        };
      });
    },
  };
}

export const discussionRetroService = createDiscussionRetroService();
