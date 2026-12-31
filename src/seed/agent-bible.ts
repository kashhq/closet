import {
  REQUEST_ANSWER_MAX,
  REQUEST_BODY_MAX,
} from '../wardrobe/agent-requests';
import {
  MAX_OPEN_SESSIONS,
  SESSION_BRIEF_MAX,
  SESSION_QUESTION_MAX,
  SESSION_QUESTIONS_MAX,
  SESSION_TITLE_MAX,
} from '../wardrobe/styling-sessions';
import {
  MAX_OPTIONS_PER_GROUP,
  NEED_NAME_MAX,
  NEED_NOTE_MAX,
  OWNER_DISMISS_REASONS,
  type OwnerDismissReason,
  PICK_NOTE_MAX,
  productUrlKey,
} from '../wardrobe/suggestions';
import { TOKEN_NAME_MAX } from '../web/auth/personal-tokens';
import { OUTFIT_GARMENTS_MAX, OUTFIT_NAME_MAX } from '../web/outfits/queries';
import { readPrice, type GarmentFields } from '../web/wardrobe/garment-input';
import { ROUND_SUMMARY_MAX } from '../web/wishlist/rounds';
import { BibleError, type BibleTable, linkUrl, list, plain } from './bible';

/**
 * The bible's "His agent" tables (#1392): what the persona's agent left
 * over MCP (requests, styling sessions with their needs, options, proposed
 * outfits and rounds) and what the persona decided of it. Read and checked
 * here against the same bounds the MCP tools put on their input, so a row
 * the agent could not have written fails the seed before its first write;
 * the writers judge the rest (a name or link the never-again rule refuses)
 * inside the persona's transaction. Written by agent.ts.
 */

export interface SeedAgentRequest {
  key: string;
  body: string;
  /** null: still open (never claimed). */
  answer: string | null;
}

export interface SeedSession {
  key: string;
  title: string;
  brief: string | null;
  /** The request it answers (start_session's requestId), by key. */
  request: string | null;
  /** The capsule it builds (start_session's capsuleId), by name. */
  capsule: string | null;
  /** Its round's one line (finish_round), null for none. */
  summary: string | null;
  questions: string[];
}

export interface SeedNeed {
  key: string;
  session: string;
  name: string;
  /** As option_group stores it: '150.00'; null for none. */
  budget: string | null;
  note: string | null;
}

/** An option: a wishlist garment through the garment form, then marked the agent's pick. */
export interface SeedOption {
  id: string;
  need: string;
  rank: number;
  note: string;
  url: string;
  fields: GarmentFields;
  photo: boolean;
}

/** A proposed outfit: owned garments and options by bible id, in the agent's order. */
export interface SeedLook {
  key: string;
  session: string;
  name: string;
  pieces: string[];
  note: string;
}

export type SeedAgentDecision =
  | { kind: 'choose'; option: string }
  | {
      kind: 'dismiss-pick';
      option: string;
      reason: OwnerDismissReason;
      note: string | null;
    }
  | { kind: 'set-aside'; session: string };

export interface SeedAgentWork {
  /** The agent's token name, which every page shows the agent by. */
  agentName: string;
  requests: SeedAgentRequest[];
  sessions: SeedSession[];
  needs: SeedNeed[];
  options: SeedOption[];
  looks: SeedLook[];
  decisions: SeedAgentDecision[];
}

/** What the agent tables are checked against: the rest of the bible. */
export interface AgentBibleContext {
  /** The Account table's `Agent` cell; '' for none. */
  agentName: string;
  /** Owned garments an outfit may hold now: in the closet, not away. */
  wearable: Set<string>;
  /** Every other id of the bible (owned, archived, wishlist): an option's must differ. */
  takenIds: Set<string>;
  /** The saved outfits' garment sets: a proposal of the same garments is the owner's already. */
  savedOutfits: string[][];
  /** The Clashes pairs: never proposed together. */
  avoid: [string, string][];
  /** A row of the Options table through the garment form (persona.ts's readGarment). */
  readOption: (
    table: BibleTable,
    row: Record<string, string>,
  ) => { id: string; fields: GarmentFields; photo: boolean };
}

type Find = (...columns: string[]) => BibleTable[];

/** The agent tables, or null when the bible has none and names no agent. */
export function readAgentWork(
  source: string,
  find: Find,
  context: AgentBibleContext,
): SeedAgentWork | null {
  const rows = (...columns: string[]) =>
    find(...columns).flatMap((table) => table.rows);
  const tables = {
    requests: rows('Request', 'Body', 'Answer'),
    sessions: rows('Session', 'Title', 'Brief'),
    questions: rows('Session', 'Question'),
    needs: rows('Need', 'Session', 'Name', 'Budget'),
    options: find(...OPTION_COLUMNS),
    looks: rows('Look', 'Session', 'Pieces'),
    decisions: rows('Decision', 'On'),
  };
  const any = Object.values(tables).some((t) => t.length > 0);
  if (!any && !context.agentName) return null;
  const where = (what: string) => `${source} ${what}`;
  if (!context.agentName || context.agentName.length > TOKEN_NAME_MAX) {
    throw new BibleError(
      source,
      `the Account table's Agent must name the agent (1..${TOKEN_NAME_MAX})`,
    );
  }

  const requests = tables.requests.map((row) => readRequest(where, row));
  const requestKeys = unique(
    where('Agent requests'),
    requests.map((r) => r.key),
  );
  const sessions = tables.sessions.map((row) =>
    readSession(where, row, requestKeys),
  );
  const sessionKeys = unique(
    where('Styling sessions'),
    sessions.map((s) => s.key),
  );
  unique(
    where('Styling sessions (titles)'),
    sessions.map((s) => s.title.toLowerCase()),
  );
  for (const row of tables.questions) {
    const session = sessions.find((s) => s.key === plain(row.Session));
    if (!session) {
      throw new BibleError(where('Questions'), `no session ${row.Session}`);
    }
    session.questions.push(
      text(
        where(`Questions of ${session.key}`),
        row.Question,
        SESSION_QUESTION_MAX,
      ),
    );
    if (session.questions.length > SESSION_QUESTIONS_MAX) {
      throw new BibleError(
        where(`Questions of ${session.key}`),
        `more than ${SESSION_QUESTIONS_MAX}`,
      );
    }
  }

  const needs = tables.needs.map((row) => readNeed(where, row, sessionKeys));
  const needKeys = unique(
    where('Needs'),
    needs.map((n) => n.key),
  );
  // The name guard (sameNameNeedSql) would refuse the second.
  unique(
    where('Needs (names)'),
    needs.map((n) => n.name.toLowerCase()),
  );

  const options = tables.options.flatMap((table) =>
    table.rows.map((row) => readOption(where, table, row, needKeys, context)),
  );
  unique(
    where('Options'),
    options.map((o) => o.id),
  );
  // The never-again rule refuses a product suggested twice.
  unique(
    where('Options (links)'),
    options.map((o) => productUrlKey(o.url) ?? o.url),
  );
  for (const need of needs) {
    const ranks = options.filter((o) => o.need === need.key).map((o) => o.rank);
    if (ranks.length > MAX_OPTIONS_PER_GROUP) {
      throw new BibleError(
        where(`need ${need.key}`),
        `more than ${MAX_OPTIONS_PER_GROUP} options`,
      );
    }
    unique(where(`need ${need.key} (ranks)`), ranks.map(String));
  }

  const sessionOfNeed = new Map(needs.map((n) => [n.key, n.session]));
  const sessionOfOption = new Map(
    options.map((o) => [o.id, sessionOfNeed.get(o.need)!]),
  );
  const looks = tables.looks.map((row) =>
    readLook(where, row, { sessionKeys, sessionOfOption, context }),
  );
  unique(
    where('Proposed outfits'),
    looks.map((l) => l.key),
  );
  unique(
    where('Proposed outfits (garments)'),
    [...looks.map((l) => l.pieces), ...context.savedOutfits].map(garmentSet),
  );

  const decisions = readDecisions(where, tables.decisions, {
    sessions,
    options,
  });
  // One namespace: the writer keeps every row's id by its bible key.
  unique(source, [
    ...context.takenIds,
    ...[requests, sessions, needs, looks].flatMap((rows) =>
      rows.map((row) => row.key),
    ),
    ...options.map((o) => o.id),
  ]);

  return {
    agentName: context.agentName,
    requests,
    sessions,
    needs,
    options,
    looks,
    decisions,
  };
}

/** The Options table's own columns (with the garment form's): what tells it from a garment table. */
export const OPTION_COLUMNS = ['id', 'Colours', 'Need', 'Rank'] as const;

/** The Options table's columns that are not the garment form's. */
export const OPTION_ONLY_COLUMNS = ['Need', 'Rank', "Agent's note"] as const;

function readRequest(
  where: (what: string) => string,
  row: Record<string, string>,
): SeedAgentRequest {
  const key = plain(row.Request);
  const answer = plain(row.Answer);
  return {
    key,
    body: text(where(`request ${key}`), row.Body, REQUEST_BODY_MAX),
    answer: answer
      ? text(where(`request ${key}`), answer, REQUEST_ANSWER_MAX)
      : null,
  };
}

function readSession(
  where: (what: string) => string,
  row: Record<string, string>,
  requests: Set<string>,
): SeedSession {
  const key = plain(row.Session);
  const at = where(`session ${key}`);
  const request = plain(row.Request ?? '') || null;
  if (request !== null && !requests.has(request)) {
    throw new BibleError(at, `no request ${request}`);
  }
  const brief = plain(row.Brief);
  const summary = plain(row.Summary ?? '');
  return {
    key,
    title: text(at, row.Title, SESSION_TITLE_MAX),
    brief: brief ? text(at, brief, SESSION_BRIEF_MAX) : null,
    request,
    capsule: plain(row.Capsule ?? '') || null,
    summary: summary ? text(at, summary, ROUND_SUMMARY_MAX) : null,
    questions: [],
  };
}

function readNeed(
  where: (what: string) => string,
  row: Record<string, string>,
  sessions: Set<string>,
): SeedNeed {
  const key = plain(row.Need);
  const at = where(`need ${key}`);
  const session = plain(row.Session);
  if (!sessions.has(session)) throw new BibleError(at, `no session ${session}`);
  const budget = readPrice(plain(row.Budget));
  if ('error' in budget) {
    throw new BibleError(at, `budget "${row.Budget}" is not a price`);
  }
  const note = plain(row.Note ?? '');
  return {
    key,
    session,
    name: text(at, row.Name, NEED_NAME_MAX),
    budget: budget.price,
    note: note ? text(at, note, NEED_NOTE_MAX) : null,
  };
}

function readOption(
  where: (what: string) => string,
  table: BibleTable,
  row: Record<string, string>,
  needs: Set<string>,
  context: AgentBibleContext,
): SeedOption {
  const at = where(row.id);
  if (context.takenIds.has(row.id)) {
    throw new BibleError(
      at,
      'an option id is also another garment of the bible',
    );
  }
  const need = plain(row.Need);
  if (!needs.has(need)) throw new BibleError(at, `no need ${need}`);
  const rank = Number(plain(row.Rank));
  if (!Number.isInteger(rank) || rank < 1 || rank > MAX_OPTIONS_PER_GROUP) {
    throw new BibleError(
      at,
      `rank "${row.Rank}" is not 1..${MAX_OPTIONS_PER_GROUP}`,
    );
  }
  const url = linkUrl(row.Product ?? '');
  // suggest_garment always has a link: the product the agent researched.
  if (!url) throw new BibleError(at, 'an option has no product link');
  const { id, fields, photo } = context.readOption(table, row);
  if (fields.acquiredOn !== null) {
    throw new BibleError(at, 'an option has no acquired date');
  }
  return {
    id,
    need,
    rank,
    note: text(at, row["Agent's note"] ?? '', PICK_NOTE_MAX),
    url,
    fields,
    photo,
  };
}

function readLook(
  where: (what: string) => string,
  row: Record<string, string>,
  known: {
    sessionKeys: Set<string>;
    sessionOfOption: Map<string, string>;
    context: AgentBibleContext;
  },
): SeedLook {
  const key = plain(row.Look);
  const at = where(`proposed outfit ${key}`);
  const session = plain(row.Session);
  if (!known.sessionKeys.has(session)) {
    throw new BibleError(at, `no session ${session}`);
  }
  const pieces = readPieces(at, row.Pieces, session, known);
  return {
    key,
    session,
    name: text(at, row.Name, OUTFIT_NAME_MAX),
    pieces,
    note: text(at, row.Note, PICK_NOTE_MAX),
  };
}

/**
 * A proposed outfit's pieces: 2..OUTFIT_GARMENTS_MAX distinct closet
 * garments and options of its own session, at least one an option, no
 * Clash pair.
 */
function readPieces(
  at: string,
  cell: string,
  session: string,
  known: {
    sessionOfOption: Map<string, string>;
    context: AgentBibleContext;
  },
): string[] {
  const pieces = list(cell);
  if (pieces.length < 2 || pieces.length > OUTFIT_GARMENTS_MAX) {
    throw new BibleError(at, `2..${OUTFIT_GARMENTS_MAX} pieces`);
  }
  unique(at, pieces);
  for (const piece of pieces) {
    const optionSession = known.sessionOfOption.get(piece);
    if (optionSession === undefined && !known.context.wearable.has(piece)) {
      throw new BibleError(
        at,
        `${piece} is neither an option nor a garment in the closet`,
      );
    }
    // The agent styles a session's options in that session's outfits.
    if (optionSession !== undefined && optionSession !== session) {
      throw new BibleError(at, `${piece} is an option of another session`);
    }
  }
  // A closet-only look could repeat an outfit the planned week saved, which
  // depends on the anchor and the weather: refused at some anchors only.
  if (!pieces.some((piece) => known.sessionOfOption.has(piece))) {
    throw new BibleError(at, 'a proposed outfit holds none of the options');
  }
  const clash = known.context.avoid.find(
    ([a, b]) => pieces.includes(a) && pieces.includes(b),
  );
  if (clash) {
    throw new BibleError(at, `${clash[0]} and ${clash[1]} are a Clash`);
  }
  return pieces;
}

/**
 * His decisions, each on its own need (a choice sets its siblings aside, so
 * a second decision there would be refused); at most MAX_OPEN_SESSIONS
 * sessions in all, since all are open until his set-asides come last.
 */
function readDecisions(
  where: (what: string) => string,
  rows: Record<string, string>[],
  known: { sessions: SeedSession[]; options: SeedOption[] },
): SeedAgentDecision[] {
  const sessionKeys = new Set(known.sessions.map((s) => s.key));
  const decisions = rows.map((row) =>
    readDecision(where, row, { sessionKeys, options: known.options }),
  );
  unique(
    where('His decisions'),
    decisions.map((d) =>
      d.kind === 'set-aside'
        ? `session ${d.session}`
        : known.options.find((o) => o.id === d.option)!.need,
    ),
  );
  // Every session is started and filled before any is set aside
  // (agent.ts), so all of them count against the cap at once.
  if (known.sessions.length > MAX_OPEN_SESSIONS) {
    throw new BibleError(
      where('Styling sessions'),
      `more than ${MAX_OPEN_SESSIONS} open`,
    );
  }
  return decisions;
}

function readDecision(
  where: (what: string) => string,
  row: Record<string, string>,
  known: { sessionKeys: Set<string>; options: SeedOption[] },
): SeedAgentDecision {
  const kind = plain(row.Decision);
  const on = plain(row.On);
  const at = where(`decision ${kind} on ${on}`);
  const option = () => {
    if (!known.options.some((o) => o.id === on)) {
      throw new BibleError(at, `no option ${on}`);
    }
    return on;
  };
  switch (kind) {
    case 'choose':
      return { kind, option: option() };
    case 'dismiss-pick': {
      const reason = OWNER_DISMISS_REASONS.find((r) => r === plain(row.Reason));
      if (!reason) {
        throw new BibleError(
          at,
          `reason "${row.Reason}" is not one of ${OWNER_DISMISS_REASONS.join(', ')}`,
        );
      }
      return {
        kind,
        option: option(),
        reason,
        note: plain(row.Note ?? '') || null,
      };
    }
    case 'set-aside':
      if (!known.sessionKeys.has(on)) {
        throw new BibleError(at, `no session ${on}`);
      }
      return { kind, session: on };
    default:
      throw new BibleError(at, 'not choose, dismiss-pick or set-aside');
  }
}

/** A cell as the tool stores it: trimmed, 1..max characters. */
function text(where: string, cell: string, max: number): string {
  const value = plain(cell);
  if (!value || value.length > max) {
    throw new BibleError(
      where,
      `"${value.slice(0, 40)}..." must be 1..${max} characters (is ${value.length})`,
    );
  }
  return value;
}

/** Refuses a repeated value, naming it; the values as a set. */
function unique(where: string, values: string[]): Set<string> {
  const seen = new Set<string>();
  for (const value of values) {
    if (seen.has(value)) throw new BibleError(where, `"${value}" twice`);
    seen.add(value);
  }
  return seen;
}

const garmentSet = (ids: string[]) => [...ids].sort().join(',');
