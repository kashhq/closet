import { runBreakGlass } from './break-glass';
import { runCli } from './cli';

/**
 * `npm run user:break-glass -- <email>`: a one-time sign-in URL for the
 * account (src/maintenance/break-glass.ts). Reads dist/, so `npm run build`
 * first when developing.
 */
runCli('BreakGlass', ({ db, config, logger }) =>
  runBreakGlass({
    args: process.argv.slice(2),
    db,
    siteUrl: config.SITE_URL,
    output: process.stdout,
    errors: process.stderr,
    logger,
  }),
);
