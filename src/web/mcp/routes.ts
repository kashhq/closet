import { setTimeout as sleep } from 'node:timers/promises';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { WebStandardStreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js';
import type {
  FastifyPluginCallback,
  FastifyReply,
  FastifyRequest,
} from 'fastify';
import { type BearerRefusalLimit, createBearerGate } from '../auth/bearer-gate';
import { HttpError } from '../errors';
import { mcpChallenge } from '../oauth/discovery';
import { MCP_PATH } from '../page-cache';
import type { WebOptions } from '../plugin';
import {
  enforceLimit,
  MCP_LIMIT,
  MCP_LINK_IMPORT_LIMIT,
  type WeatherLimits,
  withinLimit,
} from '../security/rate-limit';
import { requestOrigin } from '../security/origin';
import { INSTRUCTIONS, READ_ONLY_INSTRUCTIONS } from './instructions';
import {
  type LinkImportTurn,
  registerTools,
  scopedTools,
  type ServedFeedback,
  type ToolContext,
} from './tool';
import { mcpTools } from './tools';

/**
 * The longest a link-import call waits for its spent window to end (#1490):
 * beyond it the call answers rate_limited at once, well inside a reverse
 * proxy's usual 60 s read timeout.
 */
const LINK_IMPORT_WAIT_MAX_SECONDS = 30;

// Array elements and object keys one tool call's arguments may hold, checked
// by the SDK before any schema runs (GHSA-46jr-4wx8-v453: unbounded input
// exhausted the heap during validation; the SDK leaves the cap off unless
// set). The largest real call is get_closet_coverage's 40 targets with every
// colour and material, about 2,000; 10,000 leaves room to grow while a 1 MiB
// body of tiny elements (hundreds of thousands) is refused.
export const MAX_TOOL_INPUT_ELEMENTS = 10_000;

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
  WebOptions & BearerRefusalLimit & WeatherLimits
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
    weatherLimits,
    linkImportWait = (ms: number, signal: AbortSignal) =>
      sleep(ms, undefined, { signal }),
  } = options;
  const tools = mcpTools({ weather: weather !== undefined });
  const linkImportLimit = app.createRateLimit(MCP_LINK_IMPORT_LIMIT);
  // `isAllowed` is the plugin's allow list; the count is isExceeded.
  const linkImportTurn = async (
    request: FastifyRequest,
  ): Promise<Exclude<LinkImportTurn, { abandoned: true }>> => {
    const verdict = await linkImportLimit(request);
    if (verdict.isAllowed || !verdict.isExceeded) return { allowed: true };
    return { allowed: false, retryAfterSeconds: verdict.ttlInSeconds };
  };
  // The users with a call waiting out their spent budget: one at a time, so
  // a client's parallel calls never stack up held requests.
  const linkImportWaiters = new Set<number>();
  /**
   * A spent budget waited out once (#1490), then tried again; one still
   * refused (other calls took the new window) is the tool's 429. Refused
   * at once instead while another call of the user's waits, or when the
   * window has more than LINK_IMPORT_WAIT_MAX_SECONDS left (a proxy's read
   * timeout would cut the held call). A client that disconnects during
   * the wait abandons the call: nothing is fetched or written after it.
   * The caller holds no connection or lock here (spendLinkImport's callers).
   */
  const waitedLinkImportTurn = async (
    request: FastifyRequest,
    disconnected: AbortSignal,
  ): Promise<LinkImportTurn> => {
    const turn = await linkImportTurn(request);
    if (turn.allowed) return turn;
    const { id: userId } = request.accessToken!.user;
    const tokenId = request.accessToken!.tokenId;
    if (
      turn.retryAfterSeconds > LINK_IMPORT_WAIT_MAX_SECONDS ||
      linkImportWaiters.has(userId)
    ) {
      mcpLogger.info(
        `MCP link import budget spent for user ${userId} (token ${tokenId}): ${turn.retryAfterSeconds}s left, ${linkImportWaiters.has(userId) ? 'another call waits' : 'too long to wait'}`,
      );
      return turn;
    }
    mcpLogger.info(
      `MCP link import budget spent for user ${userId} (token ${tokenId}): waiting ${turn.retryAfterSeconds}s`,
    );
    linkImportWaiters.add(userId);
    try {
      await linkImportWait(turn.retryAfterSeconds * 1000, disconnected);
    } catch (error) {
      // The production wait rejects only when the signal aborts it.
      if (!disconnected.aborted) throw error;
    } finally {
      linkImportWaiters.delete(userId);
    }
    if (disconnected.aborted) {
      mcpLogger.info(
        `MCP link import wait abandoned for user ${userId} (token ${tokenId}): the client disconnected`,
      );
      return { allowed: false, abandoned: true };
    }
    return linkImportTurn(request);
  };
  // Each token's last served feedback `until` (ToolContext.feedbackServed):
  // one entry per token that read feedback since the boot, a household's few.
  const servedFeedback = new Map<number, string>();
  const feedbackServedBy = (tokenId: number): ServedFeedback => ({
    last: () => servedFeedback.get(tokenId),
    record: (until) => {
      servedFeedback.set(tokenId, until);
    },
  });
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
      // Aborted when the client goes before its answer is sent: the
      // response's close without its end (an ended one closes too).
      const disconnected = new AbortController();
      reply.raw.once('close', () => {
        if (!reply.raw.writableEnded) disconnected.abort();
      });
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
        allowLinkImport: () =>
          waitedLinkImportTurn(request, disconnected.signal),
        weatherBudget: (budget) => {
          // The page's and the API's checker: their user's one budget.
          const count = [
            weatherLimits[budget],
            request,
            { logger, who: `user ${auth.user.id}` },
          ] as const;
          return {
            enforce: () => enforceLimit(...count),
            within: () => withinLimit(...count),
          };
        },
        feedbackServed: feedbackServedBy(auth.tokenId),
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
