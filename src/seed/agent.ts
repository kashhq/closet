import type { Queryable } from '../db/client';
import type { Logger } from '../logger';
import type { SuggestionDecision } from '../wardrobe/suggestions';
import { FULL_SCOPE, mintToken } from '../web/auth/personal-tokens';
import { newOutfitSlots } from '../web/outfits/gone-garments';
import { proposeOutfit } from '../web/outfits/queries';
import { transitionRequest } from '../web/requests/request-actions';
import type { Actor } from '../web/sharing/access';
import { insertGarment } from '../web/wardrobe/queries';
import { createOptionGroup, decideMany } from '../web/wishlist/decisions';
import { finishRound } from '../web/wishlist/rounds';
import { transitionSession } from '../web/wishlist/session-transitions';
import { insertSession } from '../web/wishlist/sessions';
import { markSuggestedPick } from '../web/wishlist/suggestion-actions';
import type { SeedAgentWork } from './agent-bible';

/**
 * The bible's agent work (#1392, agent-bible.ts) written as the agent's MCP
 * tools write it, inside the persona's transaction, in the order a real
 * conversation goes: an `mcp` token of the agent's name (mintToken, Agent
 * access's own; its secret is dropped, so no one can ever present it), the
 * persona's requests and the agent's claims (transitionRequest), each
 * session started (insertSession) and filled (createOptionGroup; each
 * option inserted on the wishlist as suggest_garment's import stores it,
 * then markSuggestedPick; proposeOutfit), its round finished (finishRound),
 * the claimed requests answered, and last the persona's own decisions
 * (decideMany, transitionSession). Every writer joins the transaction
 * (ownerTransaction runs inside it as a savepoint) and a refusal throws, so
 * the persona rolls back whole. No SQL of its own. Null without an agent.
 */
export async function writeAgentWork(
  tx: Queryable,
  logger: Logger,
  agent: SeedAgentWork | null,
  owner: AgentOwner,
): Promise<AgentReport | null> {
  if (!agent) return null;
  const actor: Actor = { userId: owner.userId, surface: 'cli' };
  const minted = await mintToken(tx, actor, {
    kind: 'mcp',
    name: agent.agentName,
    scope: FULL_SCOPE,
    verified: { password: owner.passwordHash },
  });
  if (!minted.created) {
    throw new Error(`The agent's token was refused: ${minted.reason}`);
  }
  const run: AgentRun = {
    tx,
    deps: { db: tx, logger },
    actor,
    tokenId: minted.id,
    agent,
    ids: new Map(owner.garmentIds),
    capsuleIds: owner.capsuleIds,
  };
  await askAndClaim(run);
  await startSessions(run);
  await createNeeds(run);
  await suggestOptions(run, owner.photoIdOf);
  await proposeLooks(run);
  const rounds = await finishRounds(run);
  await answerRequests(run);
  await decide(run);
  return {
    requests: agent.requests.length,
    sessions: agent.sessions.length,
    needs: agent.needs.length,
    options: agent.options.length,
    looks: agent.looks.length,
    rounds,
    decisions: agent.decisions.length,
  };
}

export interface AgentOwner {
  userId: number;
  /** The hash just stored: the mint's password check (createToken's `verified`). */
  passwordHash: string;
  /** Owned garments' ids by bible id. */
  garmentIds: Map<string, number>;
  /** The persona's capsules' ids by name. */
  capsuleIds: ReadonlyMap<string, number>;
  /** An option's photo row (its art stored before the transaction), by bible id. */
  photoIdOf: (bibleId: string) => Promise<number | null>;
}

export interface AgentReport {
  requests: number;
  sessions: number;
  needs: number;
  options: number;
  /** Proposed outfits. */
  looks: number;
  rounds: number;
  decisions: number;
}

/** One persona's agent writes: the token, and the row ids by bible key as they are made. */
interface AgentRun {
  tx: Queryable;
  deps: { db: Queryable; logger: Logger };
  actor: Actor;
  tokenId: number;
  agent: SeedAgentWork;
  /** Garments (owned, then options), sessions, needs and requests by bible key. */
  ids: Map<string, number>;
  capsuleIds: AgentOwner['capsuleIds'];
}

/** The persona asks; the agent claims what it will answer before the work. */
async function askAndClaim(run: AgentRun): Promise<void> {
  for (const request of run.agent.requests) {
    const asked = await transitionRequest(run.deps, run.actor, {
      kind: 'ask',
      body: request.body,
      subject: null,
      clientId: null,
    });
    run.ids.set(request.key, asked.id);
    if (request.answer !== null) {
      await transitionRequest(run.deps, run.actor, {
        kind: 'claim',
        id: asked.id,
        tokenId: run.tokenId,
      });
    }
  }
}

// A name the bible's capsules do not have is a mistake in the bible.
function capsuleIdOf(run: AgentRun, name: string): number {
  const id = run.capsuleIds.get(name);
  if (id === undefined) throw new Error(`No capsule "${name}"`);
  return id;
}

async function startSessions(run: AgentRun): Promise<void> {
  for (const session of run.agent.sessions) {
    const started = await insertSession(run.tx, run.actor.userId, {
      title: session.title,
      brief: session.brief,
      requestId:
        session.request === null ? null : run.ids.get(session.request)!,
      capsuleId:
        session.capsule === null ? null : capsuleIdOf(run, session.capsule),
      tokenId: run.tokenId,
    });
    if (!started.ok || started.alreadyOpen) {
      throw new Error(
        `Session "${session.title}": ${started.ok ? 'already open' : started.reason}`,
      );
    }
    run.ids.set(session.key, started.id);
  }
}

async function createNeeds(run: AgentRun): Promise<void> {
  for (const need of run.agent.needs) {
    const created = await createOptionGroup(run.tx, run.actor.userId, {
      name: need.name,
      budget: need.budget,
      note: need.note,
      tokenId: run.tokenId,
      sessionId: run.ids.get(need.session)!,
    });
    if (!created.ok) throw new Error(`Need "${need.name}": ${created.reason}`);
    run.ids.set(need.key, created.id);
  }
}

// suggest_garment's two steps without the fetch: the product as the link
// import stores it (a wishlist garment made by the token), then its mark.
async function suggestOptions(
  run: AgentRun,
  photoIdOf: AgentOwner['photoIdOf'],
): Promise<void> {
  const sessionOf = new Map(run.agent.needs.map((n) => [n.key, n.session]));
  for (const option of run.agent.options) {
    const garmentId = await insertGarment(
      run.tx,
      run.actor.userId,
      option.fields,
      await photoIdOf(option.id),
      'wishlist',
      { agentTokenId: run.tokenId },
    );
    await markSuggestedPick(
      run.tx,
      run.actor,
      garmentId,
      {
        tokenId: run.tokenId,
        groupId: run.ids.get(option.need)!,
        note: option.note,
        rank: option.rank,
      },
      option.url,
      run.ids.get(sessionOf.get(option.need)!)!,
    );
    run.ids.set(option.id, garmentId);
  }
}

async function proposeLooks(run: AgentRun): Promise<void> {
  const { userId } = run.actor;
  for (const look of run.agent.looks) {
    const garmentIds = look.pieces.map((id) => run.ids.get(id)!);
    const proposed = await proposeOutfit(
      run.tx,
      userId,
      {
        name: look.name,
        slots: await newOutfitSlots(run.tx, userId, garmentIds, 'wardrobe'),
      },
      {
        tokenId: run.tokenId,
        note: look.note,
        sessionId: run.ids.get(look.session)!,
      },
    );
    if (!proposed.ok || 'alreadyProposed' in proposed) {
      throw new Error(
        `Proposed outfit "${look.name}": ${proposed.ok ? 'already proposed' : proposed.reason}`,
      );
    }
  }
}

async function finishRounds(run: AgentRun): Promise<number> {
  for (const session of run.agent.sessions) {
    const finished = await finishRound(
      run.tx,
      run.actor.userId,
      run.ids.get(session.key)!,
      {
        tokenId: run.tokenId,
        summary: session.summary,
        questions: session.questions.length > 0 ? session.questions : null,
        // The seed read no feedback: the token's cursor stays unset.
        feedbackUntil: null,
      },
    );
    if (!finished.ok) {
      throw new Error(`Round of "${session.title}": ${finished.reason}`);
    }
  }
  return run.agent.sessions.length;
}

async function answerRequests(run: AgentRun): Promise<void> {
  for (const request of run.agent.requests) {
    if (request.answer === null) continue;
    await transitionRequest(run.deps, run.actor, {
      kind: 'answer',
      id: run.ids.get(request.key)!,
      tokenId: run.tokenId,
      answer: request.answer,
    });
  }
}

/** The persona's own taps, after the round: the picks in one decideMany, then the sessions. */
async function decide(run: AgentRun): Promise<void> {
  const { userId } = run.actor;
  const picks = run.agent.decisions.flatMap((d): SuggestionDecision[] => {
    switch (d.kind) {
      case 'choose':
        return [{ kind: d.kind, garmentId: run.ids.get(d.option)! }];
      case 'dismiss-pick':
        return [
          {
            kind: d.kind,
            garmentId: run.ids.get(d.option)!,
            reason: d.reason,
            note: d.note,
          },
        ];
      case 'set-aside':
        return [];
    }
  });
  if (picks.length > 0) {
    const decided = await decideMany(run.tx, userId, picks);
    if (!decided.ok) {
      throw new Error(
        `Decision ${picks[decided.index].kind}: ${decided.reason}`,
      );
    }
  }
  for (const decision of run.agent.decisions) {
    if (decision.kind !== 'set-aside') continue;
    const moved = await transitionSession(
      run.tx,
      userId,
      run.ids.get(decision.session)!,
      { event: 'set-aside' },
    );
    if (!moved.ok) {
      throw new Error(`Set aside ${decision.session}: ${moved.reason}`);
    }
  }
}
