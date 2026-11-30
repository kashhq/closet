import type { FastifyPluginCallbackTypebox } from '@fastify/type-provider-typebox';
import { Type } from '@sinclair/typebox';
import type { FastifyReply } from 'fastify';
import { t } from '../i18n';
import type { WebOptions } from '../plugin';
import { renderPage } from '../render';
import { RowId } from '../schemas';
import { ACCOUNT_LIMIT } from '../security/rate-limit';
import { actorOf } from '../sharing/access';
import { viewContext } from '../view-context';
import {
  createToken,
  listTokens,
  revokeToken,
  TOKEN_NAME_MAX,
  type TokenListing,
  type TokenScope,
} from './personal-tokens';
import { verifyPassword } from './passwords';
import { sessionUserId } from './require-session';
import { sessionAccount } from './session';
import { DevicesPage } from './pages';
import { TokensPage, type TokensPageProps } from './tokens-page';
import { DEVICES_PATH, revokeNotice, TOKENS_PATH } from './urls';
import { Password } from './validation';

const TokensQuery = Type.Object({
  // Navigation state from the revoke redirect (1: revoked, 0: nothing to
  // revoke); anything else shows nothing.
  revoked: Type.Optional(Type.String()),
});

// A longer name is a 400 (the input carries the same maxlength); a blank one
// re-renders the page with a message.
// The scope's two checkboxes (#701), each absent unless ticked: a token
// that may write and one confined to the user's own wardrobe are asked
// for, so a form posted without them mints the narrowest read.
const CreateTokenBody = Type.Object({
  name: Type.String({ maxLength: TOKEN_NAME_MAX }),
  currentPassword: Password,
  writes: Type.Optional(Type.Literal('on')),
  ownWardrobeOnly: Type.Optional(Type.Literal('on')),
});

const TokenParams = Type.Object({ id: RowId });

/**
 * The profile's "Agent access" (#33): create, list and revoke the MCP
 * endpoint's personal access tokens (src/web/auth/personal-tokens.ts, kind
 * `mcp`), and revoke the profile's Devices (kind `device`, #189; minted by
 * a native client's sign-in, never here). Every form is a native post
 * (PostForm). A token's scope (#701: read-only unless "can make changes"
 * is ticked, optionally own wardrobe only) is chosen here and never changed
 * after: a wider one is a new token. Creating needs the current password (a token is a credential
 * that survives signing out) and answers the page with the token in it,
 * once, and `no-store`, so no cache keeps it; rate-limited like the other
 * routes that check the password. Revoking needs no password: it only
 * narrows access. A revoke that finds nothing to revoke (a stale tab's
 * second tap, an id that is not the caller's) lands on the same page with a
 * notice, never an error page, and alike for every such id.
 */
export const tokenRoutes: FastifyPluginCallbackTypebox<WebOptions> = (
  app,
  { db, config, logger },
  done,
) => {
  // What every render of Agent Access shares: the household's clock, and the
  // address an app that signs in adds (MCP_PUBLIC_URL), absent with OAuth off.
  const tokensPage = (
    reply: FastifyReply,
    props: Pick<TokensPageProps, 'tokens' | 'notice' | 'form' | 'created'>,
  ) => (
    <TokensPage
      ctx={viewContext(reply)}
      timeZone={config.timeZone}
      now={new Date()}
      oauthMcpUrl={config.oauth?.resource}
      {...props}
    />
  );

  app.get(
    TOKENS_PATH,
    { schema: { querystring: TokensQuery } },
    async (request, reply) =>
      renderPage(
        reply,
        tokensPage(reply, {
          tokens: await listTokens(db, sessionUserId(request), 'mcp'),
          notice: revokeNotice(request.query.revoked),
        }),
      ),
  );

  app.post(
    TOKENS_PATH,
    {
      config: { rateLimit: ACCOUNT_LIMIT, checksPassword: true },
      schema: { body: CreateTokenBody },
    },
    async (request, reply) => {
      const userId = sessionUserId(request);
      const name = request.body.name.trim();
      const scope: TokenScope = {
        readOnly: request.body.writes === undefined,
        ownWardrobeOnly: request.body.ownWardrobeOnly !== undefined,
      };
      // The form again with what was typed, the password never echoed.
      // `tokens`: the list when the caller already read it (createToken's).
      const refuse = async ({
        notice,
        passwordError,
        tokens,
      }: {
        notice?: 'name-required' | 'too-many';
        passwordError?: string;
        tokens?: TokenListing[];
      }) =>
        renderPage(
          reply,
          tokensPage(reply, {
            tokens: tokens ?? (await listTokens(db, userId, 'mcp')),
            notice,
            form: { name: request.body.name, scope, passwordError },
          }),
          { status: 400 },
        );
      if (!name) return refuse({ notice: 'name-required' });

      // Step-up, as for every route that hands out or changes a credential:
      // a token outlives signing out, so a borrowed unlocked phone or a
      // stolen cookie must not be enough to mint one.
      const { password } = sessionAccount(request);
      if (!(await verifyPassword(request.body.currentPassword, password))) {
        logger.info(`Token refused for user ${userId}: wrong current password`);
        return refuse({ passwordError: t('WRONG_CURRENT_PASSWORD') });
      }

      const result = await createToken({ db, logger }, actorOf(request), {
        kind: 'mcp',
        name,
        scope,
        verified: { password },
        address: request.ip,
      });
      if (!result.created) {
        logger.warn(`Token refused for user ${userId}: ${result.reason}`);
        // The password moved between the check and the mint: ask for the
        // one in force now (whoever changed it signed this session out, so
        // the next request is the login page anyway).
        return result.reason === 'password-changed'
          ? refuse({ passwordError: t('agentAccess.PASSWORD_CHANGED') })
          : refuse({ notice: result.reason, tokens: result.tokens });
      }
      // The only time the token exists in a response: nothing may store it.
      reply.header('Cache-Control', 'no-store');
      return renderPage(
        reply,
        tokensPage(reply, {
          tokens: result.tokens,
          created: { name, token: result.token },
        }),
      );
    },
  );

  app.post(
    `${TOKENS_PATH}/:id/revoke`,
    { schema: { params: TokenParams } },
    async (request, reply) => {
      const { id } = request.params;
      const revoked = await revokeToken(
        { db, logger },
        actorOf(request),
        'mcp',
        id,
      );
      return reply.redirect(`${TOKENS_PATH}?revoked=${revoked ? 1 : 0}`, 303);
    },
  );

  // Profile › Devices (#728): the native clients signed in, and the
  // revoke redirect's notice.
  app.get(
    DEVICES_PATH,
    { schema: { querystring: TokensQuery } },
    async (request, reply) =>
      renderPage(
        reply,
        <DevicesPage
          ctx={viewContext(reply)}
          tokens={await listTokens(db, sessionUserId(request), 'device')}
          timeZone={config.timeZone}
          now={new Date()}
          notice={revokeNotice(request.query.revoked)}
        />,
      ),
  );

  // Profile › Devices: a native client's sign-in, revoked from the web.
  app.post(
    `${DEVICES_PATH}/:id/revoke`,
    { schema: { params: TokenParams } },
    async (request, reply) => {
      const { id } = request.params;
      const revoked = await revokeToken(
        { db, logger },
        actorOf(request),
        'device',
        id,
      );
      return reply.redirect(`${DEVICES_PATH}?revoked=${revoked ? 1 : 0}`, 303);
    },
  );

  done();
};
