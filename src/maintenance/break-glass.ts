import type { Writable } from 'node:stream';
import type { Db } from '../db/client';
import type { Logger } from '../logger';
import { findUserByEmail, normalizeEmail } from '../web/auth/queries';
import {
  BREAK_GLASS_LIFETIME_SECONDS,
  mintBreakGlassCode,
} from '../web/sso/break-glass';

/**
 * `npm run user:break-glass -- <email>` (`make break-glass ACCOUNT=<email>`;
 * on the host: `docker exec closet npm run user:break-glass -- <email>`):
 * prints a one-time sign-in URL for the account, good for 10 minutes
 * (src/web/sso/break-glass.ts, SSO rule 7). The URL goes to the operator's
 * terminal only, never to the log: the log line names the account alone.
 * Exit status 0 minted, 1 refused (no such account), 2 usage.
 */
export interface BreakGlassCommand {
  args: string[];
  db: Db;
  siteUrl: string;
  output: Writable;
  errors: Writable;
  logger: Logger;
}

export async function runBreakGlass(
  command: BreakGlassCommand,
): Promise<number> {
  const { args, db, siteUrl, output, errors, logger } = command;
  const email = args[0];
  if (!email || args.length > 1) {
    errors.write('Usage: npm run user:break-glass -- <email>\n');
    return 2;
  }
  const account = await findUserByEmail(db, normalizeEmail(email));
  if (!account) {
    errors.write(`No account uses ${email}\n`);
    return 1;
  }
  const { url } = await mintBreakGlassCode(db, account.id, siteUrl);
  logger.warn(`Break-glass code minted for user ${account.id}`);
  output.write(
    `One-time sign-in for user ${account.id}, good once for the next ${BREAK_GLASS_LIFETIME_SECONDS / 60} minutes:\n${url}\n`,
  );
  return 0;
}
