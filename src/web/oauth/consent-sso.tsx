import type { FastifyReply, FastifyRequest } from 'fastify';
import { MAX_ACTIVE_TOKENS } from '../auth/personal-tokens';
import { type StringKey, t } from '../i18n';
import type { WebOptions } from '../plugin';
import { NotServed } from '../refusals';
import { renderPage } from '../render';
import type { Identified, IdentityProvider } from '../sso/idp';
import { findIdentityAccount } from '../sso/queries';
import { freshStepUp, identityLabel } from '../sso/round-trip';
import type { ConsentChoices } from '../sso/transaction';
import { viewContext } from '../view-context';
import { displayText, NAME_MAX, redirectWith } from './authorize-request';
import { grantConsent } from './codes';
import { ConsentErrorPage } from './consent-page';

/**
 * The SSO consent's second half (#1484, draft PD-0026; src/web/oauth/
 * AGENTS.md): the identity provider's callback for a consent's Allow
 * (src/web/sso/routes.tsx hands it the round trip). The consent page's
 * signed field again, a provider sign-in no older than the Allow (the
 * step-up's `auth_time`), an identity linked to an account, then the code,
 * stamped with the credential epoch read with that identity, and the one
 * redirect of the flow, to the client with `code`, `state` and `iss`. Every
 * refusal is the consent's 400 page with a "Return to <host>" link carrying
 * `access_denied`, never a redirect of ours (PD-0018). Completing a
 * consent signs nobody in to closet: the callback reads no session and
 * sets none.
 */
export async function finishSsoConsent(
  { config, db, logger, consentTokens }: WebOptions,
  idp: IdentityProvider,
  reply: FastifyReply,
  request: FastifyRequest,
  round: {
    identified: Identified;
    choices: ConsentChoices;
    requestedAt: number;
  },
) {
  const log = logger.child({ logger: 'OAuth' });
  const { oauth } = config;
  if (oauth === undefined) {
    throw new NotServed({ logDetail: 'OAuth off (MCP_PUBLIC_URL unset)' });
  }
  // Defence in depth, as the consent's own routes: never on the MCP host.
  const mcpHost = new URL(oauth.resource).host;
  if (request.host === mcpHost && mcpHost !== new URL(config.siteUrl).host) {
    throw new NotServed({ logDetail: 'the SSO consent on the MCP host' });
  }
  // The callback's URL carries the provider's code and state.
  reply.header('Referrer-Policy', 'no-referrer');
  const refusal = (message: StringKey, returnTo?: string) =>
    renderPage(
      reply,
      <ConsentErrorPage
        ctx={{ ...viewContext(reply), user: undefined }}
        message={t(message)}
        returnTo={returnTo}
      />,
      { status: 400 },
    );

  const verified = consentTokens.verify(round.choices.field);
  if (!verified.ok) {
    log.warn(`SSO consent refused: a ${verified.reason} request field`);
    return refusal(
      verified.reason === 'expired' ? 'oauth.EXPIRED' : 'oauth.INVALID',
    );
  }
  const consent = verified.request;
  const clientHost = new URL(consent.clientId).hostname;
  const toClient = (params: { code: string } | { error: string }) =>
    redirectWith(consent.redirectUri, {
      ...params,
      state: consent.state,
      iss: oauth.issuer,
    });
  const denied = toClient({ error: 'access_denied' });

  const { identified } = round;
  if (!identified.ok) {
    log.info(
      `SSO consent for ${clientHost} refused (${identified.failure}: ${identified.detail})`,
    );
    return refusal(SSO_FAILURES[identified.failure], denied);
  }
  if (!freshStepUp(identified.authTime, round.requestedAt)) {
    log.warn(
      `SSO consent for ${clientHost} refused: auth_time ${identified.authTime ?? 'missing'} is before the Allow (${round.requestedAt}), ${identityLabel(idp, identified.subject)}`,
    );
    return refusal('oauth.SSO_STALE', denied);
  }
  const account = await findIdentityAccount(db, idp.issuer, identified.subject);
  if (!account) {
    log.warn(
      `SSO consent for ${clientHost} refused: no account is linked to ${identityLabel(idp, identified.subject)}`,
    );
    return refusal('oauth.SSO_UNKNOWN_IDENTITY', denied);
  }
  const { choices } = round;
  const result = await grantConsent(
    { db, logger },
    { userId: account.id, surface: 'page' },
    {
      request: consent,
      resource: oauth.resource,
      name: displayText(choices.name, NAME_MAX) || consent.clientName,
      scope: {
        readOnly: !(consent.writeRequested && choices.writes),
        ownWardrobeOnly: choices.ownWardrobeOnly,
      },
      verified: { credentialEpoch: account.credentialEpoch },
    },
  );
  if (!result.granted) {
    log.warn(`SSO consent for user ${account.id} refused: ${result.reason}`);
    return result.reason === 'too-many'
      ? renderPage(
          reply,
          <ConsentErrorPage
            ctx={{ ...viewContext(reply), user: undefined }}
            message={t('oauth.FULL', { max: MAX_ACTIVE_TOKENS })}
            returnTo={denied}
          />,
          { status: 400 },
        )
      : refusal('oauth.SSO_FAILED', denied);
  }
  log.info(
    `SSO consent for user ${account.id} to ${clientHost} (${identityLabel(idp, identified.subject)})`,
  );
  return reply.redirect(toClient({ code: result.code }), 303);
}

/** A provider failure as the consent's refusal says it. */
const SSO_FAILURES = {
  denied: 'oauth.SSO_DENIED',
  unavailable: 'oauth.SSO_UNAVAILABLE',
  invalid: 'oauth.SSO_FAILED',
} as const satisfies Record<string, StringKey>;
