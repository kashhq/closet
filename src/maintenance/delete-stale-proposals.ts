import type { Writable } from 'node:stream';
import type { Db } from '../db/client';
import type { Logger } from '../logger';
import { findUserByEmail, normalizeEmail } from '../web/auth/queries';
import {
  deleteStaleProposals,
  type StaleProposal,
} from '../web/outfits/stale-proposals';

/**
 * `npm run maintenance:delete-stale-proposals -- <email> [--apply]` (#1395):
 * the agent's outfits still `proposed` whose every piece to buy is gone
 * (set aside, withdrawn, or under a need set aside), for one owner. A dry
 * run by default: it lists them (id, name, session) and writes nothing;
 * `--apply` deletes exactly what the rule still takes, in one owner
 * transaction (staleProposals, src/web/outfits/stale-proposals.ts). Kept
 * apart from the entry point so the integration tier runs it against a
 * scratch database.
 */

export interface DeleteStaleProposalsCommand {
  /** The arguments after the script name: the owner's email, and `--apply`. */
  args: string[];
  db: Db;
  output: Writable;
  errors: Writable;
  logger: Logger;
}

const USAGE =
  'Usage: npm run maintenance:delete-stale-proposals -- <email> [--apply]\n';

/** The whole command; resolves to the exit status: 0 done, 1 refused, 2 usage. */
export async function runDeleteStaleProposals(
  command: DeleteStaleProposalsCommand,
): Promise<number> {
  const { args, db, output, errors, logger } = command;
  const flags = args.filter((arg) => arg.startsWith('--'));
  const [email, ...rest] = args.filter((arg) => !arg.startsWith('--'));
  if (
    !email ||
    rest.length > 0 ||
    flags.some((flag) => flag !== '--apply') ||
    flags.length > 1
  ) {
    errors.write(USAGE);
    return 2;
  }
  const apply = flags.includes('--apply');
  const account = await findUserByEmail(db, normalizeEmail(email));
  if (!account) {
    errors.write('No account uses that address; nothing was read\n');
    return 1;
  }
  const { listed, deleted } = await deleteStaleProposals(
    { db, logger },
    { userId: account.id, surface: 'cli' },
    apply,
  );
  for (const row of listed) output.write(`${line(row)}\n`);
  output.write(
    apply
      ? `Deleted ${deleted.length} of ${listed.length} stale proposals of user ${account.id}.\n`
      : `${listed.length} stale proposals of user ${account.id}; a dry run, nothing deleted. Run again with --apply to delete them.\n`,
  );
  return 0;
}

/** "570\tCanuck contrast\tsession 1 (Earlier suggestions)": tab-separated, for an operator to read or grep. */
function line(row: StaleProposal): string {
  const session =
    row.sessionId === null
      ? 'no session'
      : `session ${row.sessionId} (${row.sessionTitle ?? ''})`;
  return `${row.id}\t${row.name ?? '(untitled)'}\t${session}`;
}
