import type { FastifyPluginCallbackTypebox } from '@fastify/type-provider-typebox';
import { Type } from '@sinclair/typebox';
import type { FastifyReply, FastifyRequest } from 'fastify';
import { LOGIN_PATH } from '../auth/login-path';
import { verifyPassword } from '../auth/passwords';
import { RETURN_TO_PARAM, signInReturnTo } from '../auth/return-to';
import { sessionUserId } from '../auth/require-session';
import { sessionAccount, startSession } from '../auth/session';
import { Password } from '../auth/validation';
import type { WebOptions } from '../plugin';
import { renderPage } from '../render';
import { allowFormTarget } from '../security/csp';
import { ACCOUNT_LIMIT, SIGN_IN_LIMIT } from '../security/rate-limit';
import { viewContext } from '../view-context';
import { redeemBreakGlassCode } from './break-glass';
import type { Identified, IdentityProvider } from './idp';
import {
  findIdentityAccount,
  hasIdentity,
  linkIdentity,
  subjectPrefix,
} from './queries';
import {
  BreakGlassPage,
  linkPageOutcomeOf,
  type LinkPageOutcome,
  type SsoRefusal,
  SsoLinkPage,
} from './pages';
import { signUp } from './sign-up';
import type { SsoPurpose } from './transaction';
import {
  BREAK_GLASS_PATH,
  SSO_CALLBACK_PATH,
  SSO_LINK_PATH,
  SSO_REFUSAL_PARAM,
  SSO_START_PATH,
} from './urls';

/**
 * A step-up's `auth_time` may be this much older than the round trip's
 * start (whole seconds on both sides, and two hosts' clocks): SSO rule 3's
 * check, as finplat's oidc_login.
 */
const AUTH_TIME_SKEW_SECONDS = 5;

/** Every answer here is a sign-in step: never stored, never in the access line whole. */
const SIGN_IN_STEP = { public: true, secretPath: true } as const;

const StartQuery = Type.Object({
  [RETURN_TO_PARAM]: Type.Optional(Type.Unknown()),
});

// The provider's answer: every parameter is read by openid-client from the
// URL itself; the schema only keeps a repeated or oversized one out.
const CallbackQuery = Type.Object({
  code: Type.Optional(Type.String({ maxLength: 2048 })),
  state: Type.Optional(Type.String({ maxLength: 2048 })),
  iss: Type.Optional(Type.String({ maxLength: 2048 })),
  error: Type.Optional(Type.String({ maxLength: 256 })),
});

const LinkQuery = Type.Object({ outcome: Type.Optional(Type.Unknown()) });
const LinkBody = Type.Object({ currentPassword: Password });

const BreakGlassParams = Type.Object({
  code: Type.String({ maxLength: 256 }),
});
const BreakGlassBody = Type.Object({ code: Type.String({ maxLength: 256 }) });

/** The login page with a refusal to word, coming back to `returnTo`. */
function refusedUrl(refusal: SsoRefusal, returnTo: string): string {
  const query = new URLSearchParams({ [SSO_REFUSAL_PARAM]: refusal });
  if (returnTo !== '/') query.set(RETURN_TO_PARAM, returnTo);
  return `${LOGIN_PATH}?${query}`;
}

function noStore(reply: FastifyReply): FastifyReply {
  return reply.header('Cache-Control', 'no-store');
}

/**
 * SSO (src/web/sso/AGENTS.md): sign-in through the identity provider, the
 * signed-in step-up link, and break-glass. Registered by webPlugin; the
 * provider's routes only when SSO_ISSUER is set (`options.sso`), the
 * break-glass page always (it is the recovery for any sign-in).
 */
export const ssoRoutes: FastifyPluginCallbackTypebox<WebOptions> = (
  app,
  { db, tokens, logger, sso, ssoTransactions, config },
  done,
) => {
  const siteOrigin = new URL(config.siteUrl).origin;
  const siteHost = new URL(config.siteUrl).host;

  app.get(
    `${BREAK_GLASS_PATH}/:code`,
    { config: SIGN_IN_STEP, schema: { params: BreakGlassParams } },
    async (request, reply) =>
      renderPage(
        noStore(reply),
        <BreakGlassPage ctx={viewContext(reply)} code={request.params.code} />,
      ),
  );

  // The code is spent here, never on the GET (a link preview or prefetch
  // must not burn it). No epoch or version changes (break-glass.ts).
  app.post(
    BREAK_GLASS_PATH,
    {
      config: { ...SIGN_IN_STEP, rateLimit: SIGN_IN_LIMIT },
      schema: { body: BreakGlassBody },
    },
    async (request, reply) => {
      const account = await redeemBreakGlassCode(db, request.body.code);
      if (!account) {
        logger.warn(
          'Break-glass sign-in refused: unknown, used or expired code',
        );
        return renderPage(
          noStore(reply),
          <BreakGlassPage ctx={viewContext(reply)} code="" refused />,
          { status: 410 },
        );
      }
      startSession(request, reply, account.id, tokens.issue(account));
      logger.warn(`User ${account.id} signed in by break-glass`);
      return reply.redirect('/', 303);
    },
  );

  if (sso) registerProviderRoutes(sso);
  done();

  function registerProviderRoutes(idp: IdentityProvider) {
    const who = (subject: string) =>
      `issuer ${idp.issuer}, sub ${subjectPrefix(subject)}, client ${idp.clientId}`;

    /**
     * The callback's URL as the provider built it: the registered redirect
     * URI (SITE_URL's origin, never the Host a proxy passed) with the query
     * the browser arrived with.
     */
    const callbackUrl = (request: FastifyRequest): URL => {
      const url = new URL(SSO_CALLBACK_PATH, siteOrigin);
      url.search = new URL(request.url, siteOrigin).search;
      return url;
    };

    /** Seals a transaction and sends the browser to the provider. */
    const toProvider = async (
      reply: FastifyReply,
      purpose: SsoPurpose,
      stepUp: boolean,
    ): Promise<URL | undefined> => {
      const secrets = idp.newSecrets();
      const url = await idp.authorizationUrl(secrets, { stepUp });
      if (!(url instanceof URL)) return undefined;
      ssoTransactions.begin(reply, {
        secrets,
        purpose,
        requestedAt: Math.floor(Date.now() / 1000),
      });
      return url;
    };

    // A sign-in starts on SITE_URL's origin, the only one the provider
    // sends back to: from another name (the HTTP twin) it moves there
    // first, so the transaction cookie and the session land where the
    // callback runs.
    app.get(
      SSO_START_PATH,
      {
        config: { ...SIGN_IN_STEP, rateLimit: SIGN_IN_LIMIT },
        schema: { querystring: StartQuery },
      },
      async (request, reply) => {
        noStore(reply);
        // The host alone: a protocol misread behind a proxy missing from
        // TRUSTED_PROXIES would otherwise send the start to itself forever.
        if (request.host !== siteHost) {
          logger.info(
            `SSO sign-in start on ${request.host}: moved to SITE_URL's origin first`,
          );
          return reply.redirect(`${siteOrigin}${request.url}`, 302);
        }
        const returnTo = signInReturnTo(request.query[RETURN_TO_PARAM]);
        const url = await toProvider(
          reply,
          { kind: 'sign-in', returnTo },
          false,
        );
        if (!url) {
          logger.warn(
            `SSO sign-in not started: issuer ${idp.issuer} unreachable`,
          );
          return reply.redirect(refusedUrl('unavailable', returnTo), 302);
        }
        return reply.redirect(url.href, 302);
      },
    );

    app.get(
      SSO_CALLBACK_PATH,
      {
        config: { ...SIGN_IN_STEP, rateLimit: SIGN_IN_LIMIT },
        schema: { querystring: CallbackQuery },
      },
      async (request, reply) => {
        noStore(reply);
        const transaction = ssoTransactions.end(
          request,
          reply,
          request.query.state,
        );
        if (!transaction) {
          logger.info('SSO callback refused: no live transaction cookie');
          return reply.redirect(refusedUrl('failed', '/'), 302);
        }
        const { purpose } = transaction;
        const identified = await idp.identify(
          callbackUrl(request),
          transaction.secrets,
        );
        if (purpose.kind === 'link') {
          return finishLink(request, reply, identified, {
            userId: purpose.userId,
            requestedAt: transaction.requestedAt,
          });
        }
        const { returnTo } = purpose;
        if (!identified.ok) {
          logger.info(
            `SSO sign-in refused (${identified.failure}: ${identified.detail}), issuer ${idp.issuer}, client ${idp.clientId}`,
          );
          return reply.redirect(
            refusedUrl(
              identified.failure === 'invalid' ? 'failed' : identified.failure,
              returnTo,
            ),
            302,
          );
        }
        const linked = await findIdentityAccount(
          db,
          idp.issuer,
          identified.subject,
        );
        if (!linked && !idp.signUp) {
          logger.warn(
            `SSO sign-in refused: no account is linked to ${who(identified.subject)}`,
          );
          return reply.redirect(refusedUrl('unknown_identity', returnTo), 302);
        }
        const account =
          linked ?? (await signUpAccount(identified, returnTo, reply));
        if (!account) return reply;
        // A new token is a new session (rule 1's rotation): whatever this
        // browser held, expired or another account's, is replaced.
        const replaced = startSession(
          request,
          reply,
          account.id,
          tokens.issue(account, 'sso'),
        );
        logger.info(
          `User ${account.id} signed in by SSO (${who(identified.subject)})${replaced === undefined ? '' : `, replacing user ${replaced}'s session`}`,
        );
        return reply.redirect(returnTo, 302);
      },
    );

    /**
     * SSO_SIGNUP's half of the callback (sign-up.ts): the new account for
     * an identity no account has, or undefined once the refusal's redirect
     * is set on `reply`. Logs the outcome by user id and the identity's
     * prefix, never the email.
     */
    const signUpAccount = async (
      identified: Extract<Identified, { ok: true }>,
      returnTo: string,
      reply: FastifyReply,
    ) => {
      const { subject } = identified;
      const result = await signUp(db, {
        issuer: idp.issuer,
        subject,
        readProfile: identified.readProfile,
      });
      if (result.ok) {
        logger.info(
          result.outcome === 'created'
            ? `User ${result.account.id} created by SSO sign-up (${who(subject)})`
            : `SSO sign-up found user ${result.account.id} linked meanwhile (${who(subject)})`,
        );
        return result.account;
      }
      switch (result.refusal) {
        case 'email_taken':
          logger.warn(
            `SSO sign-up refused: the email belongs to an account here, never linked by email (${who(subject)}); link it with user:sso if it is theirs`,
          );
          break;
        case 'no_email':
          logger.warn(
            `SSO sign-up refused: the provider sent no verified email (${who(subject)})`,
          );
          break;
        default:
          logger.info(
            `SSO sign-up refused (${result.refusal}: ${result.detail}): userinfo failed (${who(subject)})`,
          );
      }
      const refusal = result.refusal === 'invalid' ? 'failed' : result.refusal;
      reply.redirect(refusedUrl(refusal, returnTo), 302);
      return undefined;
    };

    /**
     * The step-up link's callback half: the session that began it, a
     * provider sign-in no older than the round trip, and only then the
     * link (one identity per account per issuer, linkIdentity).
     */
    const finishLink = async (
      request: FastifyRequest,
      reply: FastifyReply,
      identified: Identified,
      { userId, requestedAt }: { userId: number; requestedAt: number },
    ) => {
      const back = (outcome: LinkPageOutcome) =>
        reply.redirect(`${SSO_LINK_PATH}?outcome=${outcome}`, 302);
      if (request.auth?.user.id !== userId) {
        logger.warn(
          `SSO link refused for user ${userId}: the callback's session is not the one that began it`,
        );
        return back('failed');
      }
      if (!identified.ok) {
        logger.info(
          `SSO link refused for user ${userId} (${identified.failure}: ${identified.detail})`,
        );
        return back('failed');
      }
      const { authTime, subject } = identified;
      if (
        authTime === undefined ||
        authTime < requestedAt - AUTH_TIME_SKEW_SECONDS
      ) {
        logger.warn(
          `SSO link refused for user ${userId}: auth_time ${authTime ?? 'missing'} is before the step-up began (${requestedAt}), ${who(subject)}`,
        );
        return back('stale');
      }
      const outcome = await linkIdentity(db, {
        userId,
        issuer: idp.issuer,
        subject,
      });
      const line = `SSO link for user ${userId}: ${outcome} (${who(subject)}, by step-up)`;
      if (outcome === 'linked' || outcome === 'already-linked') {
        logger.info(line);
      } else {
        logger.warn(line);
      }
      return back(outcome);
    };

    /**
     * The link page's post ends at the provider (its 303), and Chromium
     * holds a submission's redirects to the page's form-action: the
     * provider's origin is allowed beside 'self' (allowFormTarget). The
     * issuer's origin, which serves the authorization endpoint at the
     * household's provider; a provider whose endpoint is elsewhere would
     * need its discovered origin here.
     */
    const linkPage = (
      reply: FastifyReply,
      props: {
        linked: boolean;
        outcome?: LinkPageOutcome;
        wrongPassword?: boolean;
      },
    ) => {
      allowFormTarget(reply, new URL(idp.issuer));
      return renderPage(
        noStore(reply),
        <SsoLinkPage ctx={viewContext(reply)} {...props} />,
        { status: props.wrongPassword ? 400 : 200 },
      );
    };

    app.get(
      SSO_LINK_PATH,
      { schema: { querystring: LinkQuery } },
      async (request, reply) =>
        linkPage(reply, {
          linked: await hasIdentity(db, sessionUserId(request), idp.issuer),
          outcome: linkPageOutcomeOf(request.query.outcome),
        }),
    );

    // Behind the current password (the step-up rule: a link adds a way
    // in), then the provider's fresh sign-in. Only an account with no
    // identity at this issuer gets this far; changing one is the CLI's.
    app.post(
      SSO_LINK_PATH,
      {
        config: { rateLimit: ACCOUNT_LIMIT, checksPassword: true },
        schema: { body: LinkBody },
      },
      async (request, reply) => {
        const userId = sessionUserId(request);
        const { password } = sessionAccount(request);
        if (!(await verifyPassword(request.body.currentPassword, password))) {
          logger.info(
            `SSO link refused for user ${userId}: wrong current password`,
          );
          return linkPage(reply, { linked: false, wrongPassword: true });
        }
        if (await hasIdentity(db, userId, idp.issuer)) {
          return linkPage(reply, { linked: true });
        }
        const url = await toProvider(reply, { kind: 'link', userId }, true);
        if (!url) {
          logger.warn(
            `SSO link not started for user ${userId}: issuer ${idp.issuer} unreachable`,
          );
          return reply.redirect(`${SSO_LINK_PATH}?outcome=failed`, 303);
        }
        logger.info(`SSO link step-up started for user ${userId}`);
        return reply.redirect(url.href, 303);
      },
    );
  }
};
