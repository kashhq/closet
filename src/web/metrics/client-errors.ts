import type { FastifyPluginCallbackTypebox } from '@fastify/type-provider-typebox';
import { Type } from '@sinclair/typebox';
import { sessionUserId } from '../auth/require-session';
import type { WebOptions } from '../plugin';
import { CLIENT_ERROR_LIMIT } from '../security/rate-limit';
import { readBeaconBodies } from './beacon';

/**
 * `POST /errors/client` (#117), registered only with SENTRY_DSN: the pages'
 * uncaught script errors and unhandled rejections from public/js/errors.js,
 * forwarded to Bugsink (ErrorTracker.captureClientError, tagged `client`).
 * Session-only (the layout loads the script on signed-in pages), CSRF-checked
 * like every POST, per-user rate-limited (CLIENT_ERROR_LIMIT), capped at
 * CLIENT_ERROR_MAX_BYTES before the body is read, and validated: a route
 * must be a template the app has (anything else is sent as `unknown`, so no
 * URL or id becomes a tag), and a build only by its name's shape.
 */

/** A report's largest body: a full message and stack, JSON-escaped, fit. */
const CLIENT_ERROR_MAX_BYTES = 16 * 1024;
// public/js/errors.js cuts a report to these before sending.
const MAX_MESSAGE = 1000;
const MAX_STACK = 8000;

/**
 * What src/build-info.ts names a build (a static id, a 7-char sha,
 * `gate-<n>`, `dev`): a tag on the event, so only its shape is checked.
 */
const BuildName = Type.String({ pattern: '^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$' });

const ClientErrorBody = Type.Object({
  message: Type.String({ minLength: 1, maxLength: MAX_MESSAGE }),
  stack: Type.Optional(Type.String({ maxLength: MAX_STACK })),
  route: Type.Optional(Type.String({ minLength: 1, maxLength: 200 })),
  /** The page's static build (<html data-asset-version>). */
  assetVersion: Type.Optional(BuildName),
  // What a page rendered before #1521 sends instead, from a device's cache.
  release: Type.Optional(BuildName),
});

export const clientErrorRoutes: FastifyPluginCallbackTypebox<WebOptions> = (
  app,
  { errors, metrics, logger },
  done,
) => {
  readBeaconBodies(app, CLIENT_ERROR_MAX_BYTES);

  app.post(
    '/errors/client',
    {
      bodyLimit: CLIENT_ERROR_MAX_BYTES,
      config: { rateLimit: CLIENT_ERROR_LIMIT },
      schema: { body: ClientErrorBody },
    },
    async (request, reply) => {
      const { message, stack, route, assetVersion, release } = request.body;
      const known = route !== undefined && metrics.hasRoute(route);
      const userId = sessionUserId(request);
      errors.captureClientError(
        {
          message,
          stack,
          route: known ? route : undefined,
          assetVersion,
          release,
        },
        userId,
      );
      // Never the message: it is the page's text, not ours.
      logger.info(
        `Client error from user ${userId} on ${known ? route : 'an unknown route'}: sent to the error tracker`,
      );
      return reply.status(204).send();
    },
  );

  done();
};
