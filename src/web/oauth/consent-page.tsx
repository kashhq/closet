import { AccountShell } from '../auth/account-shell';
import {
  ErrorAlert,
  Field,
  Fieldset,
  ScopeToggle,
  SubmitButton,
} from '../auth/form';
import { MAX_ACTIVE_TOKENS } from '../auth/personal-tokens';
import { Card } from '../card';
import { PostForm } from '../form';
import { t, tAround } from '../i18n';
import type { ViewContext } from '../view-context';
import {
  type ConsentRequest,
  isLoopbackRedirect,
  NAME_MAX,
} from './authorize-request';
import { AUTHORIZE_PATH } from './discovery';

/**
 * The consent page (#1290; plan 4.4), in the agent app's browser sheet: the
 * redirect's host is the headline, the line the user must read (MCP's
 * MUST); the client's name is only what it calls itself, attributed and
 * never in Closet's voice, since its document is self-asserted. Read-only
 * and own-wardrobe-only by default whatever the client asked. No session is
 * read or kept. With SSO on (#1484) Allow confirms at the identity provider
 * ("Allow: you'll confirm with SSO"), the email and password collapsed
 * beneath for an account not yet linked (rule-7 debt); off, the email and
 * password every time.
 */

/** Why the page is shown again. */
export type ConsentRefusal =
  | 'credentials'
  | 'full'
  | 'sso-required'
  | 'sso-unavailable'
  | 'sso-too-large';
export interface ConsentFormState {
  email?: string;
  name?: string;
  writes?: boolean;
  ownWardrobeOnly?: boolean;
}

export function ConsentPage(props: {
  ctx: ViewContext;
  request: ConsentRequest;
  /** The signed request (consent-token.ts), the POST's one trusted input. */
  field: string;
  form: ConsentFormState;
  refusal?: ConsentRefusal;
  /** SSO is on: Allow goes to the identity provider first. */
  sso: boolean;
}) {
  const { request, form } = props;
  const redirectHost = new URL(request.redirectUri).hostname;
  const clientHost = new URL(request.clientId).hostname;
  const loopback = isLoopbackRedirect(request.redirectUri);
  const [before, after] = tAround('oauth.SENDS_TO', 'host', {
    appName: props.ctx.appName,
  });
  return (
    <AccountShell ctx={props.ctx} title={t('oauth.TITLE')}>
      {/* The column's blocks, in reading order: who asks; a refusal; Allow's
          form (what the connection may do and its name, a card; the
          credentials, framed as the sign-in frames them; Allow); Deny. */}
      <div class="flex flex-col gap-2">
        <p class="text-lg">
          {before}
          <strong>{redirectHost}</strong>
          {after}
        </p>
        <p class="text-sm text-muted">
          {t('oauth.CALLS_ITSELF', {
            name: request.clientName,
            host: clientHost,
          })}
        </p>
        {loopback ? (
          <div role="status" class="alert alert-info">
            <span>{t('oauth.LOOPBACK')}</span>
          </div>
        ) : (
          clientHost !== redirectHost && (
            <div role="alert" class="alert alert-warning">
              <span>
                {t('oauth.HOST_MISMATCH', {
                  listed: clientHost,
                  host: redirectHost,
                })}
              </span>
            </div>
          )
        )}
      </div>
      {props.refusal === 'credentials' && (
        <ErrorAlert message={t('LOGIN_FAILED')} />
      )}
      {props.refusal === 'full' && (
        <ErrorAlert message={t('oauth.FULL', { max: MAX_ACTIVE_TOKENS })} />
      )}
      {props.refusal === 'sso-required' && (
        <ErrorAlert message={t('oauth.SSO_REQUIRED')} />
      )}
      {props.refusal === 'sso-unavailable' && (
        <ErrorAlert message={t('oauth.SSO_UNAVAILABLE')} />
      )}
      {props.refusal === 'sso-too-large' && (
        <ErrorAlert message={t('oauth.SSO_TOO_LARGE')} />
      )}
      <PostForm action={AUTHORIZE_PATH} class="flex flex-col gap-3">
        {/* With SSO the two Allow buttons say which: no hidden decision. */}
        <ConsentField
          field={props.field}
          decision={props.sso ? undefined : 'allow'}
        />
        <Card variant="content" bodyClass="p-4 gap-4">
          <fieldset class="flex flex-col gap-2">
            <legend class="mb-2 text-sm font-semibold">
              {t('oauth.SCOPE')}
            </legend>
            {request.writeRequested && (
              <ScopeToggle
                name="writes"
                label={t('agentAccess.WRITES')}
                hint={t('agentAccess.WRITES_HINT')}
                checked={form.writes === true}
              />
            )}
            <ScopeToggle
              name="ownWardrobeOnly"
              label={t('agentAccess.OWN_ONLY')}
              hint={t('agentAccess.OWN_ONLY_HINT')}
              checked={form.ownWardrobeOnly ?? true}
            />
          </fieldset>
          <label class="flex flex-col gap-1">
            <span class="text-sm font-semibold">{t('oauth.NAME')}</span>
            <input
              type="text"
              name="name"
              class="input input-bordered w-full"
              value={form.name ?? request.clientName}
              maxlength={NAME_MAX}
              autocomplete="off"
              required
            />
          </label>
        </Card>
        {props.sso ? (
          <>
            {/* The fields' `required` is the password's: SSO needs none
                (an empty name is the client's, server side). */}
            <button
              type="submit"
              name="decision"
              value="allow-sso"
              class="btn btn-primary"
              formnovalidate
            >
              {t('oauth.ALLOW_SSO')}
            </button>
            <details
              class="collapse-arrow collapse"
              open={
                props.refusal === 'credentials' ||
                props.refusal === 'sso-required'
              }
            >
              <summary class="collapse-title text-sm text-muted">
                {t('sso.USE_PASSWORD')}
              </summary>
              <div class="collapse-content flex flex-col gap-3">
                <Card variant="inset" class="p-4">
                  <Fieldset
                    legend={t('oauth.CONFIRM', { appName: props.ctx.appName })}
                    bare
                  >
                    <Field
                      id="email"
                      label={t('EMAIL')}
                      type="email"
                      autocomplete="username"
                      value={form.email}
                    />
                    <Field
                      id="password"
                      label={t('PASSWORD')}
                      type="password"
                      autocomplete="current-password"
                    />
                  </Fieldset>
                </Card>
                <button
                  type="submit"
                  name="decision"
                  value="allow"
                  class="btn btn-outline"
                >
                  {t('oauth.ALLOW')}
                </button>
              </div>
            </details>
          </>
        ) : (
          <>
            <Card variant="inset" class="p-4">
              <Fieldset
                legend={t('oauth.CONFIRM', { appName: props.ctx.appName })}
                bare
              >
                <Field
                  id="email"
                  label={t('EMAIL')}
                  type="email"
                  autocomplete="username"
                  value={form.email}
                />
                <Field
                  id="password"
                  label={t('PASSWORD')}
                  type="password"
                  autocomplete="current-password"
                />
              </Fieldset>
            </Card>
            <SubmitButton label={t('oauth.ALLOW')} />
          </>
        )}
      </PostForm>
      {/* Its own form: Allow's fields are required, and Deny needs none. */}
      <PostForm action={AUTHORIZE_PATH}>
        <ConsentField field={props.field} decision="deny" />
        <button type="submit" class="btn btn-ghost w-full">
          {t('oauth.DENY')}
        </button>
      </PostForm>
    </AccountShell>
  );
}

function ConsentField(props: {
  field: string;
  decision: 'allow' | 'deny' | undefined;
}) {
  return (
    <>
      <input type="hidden" name="consent" value={props.field} />
      {props.decision && (
        <input type="hidden" name="decision" value={props.decision} />
      )}
    </>
  );
}

/**
 * A request the consent cannot take. Before the redirect URI is proven
 * there is nowhere safe to send the user, so no link; after, a link the
 * user taps back to the client carrying the error (never a redirect of our
 * own: the client's document is self-asserted, so its redirect URIs are
 * anyone's, decisions 2026-11-28).
 */
export function ConsentErrorPage(props: {
  ctx: ViewContext;
  message: string;
  returnTo?: string;
}) {
  return (
    <AccountShell ctx={props.ctx} title={t('oauth.ERROR_TITLE')}>
      <p>{props.message}</p>
      {props.returnTo !== undefined && (
        <a href={props.returnTo} class="btn btn-outline" hx-boost="false">
          {t('oauth.RETURN_TO', { host: new URL(props.returnTo).hostname })}
        </a>
      )}
    </AccountShell>
  );
}
