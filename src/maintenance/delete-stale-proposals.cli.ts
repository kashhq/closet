import { runCli } from './cli';
import { runDeleteStaleProposals } from './delete-stale-proposals';

/**
 * `npm run maintenance:delete-stale-proposals -- <email> [--apply]` (#1395):
 * a dry run listing the owner's stale proposals, or with `--apply` their
 * delete (in production: `docker exec closet npm run
 * maintenance:delete-stale-proposals -- <email>`, then again with
 * `--apply` once the list is confirmed). Exit status 0 done, 1 refused, 2
 * usage. Reads dist/, so `npm run build` first when developing.
 */
runCli('DeleteStaleProposals', ({ db, logger }) =>
  runDeleteStaleProposals({
    args: process.argv.slice(2),
    db,
    output: process.stdout,
    errors: process.stderr,
    logger,
  }),
);
