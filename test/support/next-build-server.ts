import type { AddressInfo } from 'node:net';
import { join, resolve } from 'node:path';
import type * as AppModule from '../../src/app';
import type * as ConfigModule from '../../src/config';
import type * as LoggerModule from '../../src/logger';

/**
 * The built app (dist/) keyed by another static set, `argv[2]`: the server of
 * NextBuild.deployStyles (next-build.ts), which forks it and reads the port
 * it sends. A process of its own because Playwright's module loader cannot
 * load dist/. Same environment and database as the server under test; it
 * runs no queue and no timer (createApp, not serve).
 */
const DIST = join(resolve(__dirname, '..', '..'), 'dist');

async function main(staticId: string): Promise<void> {
  const { loadConfig } = (await import(
    join(DIST, 'config.js')
  )) as typeof ConfigModule;
  const { createLogger } = (await import(
    join(DIST, 'logger.js')
  )) as typeof LoggerModule;
  const { createApp } = (await import(
    join(DIST, 'app.js')
  )) as typeof AppModule;
  const config = { ...loadConfig(), LOG_LEVEL: 'error' as const };
  const { app } = await createApp(config, createLogger(config), { staticId });
  await app.listen({ port: 0, host: '127.0.0.1' });
  process.send?.((app.server.address() as AddressInfo).port);
  // The parent going away, however it does, ends this one.
  process.once('disconnect', () => process.exit(0));
}

main(process.argv[2]).catch((error: unknown) => {
  console.error(error);
  process.exit(1);
});
