import type { Writable } from 'node:stream';
import type { Db } from '../db/client';
import type { Logger } from '../logger';
import { hashPassword } from '../web/auth/passwords';
import { insertUser, normalizeEmail } from '../web/auth/queries';
import { isEmailAddress } from '../web/auth/validation';
import { t } from '../web/i18n';
import {
  CommandRefused,
  readNewPassword,
  type TerminalInput,
} from './password-input';

/**
 * `npm run user:add -- <email>`: an account for a household member without
 * opening registration. It asks no REGISTRATION mode (whoever runs it holds
 * the host) and leaves the server's gate alone: first-user's open() reads the
 * table until it has seen an account, so this one counts as the first. Apart
 * from the entry point (add-user.cli.ts) for the integration tier.
 */

export interface AddUserCommand {
  /** The arguments after the script name: the email address. */
  args: string[];
  db: Db;
  input: TerminalInput;
  output: Writable;
  errors: Writable;
  logger: Logger;
}

/** The whole command; resolves to the process exit status. */
export async function runAddUser(command: AddUserCommand): Promise<number> {
  const { args, db, input, output, errors, logger } = command;
  if (!args[0] || args.length > 1) {
    errors.write('Usage: npm run user:add -- <email>\n');
    return 2;
  }
  const email = normalizeEmail(args[0]);
  try {
    // Before the prompt: nobody types a password for a mistyped address.
    // 255 is the column's width, and the registration form's cap.
    if (!isEmailAddress(email) || email.length > 255) {
      throw new CommandRefused(`${t('validation.IS_EMAIL')}: ${args[0]}`);
    }
    const password = await readNewPassword(input, output);
    const account = await insertUser(db, email, await hashPassword(password));
    if (!account) {
      throw new CommandRefused(`An account already uses ${email}`);
    }
    logger.info(`User ${account.id} added via CLI`);
    output.write(
      `Added user ${account.id}. They sign in with this password and can change it in Profile. With SSO, link their identity: npm run user:sso -- link <email> <subject>\n`,
    );
    return 0;
  } catch (error) {
    if (!(error instanceof CommandRefused)) throw error;
    errors.write(`${error.message}\n`);
    return 1;
  }
}
