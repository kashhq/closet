import type { Db } from '../../db/client';
import { unknowablePasswordHash } from '../auth/passwords';
import { normalizeEmail, type AccountRow } from '../auth/queries';
import { isEmailShaped } from '../auth/validation';
import type { IdpFailure, Profiled, SsoProfile } from './idp';
import { createIdentityAccount } from './queries';

/**
 * SSO sign-up (SSO_SIGNUP, owner decision 2026-12-18; sso-design.md rule 2
 * as amended): an identity no account has gets a new account at its first
 * sign-in. The gate is the provider's (the client's authorization policy
 * decides who may sign in to closet at all), so closet adds none. The new
 * account is keyed on (issuer, subject) alone; the provider's email only
 * becomes its login name, and an address an account already holds is
 * refused, never linked (an email is not proof of who holds an account
 * here). Registration's own insert (insertUser) makes the row, so an SSO
 * account is the same as a registered one; its password is one nobody
 * knows (unknowablePasswordHash).
 */

/** The columns a new account takes from the profile. */
export interface NewAccount {
  email: string;
  firstName?: string;
  lastName?: string;
}

/** The user table's name columns are varchar(255). */
const NAME_MAX = 255;
const EMAIL_MAX = 255;

const nameOf = (value: string | undefined): string | undefined => {
  const trimmed = value?.trim().slice(0, NAME_MAX);
  return trimmed ? trimmed : undefined;
};

/**
 * The account the profile describes, or `no_email` when it carries no
 * usable address: none, not email-shaped, too long, or one the provider
 * says is unverified (`email_verified: false`; absent is accepted, since
 * the provider's own user list is where the address came from). Names
 * are `given_name`/`family_name`, else the whole `name` as the first name
 * (never split: a name's parts are not reliably its words).
 */
export function newAccountOf(profile: SsoProfile): NewAccount | 'no_email' {
  const email = normalizeEmail(profile.email ?? '');
  if (
    profile.emailVerified === false ||
    email.length > EMAIL_MAX ||
    !isEmailShaped(email)
  ) {
    return 'no_email';
  }
  const firstName = nameOf(profile.givenName);
  const lastName = nameOf(profile.familyName);
  if (firstName || lastName) return { email, firstName, lastName };
  return { email, firstName: nameOf(profile.name) };
}

/**
 * What a sign-up came to. `created` and `linked-meanwhile` sign in (the
 * latter: the same person's other first sign-in won the race); the rest
 * refuse, worded on the login page.
 */
export type SignUpResult =
  | {
      ok: true;
      outcome: 'created' | 'linked-meanwhile';
      account: AccountRow;
    }
  | { ok: false; refusal: 'no_email' | 'email_taken' }
  | { ok: false; refusal: IdpFailure; detail: string };

/**
 * Reads the person's profile from the provider and creates their account
 * with the identity linked (createIdentityAccount). The password hash is
 * made before the transaction, so no lock is held through bcrypt.
 */
export async function signUp(
  db: Db,
  identity: {
    issuer: string;
    subject: string;
    readProfile: () => Promise<Profiled>;
  },
): Promise<SignUpResult> {
  const profiled = await identity.readProfile();
  if (!profiled.ok) {
    return { ok: false, refusal: profiled.failure, detail: profiled.detail };
  }
  const account = newAccountOf(profiled.profile);
  if (account === 'no_email') return { ok: false, refusal: 'no_email' };
  const written = await createIdentityAccount(db, {
    issuer: identity.issuer,
    subject: identity.subject,
    email: account.email,
    passwordHash: await unknowablePasswordHash(),
    name: { firstName: account.firstName, lastName: account.lastName },
  });
  if (written.outcome === 'email-taken') {
    return { ok: false, refusal: 'email_taken' };
  }
  return { ok: true, ...written };
}
