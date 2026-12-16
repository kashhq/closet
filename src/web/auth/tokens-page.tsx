import { Card } from '../card';
import { todayIn } from '../../calendar-date';
import { relativeDay } from '../date-labels';
import { t } from '../i18n';
import { SettingsPage } from '../layout/settings-page';
import { CopyableText } from '../share/share-button';
import type { ViewContext } from '../view-context';
import { PostForm } from '../form';
import { Field, ScopeToggle, UsernameTwin } from './form';
import { AGENT_ACCESS_SECTION_ID } from './urls';
import {
  idleExpired,
  MAX_ACTIVE_TOKENS,
  OAUTH_IDLE_DAYS,
  TOKEN_NAME_MAX,
  type TokenListing,
  type TokenScope,
} from './personal-tokens';

/**
 * /auth/tokens, the profile's "Agent access" (#33): personal access tokens
 * for the MCP endpoint. A new token is shown once, in the answer to the
 * create form (a native post, never cached), with the command that connects
 * Claude Code; the list shows each token's name, prefix and scope (#701:
 * chosen in the form, read-only unless ticked, never changed after). With
 * OAuth on, "Connect an app" gives the public address an app that signs in
 * adds (#1356); its grant then joins the list. The
 * redesign moves this into a Profile section (docs/plans/2026-09-26-redesign.md).
 */

type TokenNotice = 'revoked' | 'revoke-gone' | 'name-required' | 'too-many';

const ERROR_NOTICE = {
  'name-required': 'agentAccess.NAME_REQUIRED',
  'too-many': 'agentAccess.TOO_MANY',
} as const;

export interface TokensPageProps {
  ctx: ViewContext;
  tokens: TokenListing[];
  /** APP_TIMEZONE: dates are the household's. */
  timeZone: string;
  /** What an OAuth grant's idle expiry is judged against (idleExpired). */
  now: Date;
  /** The token just created: its only showing. */
  created?: { name: string; token: string };
  notice?: TokenNotice;
  /** A refused create: the name and scope as chosen and the password's message (never the password). */
  form?: { name: string; scope: TokenScope; passwordError?: string };
  /**
   * MCP_PUBLIC_URL, the address an app that signs in (OAuth) adds; absent
   * with OAuth off. A static token's command keeps SITE_URL's /mcp.
   */
  oauthMcpUrl?: string;
}

/** The MCP endpoint on the canonical name (SITE_URL), for the connect command. */
function mcpUrl(siteUrl: string): string {
  return new URL('/mcp', siteUrl).toString();
}

/**
 * Who an OAuth grant is, in place of a prefix: the host of its client's
 * metadata document, the one part of it the person recognizes. The column
 * holds a URL the consent proved, so it parses.
 */
function clientHost(token: TokenListing): string {
  return token.oauthClientId
    ? new URL(token.oauthClientId).host
    : `${token.prefix}…`;
}

function connectCommand(siteUrl: string, token: string): string {
  return `claude mcp add --transport http closet ${mcpUrl(siteUrl)} --header "Authorization: Bearer ${token}"`;
}

/** What a token may do, as the list says it: its scope's words, joined. */
function scopeText(scope: TokenScope): string {
  const words = [
    t(scope.readOnly ? 'agentAccess.READ_ONLY' : 'agentAccess.READ_WRITE'),
  ];
  if (scope.ownWardrobeOnly) words.push(t('agentAccess.OWN_WARDROBE_ONLY'));
  return words.join(' · ');
}

/**
 * The create form's scope (#701): both off unless a refused create brings
 * back what was chosen, so a token is read-only with every wardrobe unless
 * asked.
 */
function ScopeFields({ scope }: { scope?: TokenScope }) {
  return (
    <fieldset class="flex flex-col gap-2 py-1" data-token-scope>
      <legend class="text-sm mb-1">{t('agentAccess.SCOPE')}</legend>
      <ScopeToggle
        name="writes"
        label={t('agentAccess.WRITES')}
        hint={t('agentAccess.WRITES_HINT')}
        checked={scope?.readOnly === false}
      />
      <ScopeToggle
        name="ownWardrobeOnly"
        label={t('agentAccess.OWN_ONLY')}
        hint={t('agentAccess.OWN_ONLY_HINT')}
        checked={scope?.ownWardrobeOnly === true}
      />
    </fieldset>
  );
}

/** Each value the page hands over, with the same Copy button. */
function Copyable(props: { value: string; size: 'xs' | 'sm'; name: string }) {
  return <CopyableText {...props} label={t('agentAccess.COPY')} />;
}

/** OAuth's way in (#1356): the address to add, and what happens next. */
function ConnectApp({ url }: { url: string }) {
  return (
    <Card variant="content" class="mb-6" bodyClass="gap-2" id="connect-app">
      <h2 class="card-title text-lg">{t('agentAccess.CONNECT_APP')}</h2>
      <Copyable value={url} size="sm" name={t('agentAccess.MCP_ADDRESS')} />
      <p class="text-sm text-muted">{t('agentAccess.CONNECT_APP_HOW')}</p>
    </Card>
  );
}

function TokenAlert({ notice }: { notice: TokenNotice }) {
  if (notice === 'revoked' || notice === 'revoke-gone') {
    return (
      <div role="status" class="alert alert-success mb-4">
        <span>
          {t(
            notice === 'revoked'
              ? 'agentAccess.REVOKED'
              : 'agentAccess.ALREADY_REVOKED',
          )}
        </span>
      </div>
    );
  }
  return (
    <div role="alert" class="alert alert-error mb-4">
      <span>{t(ERROR_NOTICE[notice], { max: MAX_ACTIVE_TOKENS })}</span>
    </div>
  );
}

export function TokensPage(props: TokensPageProps) {
  const { ctx, tokens, created, timeZone } = props;
  // The household's days, said as every page says a past day (#1400: these
  // were ISO dates): "today", "3 days ago", "Tue, Sep 29".
  const today = todayIn(timeZone, props.now);
  const day = (instant: Date) => relativeDay(todayIn(timeZone, instant), today);
  // An OAuth grant idle past its days is refused everywhere and never
  // counts against the cap (mintToken), but stays listed until revoked.
  const tokenUse = (token: TokenListing) => {
    if (idleExpired(token, props.now)) {
      return t('agentAccess.IDLE_EXPIRED', { days: OAUTH_IDLE_DAYS });
    }
    return token.lastUsedAt
      ? t('agentAccess.LAST_USED', { day: day(token.lastUsedAt) })
      : t('agentAccess.NEVER_USED');
  };
  return (
    <SettingsPage
      ctx={ctx}
      title={t('agentAccess.TITLE')}
      section={AGENT_ACCESS_SECTION_ID}
      formPage
      body={{}}
    >
      <p class="text-sm text-muted mb-6">{t('agentAccess.INTRO')}</p>

      {props.notice && <TokenAlert notice={props.notice} />}

      {created && (
        <Card variant="content" class="mb-6" bodyClass="gap-3" id="new-token">
          <h2 class="card-title text-lg">{created.name}</h2>
          <p class="text-sm text-warning">{t('agentAccess.SHOWN_ONCE')}</p>
          <Copyable
            value={created.token}
            size="sm"
            name={t('agentAccess.TOKEN')}
          />
          <p class="text-sm">{t('agentAccess.CONNECT')}</p>
          <Copyable
            value={connectCommand(ctx.siteUrl, created.token)}
            size="xs"
            name={t('agentAccess.CONNECT_COMMAND')}
          />
        </Card>
      )}

      {props.oauthMcpUrl && <ConnectApp url={props.oauthMcpUrl} />}

      <Card variant="content" class="mb-6" bodyClass="">
        <h2 class="card-title text-lg">{t('agentAccess.NEW')}</h2>
        <p class="text-sm text-muted">{t('agentAccess.PASSWORD_WHY')}</p>
        <PostForm action="/auth/tokens" class="flex flex-col gap-2">
          <UsernameTwin email={ctx.user?.email} />
          <label class="flex flex-col gap-1">
            <span class="text-sm">{t('agentAccess.NAME')}</span>
            <input
              type="text"
              name="name"
              class="input input-bordered input-sm w-full"
              placeholder={t('agentAccess.NAME_PLACEHOLDER')}
              value={props.form?.name}
              maxlength={TOKEN_NAME_MAX}
              autocomplete="off"
              required
            />
          </label>
          <ScopeFields scope={props.form?.scope} />
          <Field
            id="currentPassword"
            label={t('CURRENT_PASSWORD')}
            type="password"
            autocomplete="current-password"
            errors={
              props.form?.passwordError ? [props.form.passwordError] : undefined
            }
          />
          <button type="submit" class="btn btn-primary btn-sm self-start">
            {t('agentAccess.CREATE')}
          </button>
        </PostForm>
      </Card>

      <Card variant="content" bodyClass="">
        <h2 class="card-title text-lg">{t('agentAccess.YOUR_TOKENS')}</h2>
        {tokens.length === 0 ? (
          <p class="text-sm text-muted">{t('agentAccess.NONE')}</p>
        ) : (
          <ul class="divide-y divide-base-200">
            {tokens.map((token) => (
              <li class="py-3 flex items-center justify-between gap-2">
                <div class="flex flex-col gap-1 min-w-0">
                  <span class="font-medium truncate">{token.name}</span>
                  <span class="text-xs" data-scope>
                    {scopeText(token)}
                  </span>
                  <span class="text-xs text-muted">
                    <code>{clientHost(token)}</code>{' '}
                    {t('agentAccess.CREATED_ON', {
                      day: day(token.createdAt),
                    })}
                    {' · '}
                    {tokenUse(token)}
                  </span>
                </div>
                <PostForm
                  action={`/auth/tokens/${token.id}/revoke`}
                  confirm={t('agentAccess.REVOKE_CONFIRM', {
                    name: token.name,
                  })}
                >
                  <button type="submit" class="btn btn-ghost btn-xs text-error">
                    {t('agentAccess.REVOKE')}
                  </button>
                </PostForm>
              </li>
            ))}
          </ul>
        )}
      </Card>
    </SettingsPage>
  );
}
