import type { Writable } from 'node:stream';
import type { Db } from '../db/client';
import type { Logger } from '../logger';
import { setPassword } from '../web/auth/passwords';
import {
  findUserByEmail,
  normalizeEmail,
  type SessionsEnded,
} from '../web/auth/queries';
import {
  CommandRefused,
  readNewPassword,
  type TerminalInput,
} from './password-input';

/**
 * `npm run user:set-password -- <email>`: the recovery path for a locked-out
 * account, since there is no password reset by email. The logic lives here,
 * apart from the entry point (set-password.cli.ts), so the integration tier
 * can run it against a scratch database with a piped password.
 */

/**
 * Sets the password of the account behind `email` (compared as login does,
 * case-insensitively) through the same path as the change-password form, so
 * every existing session of that account is signed out. No device is making
 * the change, so every push subscription of the account goes too.
 */
async function setPasswordByEmail(
  db: Db,
  email: string,
  password: string,
): Promise<SessionsEnded> {
  const account = await findUserByEmail(db, normalizeEmail(email));
  if (!account) throw new CommandRefused(`No account uses ${email}`);
  return setPassword(db, account.id, password);
}

export interface SetPasswordCommand {
  /** The arguments after the script name: the email address. */
  args: string[];
  db: Db;
  input: TerminalInput;
  output: Writable;
  errors: Writable;
  logger: Logger;
}

/** The whole command; resolves to the process exit status. */
export async function runSetPassword(
  command: SetPasswordCommand,
): Promise<number> {
  const { args, db, input, output, errors, logger } = command;
  const email = args[0];
  if (!email || args.length > 1) {
    errors.write('Usage: npm run user:set-password -- <email>\n');
    return 2;
  }
  try {
    const password = await readNewPassword(input, output);
    const { account, revokedTokens, revokedDevices, revokedInvites } =
      await setPasswordByEmail(db, email, password);
    logger.info(
      `Password set for user ${account.id} via CLI: ${revokedTokens.mcp} MCP tokens, ${revokedTokens.device} device tokens, ${revokedDevices} push devices and ${revokedInvites} unanswered invites revoked`,
    );
    output.write(
      `Password set for user ${account.id}; every existing session of that account is signed out, and its access tokens, push subscriptions and unanswered invites are revoked.\n`,
    );
    return 0;
  } catch (error) {
    if (!(error instanceof CommandRefused)) throw error;
    errors.write(`${error.message}\n`);
    return 1;
  }
}
