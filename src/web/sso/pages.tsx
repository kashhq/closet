import { AccountShell } from '../auth/account-shell';
import {
  ErrorAlert,
  Field,
  Fieldset,
  SubmitButton,
  UsernameTwin,
} from '../auth/form';
import { ssoStartUrl } from '../auth/return-to';
import { ACCOUNT_SECTION_ID, profileSection } from '../auth/urls';
import { PostForm } from '../form';
import { type StringKey, t } from '../i18n';
import { needsNetwork } from '../page-contract';
import type { ViewContext } from '../view-context';
import type { LinkOutcome } from './queries';
import { BREAK_GLASS_PATH, SSO_LINK_PATH } from './urls';

/**
 * Why an SSO sign-in came back to the login page (`?sso=`, the login page
 * words it). `unknown_identity`: the provider knows the person, no account
 * here is linked to them (and SSO_SIGNUP is off); `email_taken`: sign-up
 * found their email on an account here, which it never links;
 * `no_email`: sign-up had no verified address to make the account with;
 * `unavailable`: the provider could not be reached;
 * `denied`: it sent the person back without signing them in (they
 * cancelled); `failed`: anything else (an expired or replayed round trip, a
 * check that failed).
 */
export const SSO_REFUSALS = [
  'unknown_identity',
  'email_taken',
  'no_email',
  'unavailable',
  'denied',
  'failed',
] as const;
export type SsoRefusal = (typeof SSO_REFUSALS)[number];

const REFUSAL_MESSAGES = {
  unknown_identity: 'sso.REFUSED_UNKNOWN_IDENTITY',
  email_taken: 'sso.REFUSED_EMAIL_TAKEN',
  no_email: 'sso.REFUSED_NO_EMAIL',
  unavailable: 'sso.REFUSED_UNAVAILABLE',
  denied: 'sso.REFUSED_DENIED',
  failed: 'sso.REFUSED_FAILED',
} as const satisfies Record<SsoRefusal, StringKey>;

/** A `?sso=` value as a refusal, or undefined for anything else (URL state: never a 400). */
export function ssoRefusalOf(value: unknown): SsoRefusal | undefined {
  return SSO_REFUSALS.find((refusal) => refusal === value);
}

/**
 * The login page's SSO block, above the password form (SSO rule 7): "Sign
 * in with SSO" is the primary action, a plain link (a full-page navigation
 * with the returnTo, never a fetch or a boosted request: the provider is
 * another origin), and the provider is never named. A refusal that came
 * back from the provider is said above it.
 */
export function SsoSignIn(props: { returnTo: string; refusal?: SsoRefusal }) {
  return (
    <>
      {props.refusal && (
        <ErrorAlert message={t(REFUSAL_MESSAGES[props.refusal])} />
      )}
      <a
        href={ssoStartUrl(props.returnTo)}
        class="btn btn-primary w-full"
        hx-boost="false"
        {...needsNetwork(true)}
      >
        {t('sso.SIGN_IN')}
      </a>
    </>
  );
}

/** The login page's notice for a session that ran out (expiredSession; SSO rule 8). */
export function SignedOutNotice() {
  return (
    <div role="status" class="alert alert-info">
      <span>{t('sso.SIGNED_OUT')}</span>
    </div>
  );
}

const LINK_OUTCOME_MESSAGES = {
  linked: 'sso.LINKED',
  'already-linked': 'sso.LINKED',
  'identity-taken': 'sso.LINK_IDENTITY_TAKEN',
  'account-has-identity': 'sso.LINK_ACCOUNT_HAS_IDENTITY',
  'no-account': 'sso.LINK_FAILED',
} as const satisfies Record<LinkOutcome, StringKey>;

/** What the link page can report, from `?outcome=` (URL state). */
export type LinkPageOutcome = LinkOutcome | 'stale' | 'failed';

export function linkPageOutcomeOf(value: unknown): LinkPageOutcome | undefined {
  const outcomes: readonly LinkPageOutcome[] = [
    ...(Object.keys(LINK_OUTCOME_MESSAGES) as LinkOutcome[]),
    'stale',
    'failed',
  ];
  return outcomes.find((outcome) => outcome === value);
}

function linkOutcomeMessage(outcome: LinkPageOutcome): StringKey {
  if (outcome === 'stale') return 'sso.LINK_STALE';
  if (outcome === 'failed') return 'sso.LINK_FAILED';
  return LINK_OUTCOME_MESSAGES[outcome];
}

/**
 * GET /auth/sso/link: linking this account to its identity at the
 * provider (SSO rule 2), opened by hand (no page links here). The current
 * password, then a fresh sign-in at the provider: linking adds a way in,
 * so it is behind the step-up rule like every credential (Auth), and the
 * provider's `auth_time` proves the person signed in there just now.
 */
export function SsoLinkPage(props: {
  ctx: ViewContext;
  linked: boolean;
  outcome?: LinkPageOutcome;
  wrongPassword?: boolean;
}) {
  const { outcome } = props;
  const success = outcome === 'linked' || outcome === 'already-linked';
  return (
    <AccountShell
      ctx={props.ctx}
      title={t('sso.LINK_TITLE')}
      back={profileSection(ACCOUNT_SECTION_ID)}
    >
      {outcome !== undefined &&
        (success ? (
          <div role="status" class="alert alert-success">
            <span>{t(linkOutcomeMessage(outcome))}</span>
          </div>
        ) : (
          <ErrorAlert message={t(linkOutcomeMessage(outcome))} />
        ))}
      {props.linked ? (
        !success && <p class="text-sm text-muted">{t('sso.ALREADY_LINKED')}</p>
      ) : (
        <>
          <p class="text-sm text-muted">{t('sso.LINK_HINT')}</p>
          <PostForm action={SSO_LINK_PATH}>
            <Fieldset legend={t('sso.LINK_TITLE')}>
              <UsernameTwin email={props.ctx.user?.email} />
              <Field
                id="currentPassword"
                label={t('CURRENT_PASSWORD')}
                type="password"
                autocomplete="current-password"
                errors={
                  props.wrongPassword
                    ? [t('WRONG_CURRENT_PASSWORD')]
                    : undefined
                }
              />
              <SubmitButton label={t('sso.LINK_CONTINUE')} />
            </Fieldset>
          </PostForm>
        </>
      )}
    </AccountShell>
  );
}

/**
 * A break-glass link's page (`make break-glass`): one button, so a link
 * preview or a prefetch never spends the code; the post signs in.
 */
export function BreakGlassPage(props: {
  ctx: ViewContext;
  code: string;
  refused?: boolean;
}) {
  return (
    <AccountShell ctx={props.ctx} title={t('sso.BREAK_GLASS_TITLE')}>
      {props.refused ? (
        <ErrorAlert message={t('sso.BREAK_GLASS_REFUSED')} />
      ) : (
        <PostForm action={BREAK_GLASS_PATH} endsSession>
          <input type="hidden" name="code" value={props.code} />
          <p class="text-sm text-muted">{t('sso.BREAK_GLASS_HINT')}</p>
          <SubmitButton label={t('LOGIN')} />
        </PostForm>
      )}
    </AccountShell>
  );
}
