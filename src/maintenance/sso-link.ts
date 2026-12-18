import type { Writable } from 'node:stream';
import type { Db } from '../db/client';
import type { Logger } from '../logger';
import { findUserByEmail, normalizeEmail } from '../web/auth/queries';
import {
  linkIdentity,
  listIdentities,
  subjectPrefix,
  unlinkIdentity,
} from '../web/sso/queries';

/**
 * `npm run user:sso -- link <email> <subject> | unlink <email> | list`
 * (SSO rule 2): the operator's way to link an account to its identity at
 * the provider named by SSO_ISSUER, or to remove one. The subject is the
 * provider's opaque identifier for the person (Authelia: `authelia storage
 * user identifiers export`), never an email. Unlinking also ends every
 * session, device token and push subscription of the account (the
 * identity may have opened them). Exit status 0 done, 1 refused, 2 usage.
 */
export interface SsoLinkCommand {
  args: string[];
  db: Db;
  /** SSO_ISSUER; undefined when SSO is off, which refuses link and unlink. */
  issuer: string | undefined;
  output: Writable;
  errors: Writable;
  logger: Logger;
}

const USAGE =
  'Usage: npm run user:sso -- link <email> <subject> | unlink <email> | list\n';

export async function runSsoLink(command: SsoLinkCommand): Promise<number> {
  const { args, issuer, errors } = command;
  const [action, email, subject] = args;
  if (action === 'list' && args.length === 1) return list(command);
  const linking = action === 'link' && args.length === 3;
  const unlinking = action === 'unlink' && args.length === 2;
  if (!email || (!linking && !unlinking)) {
    errors.write(USAGE);
    return 2;
  }
  if (issuer === undefined) {
    errors.write('SSO is off: set SSO_ISSUER (and its client) first\n');
    return 1;
  }
  const account = await findUserByEmail(command.db, normalizeEmail(email));
  if (!account) {
    errors.write(`No account uses ${email}\n`);
    return 1;
  }
  return linking
    ? link(command, account.id, issuer, subject)
    : unlink(command, account.id, issuer);
}

async function list({ db, output }: SsoLinkCommand): Promise<number> {
  const rows = await listIdentities(db);
  for (const row of rows) {
    output.write(
      `${row.email ?? `user ${row.userId}`}\t${row.issuer}\t${row.subject}\t${row.createdAt.toISOString()}\n`,
    );
  }
  if (rows.length === 0) output.write('No linked identities\n');
  return 0;
}

async function link(
  { db, output, errors, logger }: SsoLinkCommand,
  userId: number,
  issuer: string,
  subject: string,
): Promise<number> {
  const outcome = await linkIdentity(db, { userId, issuer, subject });
  const line = `SSO link for user ${userId}: ${outcome} (issuer ${issuer}, sub ${subjectPrefix(subject)}, by CLI)`;
  if (outcome === 'linked' || outcome === 'already-linked') {
    logger.info(line);
    output.write(
      `${outcome === 'linked' ? 'Linked' : 'Already linked'}: user ${userId} at ${issuer}\n`,
    );
    return 0;
  }
  logger.warn(line);
  errors.write(
    outcome === 'identity-taken'
      ? 'That subject is linked to another account: unlink it there first\n'
      : `User ${userId} already has another identity at ${issuer}: unlink it first\n`,
  );
  return 1;
}

async function unlink(
  { db, output, errors, logger }: SsoLinkCommand,
  userId: number,
  issuer: string,
): Promise<number> {
  if (!(await unlinkIdentity(db, userId, issuer))) {
    errors.write(`User ${userId} has no identity at ${issuer}\n`);
    return 1;
  }
  logger.warn(
    `SSO identity unlinked for user ${userId} (issuer ${issuer}, by CLI): its sessions and device tokens ended`,
  );
  output.write(
    `Unlinked user ${userId} from ${issuer}; its sessions, device tokens and push subscriptions are ended.\n`,
  );
  return 0;
}
