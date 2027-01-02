import * as z from 'zod';
import { todayIn } from '../../../calendar-date';
import {
  EARLIER_EXCHANGES_MAX,
  REQUEST_ANSWER_MAX,
  type RequestSubjectKind,
} from '../../../wardrobe/agent-requests';
import { project } from '../../api/resource';
import { ownOutfitsByIds } from '../../outfits/queries';
import { needsOf, type AgentRequestRow } from '../../requests/queries';
import {
  listClaimableRequests,
  transitionRequest,
} from '../../requests/request-actions';
import { notifyRequestAnswered } from '../../requests/request-push';
import { listTrips } from '../../trips/queries';
import { TripListItem, tripListRecord } from '../../trips/trip-resource';
import {
  GarmentListItem,
  garmentListRecord,
} from '../../wardrobe/garment-resource';
import { garmentsByIds } from '../../wardrobe/queries';
import { sessionsByIds } from '../../wishlist/sessions';
import { sharedWardrobesOf } from '../../sharing/access';
import { actorOf, defineTool, type ToolContext } from '../tool';
import { rowId } from './common';
import { GARMENT_SUMMARY_FOR_MCP } from './garments';
import { outfitForAgent } from './outfits';
import { sessionOut } from './sessions';
import { needOut } from './suggestions';
import { TRIP_LIST_ITEM_FOR_MCP } from './trips';

/**
 * "Ask your agent" (#681 B3; src/web/requests/AGENTS.md, docs/plans/
 * 2026-11-27-mcp-oauth.md section 3.5): the asker's own requests, found,
 * claimed and answered by their token through transitionRequest, the one
 * writer the pages' and the API's moves share. No SQL of a tool's own.
 */

/** list_agent_requests' cap: the oldest twenty; the rest wait for the next call. */
const LIST_LIMIT = 20;

/**
 * The garment subjects as search_garments' hits, in one statement
 * (garmentsByIds, whatever their owners) over those in a wardrobe this
 * token may see: the caller's own, or one shared with them that its scope
 * allows (sharedWardrobesOf: none for an own-wardrobe-only token, as
 * wardrobeFor refuses it). A subject outside them has no entry, as an
 * unseen one.
 */
async function garmentSubjects(
  ctx: ToolContext,
  rows: readonly AgentRequestRow[],
): Promise<Map<number, object>> {
  const garments = rows.filter((row) => row.subject?.kind === 'garment');
  const foreign = garments.some((row) => row.subjectOwnerId !== ctx.userId);
  const visible = new Set<number>([ctx.userId]);
  if (foreign) {
    for (const wardrobe of await sharedWardrobesOf(ctx.db, actorOf(ctx))) {
      visible.add(wardrobe.grantorId);
    }
  }
  const seen = garments.filter((row) => visible.has(row.subjectOwnerId!));
  if (seen.length === 0) return new Map();
  const found = await garmentsByIds(
    ctx.db,
    ctx.userId,
    seen.map((row) => row.subject!.id),
  );
  const subjects = new Map<number, object>();
  for (const row of seen) {
    const garment = found.find((candidate) => candidate.id === row.subject!.id);
    if (!garment) continue;
    subjects.set(
      row.id,
      project(
        garmentListRecord(garment, ctx.cutouts.enabled),
        GarmentListItem,
        GARMENT_SUMMARY_FOR_MCP,
        {},
      ),
    );
  }
  return subjects;
}

/**
 * Each request's subject as its resource's own mapper answers it: a garment
 * as search_garments' hit, a trip as list_trips' row, a need as
 * list_suggestions' need, a styling session as list_sessions' session, an
 * outfit as get_outfit's. A request with none, or whose subject the asker no longer sees
 * (readRequests judged that), has no entry.
 */
async function subjectsForAgent(
  ctx: ToolContext,
  rows: readonly AgentRequestRow[],
): Promise<Map<number, object>> {
  const today = todayIn(ctx.timeZone, new Date());
  type ByKind = Exclude<RequestSubjectKind, 'garment'>;
  const idsOf = (kind: ByKind) =>
    rows.flatMap((row) => (row.subject?.kind === kind ? [row.subject.id] : []));
  const needIds = idsOf('need');
  const sessionIds = idsOf('session');
  const outfitIds = idsOf('outfit');
  const [trips, needs, sessions, outfits, garments] = await Promise.all([
    idsOf('trip').length > 0 ? listTrips(ctx.db, ctx.userId, today) : [],
    needIds.length > 0 ? needsOf(ctx.db, ctx.userId, needIds) : [],
    sessionIds.length > 0 ? sessionsByIds(ctx.db, ctx.userId, sessionIds) : [],
    outfitIds.length > 0 ? ownOutfitsByIds(ctx.db, ctx.userId, outfitIds) : [],
    garmentSubjects(ctx, rows),
  ]);
  // Each kind's records by id; the garments' are by request, read above.
  const records: Record<ByKind, Map<number, object>> = {
    trip: new Map(
      trips.map((trip) => {
        const record = tripListRecord(trip, today);
        return [
          trip.id,
          project(record, TripListItem, TRIP_LIST_ITEM_FOR_MCP, {
            outfits: record.outfitCount,
            extras: record.extraCount,
          }),
        ];
      }),
    ),
    need: new Map(needs.map((need) => [need.id, needOut(need)])),
    session: new Map(
      sessions.map((session) => [session.id, sessionOut(session)]),
    ),
    outfit: new Map(
      outfits.map((outfit) => [outfit.id, outfitForAgent(outfit)]),
    ),
  };
  const subjects = new Map<number, object>(garments);
  for (const { id, subject } of rows) {
    if (!subject || subject.kind === 'garment') continue;
    const record = records[subject.kind].get(subject.id);
    if (record) subjects.set(id, record);
  }
  return subjects;
}

const deps = (ctx: ToolContext) => ({ db: ctx.db, logger: ctx.webLogger });

export const requestTools = [
  defineTool({
    name: 'list_agent_requests',
    title: 'List requests to my agent',
    description: `What the owner asked of you in the app ("Ask your agent"): open requests, this token's, and those whose 30-minute claim ran out, oldest first, at most ${LIST_LIMIT}. Each has id, body (the ask), createdAt, status (open or claimed), claimedByYou, and subject: its garment (as search_garments), trip (list_trips), need (list_suggestions), outfit (get_outfit) or styling session (list_sessions: the owner answering its open questions), null when none; answers, when the body replies to one of a session's questions: roundId (list_sessions' latestRound.id), question (position from 1) and text, else null; and earlier, when the body replies to your answer: the exchanges before it ({ id, body, answer }), oldest first, at most ${EARLIER_EXCHANGES_MAX}, else empty. Call this first in every conversation. Claiming and answering need a token that can make changes; with a read-only one, ask the owner to connect such a token.`,
    input: z.object({}),
    writes: false,
    async run(_args, ctx) {
      const rows = await listClaimableRequests(
        deps(ctx),
        actorOf(ctx),
        ctx.tokenId,
        LIST_LIMIT,
      );
      const subjects = await subjectsForAgent(ctx, rows);
      return {
        requests: rows.map((row) => ({
          id: row.id,
          body: row.body,
          createdAt: row.createdAt.toISOString(),
          status: row.status,
          subject:
            row.subject && subjects.has(row.id)
              ? { kind: row.subject.kind, ...subjects.get(row.id) }
              : null,
          answers: row.answers,
          earlier: row.earlier,
          claimedByYou:
            row.status === 'claimed' && row.claimedByTokenId === ctx.tokenId,
        })),
      };
    },
  }),

  defineTool({
    name: 'claim_agent_request',
    title: 'Claim a request',
    description:
      'WRITES: claims one of list_agent_requests before you work on it, so no other agent does: held for 30 minutes, then free again (claiming again renews it). Answers the request id, its status and whether this call changed it. Refused with the reason when another agent holds it, when it is answered, or when the owner withdrew it.',
    input: z.object({
      id: rowId().describe('The request, from list_agent_requests.'),
    }),
    writes: true,
    idempotent: true,
    run: ({ id }, ctx) =>
      transitionRequest(deps(ctx), actorOf(ctx), {
        kind: 'claim',
        id,
        tokenId: ctx.tokenId,
      }),
  }),

  defineTool({
    name: 'answer_agent_request',
    title: 'Answer a request',
    description: `WRITES: answers a request once the work is done, in one or two sentences saying what you did (up to ${REQUEST_ANSWER_MAX} characters); the owner is told and reads it with your name. It may ask them something: their reply comes back as a request with earlier. Works on a request you hold or an open one. Refused with the reason when it is already answered, another agent took it, or the owner withdrew it. A suggestion round is separate: finish_round still ends it.`,
    input: z.object({
      id: rowId().describe('The request, from list_agent_requests.'),
      answer: z
        .string()
        .trim()
        .min(1)
        .max(REQUEST_ANSWER_MAX)
        .describe('What you did, in one or two sentences.'),
    }),
    writes: true,
    async run({ id, answer }, ctx) {
      const outcome = await transitionRequest(deps(ctx), actorOf(ctx), {
        kind: 'answer',
        id,
        tokenId: ctx.tokenId,
        answer,
      });
      if (outcome.changed) {
        await notifyRequestAnswered(
          { db: ctx.db, push: ctx.push, logger: ctx.webLogger },
          ctx.userId,
          id,
        );
      }
      return outcome;
    },
  }),
];
