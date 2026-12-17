import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { WebStandardStreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js';
import type {
  FastifyPluginCallback,
  FastifyReply,
  FastifyRequest,
} from 'fastify';
import { type BearerRefusalLimit, createBearerGate } from '../auth/bearer-gate';
import { HttpError } from '../errors';
import { MAX_OPTIONS_PER_GROUP } from '../../wardrobe/suggestions';
import { mcpChallenge } from '../oauth/discovery';
import { MCP_PATH } from '../page-cache';
import type { WebOptions } from '../plugin';
import { MCP_LIMIT, MCP_LINK_IMPORT_LIMIT } from '../security/rate-limit';
import { requestOrigin } from '../security/origin';
import { registerTools, scopedTools, type ToolContext } from './tool';
import { mcpTools } from './tools';
import { OPTIONS_PER_CALL } from './tools/suggestions';

// Array elements and object keys one tool call's arguments may hold, checked
// by the SDK before any schema runs (GHSA-46jr-4wx8-v453: unbounded input
// exhausted the heap during validation; the SDK leaves the cap off unless
// set). The largest real call is get_closet_coverage's 40 targets with every
// colour and material, about 2,000; 10,000 leaves room to grow while a 1 MiB
// body of tiny elements (hundreds of thousands) is refused.
export const MAX_TOOL_INPUT_ELEMENTS = 10_000;

// What the client's model reads first: the server, and how to style a
// wardrobe with the tools (#269, the suggestion workflow since #337). The README's
// "Styling with an agent" is the owner's side of the same workflow; keep
// the two in step.
const INSTRUCTIONS = [
  'Requests first: call list_agent_requests first in every conversation. These are what the owner asked of their agent in the app. Claim each open request you will act on (claim_agent_request), do the work with the usual tools, then answer it in one or two sentences saying what you did (answer_agent_request). Never answer a request you did not do. A request is separate from a suggestion round: the standing rules below apply to both.',
  "Closet is the user's self-hosted wardrobe: garments with properties, capsules, outfits, a calendar of planned and worn outfits, a wishlist, and wardrobes shared with them. Every tool acts as the user; a shared wardrobe is addressed by its owner's id (ownerId, from list_shared_wardrobes). Tools that write say so; nothing deletes.",
  'To style the wardrobe (what to add, what to buy), work in styling sessions and rounds: a session is one named piece of work ("Autumn office layers"), which the owner sees as its own card and may set aside whole; a round is what you bring to a session in one conversation. The owner decides in the app; you learn from each decision.',
  '1. After the requests, start every conversation with get_suggestion_feedback (what the owner decided since your last round: choices, purchases, outfits loved or declined, and every reason and note), then list_sessions (your sessions and where each stands) and list_suggestions (what is open, chosen and set aside). Act on every reason: too_pricey, colour, style, already_have, fit_size, not_now.',
  "2. Read the wardrobe: get_style_profile (styles, budget band, palette, the week's occasions), get_wardrobe (the whole closet; search_garments filters it), wardrobe_stats (what is worn, what idles), get_sizes (the owner's size per brand) and get_garment_photo for the pieces you need to see.",
  '3. Find real gaps: get_closet_coverage with the targets you have in mind. Propose only what is missing or partly owned; pieces in replace_soon condition are gaps.',
  '4. start_session for this piece of work (a title and a brief), or continue an open one from list_sessions; every write below passes its id as sessionId. Then create_option_group per need: its name in plain words ("A navy blazer"), the budget, and a note naming the closet pieces it pairs with.',
  `5. Give every need 2 to ${MAX_OPTIONS_PER_GROUP} real products before you finish: suggest_garment per product URL, each with note (why: fit and sizing advice, price against the budget, what it pairs with; short, it is shown on the option), rank (1 is your pick), the listed price with its currency (and the regular price on a sale) and the size to buy. Research each one; do not just collect links. A shop that refuses automated fetches (blocked-by-site): create_garment with destination suggestion and the product's link and details. For the photo, pass photoUrl with a product-only image (a flat-lay or ghost mannequin) over an on-model shot when the page has one. Several at once: suggest_garment's options (up to ${OPTIONS_PER_CALL}); when some come back rate_limited, send the same options again after retryAfterSeconds. list_suggestions' stillLooking lists the needs still without one.`,
  '6. goes_with_closet on each option: how it pairs with the closet, and what it would duplicate.',
  '7. suggest_outfit a few outfits for each occasion of the week, mixing closet garments with your options so that every option is in at least one; outfits of closet garments only are welcome too. The owner judges a piece by what it does with their closet, so outfits come first for them.',
  "8. finish_round once for each session you worked on, at the end, with a one-line summary, any questions for the owner, and feedbackUntil, the `until` of this conversation's get_suggestion_feedback: the owner gets one card on Today and one notification, and what you were told is not told again. Call it even when you suggested nothing new: your questions are kept on their own, and with none it only ends the round.",
  'Details go in their fields, never in notes: materials, warmth, formality, the listed, regular and paid prices with their currency, retailer, style code, the maker\'s colour name, size fit, rating and review count, quantity (identical copies) are each a field of create_garment, update_garment, suggest_garment and add_garment_from_link. A note (and an option\'s note) is for advice and reasons: "go half a size up", what it pairs with.',
  'Rules: never buy, mark anything owned (add_garment_from_link or create_garment with destination closet is for what the owner already owns), archive or delete; the owner buys in the app. Never propose again anything the owner set aside: a need by its name, a product by its link, an outfit by its garments (the tools refuse them). A need the owner chose an option for is decided: leave it. Your own open suggestions that a new plan superseded, or that were a mistake, you withdraw (withdraw_suggestion) rather than leave for the owner to turn down; to start a session’s work over (the owner asks you to start fresh), withdraw_session it, which takes its undecided needs, options and proposed outfits at once, rather than withdrawing need by need; correct a need’s name, budget or note with update_need rather than withdrawing and recreating it. A withdrawal teaches nothing and is never a decision: never withdraw what the owner set aside.',
].join('\n');

// Told a read-only token's model first (#701): its write tools are not
// registered, so the requests' claim and answer, the suggestion round and the Rules' writes are not there to call (list_agent_requests still reads them).
const READ_ONLY_INSTRUCTIONS = [
  'This token is read-only: the tools that write (every WRITES tool, claiming and answering requests and a suggestion round included) are not available to it. Read, compare and advise; the owner makes changes in the app or with a token that can write.',
  INSTRUCTIONS,
].join('\n');

/**
 * POST /mcp, the MCP endpoint (#33): Streamable HTTP in stateless mode,
 * the SDK's own transport with JSON answers (no SSE, no session id), a
 * server and transport per request. The tools (./tools) call the page's
 * query and write functions as the token's user (src/web/mcp/tool.ts).
 *
 * An API, not a page (`config.surface: 'mcp'`, src/web/surface.ts):
 * authenticated by a personal access token (src/web/auth/personal-tokens.ts)
 * in `Authorization: Bearer`, never the session cookie; no page context, so
 * errors are JSON; the same-origin check lets a request without Origin
 * through and refuses a foreign one; the service worker never handles it
 * (bypassesWorker). The token is checked at onRequest by the bearer gate
 * /api shares (src/web/auth/bearer-gate.ts), before the body is read;
 * refusals count on BEARER_REFUSAL_LIMIT per address. Rate-limited per
 * token (MCP_LIMIT), one JSON-RPC message per request (a batch is
 * refused, so the limit counts tool calls). A refusal's 401 points an
 * OAuth client at the metadata when MCP_PUBLIC_URL is set. The path is logged
 * as the pattern (secretPath), so a client that puts a token in the query
 * string never writes it to a log.
 */
export const mcpRoutes: FastifyPluginCallback<
  WebOptions & BearerRefusalLimit
> = (app, options, done) => {
  const {
    db,
    photos,
    cutouts,
    fetcher,
    weather,
    push,
    config,
    logger,
    mcpLogger,
    metrics,
    bearerRefusalLimit,
    refusalSummaries,
  } = options;
  const tools = mcpTools({ weather: weather !== undefined });
  const linkImportLimit = app.createRateLimit(MCP_LINK_IMPORT_LIMIT);
  // With OAuth on, a refusal names its metadata, and a refused token says
  // invalid_token (src/web/oauth/discovery.ts).
  const challenges = {
    missing: mcpChallenge(config.oauth),
    refused: mcpChallenge(config.oauth, { invalidToken: true }),
  };

  const route = {
    config: { surface: 'mcp', secretPath: true },
    // Agent tokens only: a native client's device token is refused here as
    // an unknown one would be (#189).
    onRequest: createBearerGate({
      db,
      logger: mcpLogger,
      label: 'MCP',
      kind: 'mcp',
      refusalLimit: bearerRefusalLimit,
      refusalSummaries,
      // quiet: the gate logs its refusals itself (bearer-gate.ts).
      refusal: (presented) =>
        new HttpError(401, undefined, {
          quiet: true,
          challenge: presented ? challenges.refused : challenges.missing,
        }),
    }),
  } as const;

  app.post(
    MCP_PATH,
    { ...route, config: { ...route.config, rateLimit: MCP_LIMIT } },
    async (request, reply) => {
      const auth = request.accessToken!;
      // One request is one message, so MCP_LIMIT counts tool calls (#667):
      // a JSON-RPC batch (up to the SDK's 100, which the current MCP spec
      // dropped) is refused before anything is built for it.
      if (Array.isArray(request.body)) {
        mcpLogger.warn(
          `MCP batch of ${request.body.length} refused for user ${auth.user.id} (token ${auth.tokenId})`,
        );
        return reply.status(400).send({
          jsonrpc: '2.0',
          error: {
            code: -32600,
            message: 'Batches are not supported: send one message per request.',
          },
          id: null,
        });
      }
      const context: ToolContext = {
        db,
        photos,
        cutouts,
        fetcher,
        push,
        weather,
        webLogger: logger,
        timeZone: config.timeZone,
        userId: auth.user.id,
        tokenId: auth.tokenId,
        scope: auth.scope,
        // `isAllowed` is the plugin's allow list; the count is isExceeded.
        allowLinkImport: async () => {
          const verdict = await linkImportLimit(request);
          if (verdict.isAllowed || !verdict.isExceeded)
            return { allowed: true };
          return { allowed: false, retryAfterSeconds: verdict.ttlInSeconds };
        },
      };
      const { granted, withheld } = scopedTools(tools, auth.scope);
      const called = calledTool(request.body);
      if (called !== undefined && withheld.has(called)) {
        // The SDK answers it as an unknown tool; this line is what tells a
        // prompt-injected write attempt from a typo.
        mcpLogger.warn(
          `MCP ${called} by user ${auth.user.id} (token ${auth.tokenId}): refused (read-only token)`,
        );
        metrics.observeMcpCall(called, { outcome: 'refused' }, 0);
      }
      const server = new McpServer(
        { name: config.appName, version: config.release },
        {
          instructions: auth.scope.readOnly
            ? READ_ONLY_INSTRUCTIONS
            : INSTRUCTIONS,
          maxToolInputElements: MAX_TOOL_INPUT_ELEMENTS,
        },
      );
      registerTools(server, granted, context, {
        logger: mcpLogger,
        metrics,
      });
      const transport = new WebStandardStreamableHTTPServerTransport({
        // Stateless: every request stands alone, nothing is kept between.
        sessionIdGenerator: undefined,
        enableJsonResponse: true,
      });
      try {
        await server.connect(transport);
        const response = await transport.handleRequest(
          new Request(`${requestOrigin(request)}${MCP_PATH}`, {
            method: request.method,
            headers: webHeaders(request),
          }),
          { parsedBody: request.body },
        );
        // Read before closing: closing ends the transport's streams.
        const body = await response.text();
        reply.status(response.status);
        response.headers.forEach((value, name) => {
          // Fastify sets the length of what it sends (compressed or not).
          if (name !== 'content-length') reply.header(name, value);
        });
        return reply.send(body || undefined);
      } finally {
        await server.close();
      }
    },
  );

  // Stateless: no server-to-client stream (GET) and no session to end
  // (DELETE), the SDK's answer for both.
  const notAllowed = async (_request: FastifyRequest, reply: FastifyReply) =>
    reply
      .status(405)
      .header('Allow', 'POST')
      .send({
        jsonrpc: '2.0',
        error: { code: -32000, message: 'Method not allowed.' },
        id: null,
      });
  app.get(MCP_PATH, route, notAllowed);
  app.delete(MCP_PATH, route, notAllowed);
  done();
};

/** The tool a `tools/call` message names, if it is one. */
function calledTool(body: unknown): string | undefined {
  if (typeof body !== 'object' || body === null) return undefined;
  const { method, params } = body as { method?: unknown; params?: unknown };
  if (method !== 'tools/call' || typeof params !== 'object' || !params) {
    return undefined;
  }
  const { name } = params as { name?: unknown };
  return typeof name === 'string' ? name : undefined;
}

/** The request's headers for the SDK's Web Request (repeated ones joined). */
function webHeaders(request: FastifyRequest): Headers {
  const headers = new Headers();
  for (const [name, value] of Object.entries(request.headers)) {
    if (value === undefined) continue;
    headers.set(name, Array.isArray(value) ? value.join(', ') : value);
  }
  return headers;
}
