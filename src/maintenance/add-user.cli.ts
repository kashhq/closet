import { runAddUser } from './add-user';
import { runCli } from './cli';

/**
 * `npm run user:add -- <email>`: creates an account (on the NAS:
 * `docker exec -it closet npm run user:add -- <email>`). The password is read
 * from the terminal without echo, or from piped stdin. Exit status 0 added,
 * 1 refused, 2 usage. Reads dist/, so `npm run build` first when developing.
 */
runCli('AddUser', ({ db, logger }) =>
  runAddUser({
    args: process.argv.slice(2),
    db,
    input: process.stdin,
    output: process.stdout,
    errors: process.stderr,
    logger,
  }),
);
