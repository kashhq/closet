import { sql } from 'drizzle-orm';
import { randomBytes } from 'node:crypto';
import { TOKEN_PREFIX } from '../../credential-names';
import {
  oauthAuthorizationCode,
  personalAccessToken,
  user,
} from '../../db/schema';
import {
  agentTokenNotIdleSql,
  hashToken,
  MAX_ACTIVE_TOKENS,
  tokenEpochCurrentSql,
} from '../auth/personal-tokens';
import type { TokenScope } from '../auth/personal-tokens';
import { type ActionDeps, logOp } from '../op-log';
import type { Actor } from '../sharing/access';
import type { ConsentRequest } from './authorize-request';

/**
 * The one-time authorization code a consent writes (#1290; plan 4.5):
 * `closet_code_` + 32 random bytes, so scrubSecrets' `closet_` shape
 * already filters it from any text. Stored only as its hash.
 */
export const CODE_PREFIX = `${TOKEN_PREFIX}code_`;
/** RFC 6749 4.1.2 recommends at most ten minutes; the exchange is at once. */
export const CODE_LIFETIME_SECONDS = 2 * 60;

export interface Consent {
  request: ConsentRequest;
  /** MCP_PUBLIC_URL: the resource the code, and so its grant, is for. */
  resource: string;
  /** "Name this connection", already displayText'd. */
  name: string;
  scope: TokenScope;
  /**
   * Who consented, as verified: the full hash checkSignIn verified the
   * password against (the password consent), or the credential epoch read
   * in the statement that resolved the identity provider's linked identity
   * (the SSO consent, findIdentityAccount; #1484).
   */
  verified: { password: string } | { credentialEpoch: number };
}

export type ConsentResult =
  | { granted: true; code: string }
  | { granted: false; reason: 'credentials-changed' | 'too-many' };

/**
 * Writes the code in one statement that is also its checks: the password
 * still the one verified, or the credential epoch still the one the
 * identity was resolved with (a new password or a bump committed since
 * writes nothing), stamped with the account's credential epoch (so a bump
 * committed after is caught at the exchange, #1291, #1484) and Agent Access not full, counting the
 * user's live agent tokens but their grant from this same client, which
 * the exchange's mint replaces, and any grant idle past its days
 * (agentTokenNotIdleSql, on the app's clock that stamps them). Unlocked: the mint rechecks both under the
 * user's lock (createToken), so this only spares a code that cannot mint.
 */
export async function grantConsent(
  { db, logger }: ActionDeps,
  actor: Actor,
  consent: Consent,
): Promise<ConsentResult> {
  const { request, scope, verified } = consent;
  const unchangedSql =
    'password' in verified
      ? sql`${user.password} = ${verified.password}`
      : sql`${user.credentialEpoch} = ${verified.credentialEpoch}`;
  const code = `${CODE_PREFIX}${randomBytes(32).toString('base64url')}`;
  const { rows } = await db.execute<{
    unchanged: boolean;
    active: number;
    code_id: number | null;
  }>(sql`
    with account as (
      select ${user.id} as id,
        ${unchangedSql} as unchanged,
        ${user.credentialEpoch} as epoch,
        (select count(*)::int from ${personalAccessToken}
          where ${personalAccessToken.userId} = ${user.id}
            and ${personalAccessToken.kind} = 'mcp'
            and ${personalAccessToken.revokedAt} is null
            and ${personalAccessToken.oauthClientId} is distinct from ${request.clientId}
            and ${tokenEpochCurrentSql}
            and ${agentTokenNotIdleSql(new Date())}) as active
      from ${user} where ${user.id} = ${actor.userId}
    ), code as (
      insert into ${oauthAuthorizationCode} (code_hash, user_id, client_id,
        redirect_uri, code_challenge, resource, name, read_only,
        own_wardrobe_only, credential_epoch, expires_at)
      select ${hashToken(code)}, account.id, ${request.clientId},
        ${request.redirectUri}, ${request.codeChallenge}, ${consent.resource},
        ${consent.name}, ${scope.readOnly}, ${scope.ownWardrobeOnly},
        account.epoch, now() + make_interval(secs => ${CODE_LIFETIME_SECONDS})
      from account where account.unchanged and account.active < ${MAX_ACTIVE_TOKENS}
      returning id
    )
    select account.unchanged, account.active, (select id from code) as code_id
    from account
  `);
  const [row] = rows;
  if (!row?.unchanged) {
    return { granted: false, reason: 'credentials-changed' };
  }
  if (row.code_id === null) return { granted: false, reason: 'too-many' };
  logOp(logger, actor, 'oauth.consent.granted', {
    codeId: row.code_id,
    clientHost: new URL(request.clientId).hostname,
    redirectHost: new URL(request.redirectUri).hostname,
    readOnly: scope.readOnly,
    ownWardrobeOnly: scope.ownWardrobeOnly,
  });
  return { granted: true, code };
}
