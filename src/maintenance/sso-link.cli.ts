import { runCli } from './cli';
import { runSsoLink } from './sso-link';

/**
 * `npm run user:sso -- link <email> <subject> | unlink <email> | list`
 * (src/maintenance/sso-link.ts). Reads dist/, so `npm run build` first when
 * developing.
 */
runCli('SsoLink', ({ db, config, logger }) =>
  runSsoLink({
    args: process.argv.slice(2),
    db,
    issuer: config.SSO_ISSUER,
    output: process.stdout,
    errors: process.stderr,
    logger,
  }),
);
