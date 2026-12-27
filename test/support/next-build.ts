import { fork } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import {
  createServer,
  type IncomingMessage,
  request as upstreamRequest,
  type ServerResponse,
} from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { type ManifestEntry, staticBuildId } from '../../src/static-build';
import { APP_ORIGIN } from './e2e-session';

/**
 * The app on an origin of its own, where a spec can deploy a new build of
 * the service worker (test/sw-update.spec.ts). A reverse proxy in front of
 * Playwright's server: everything passes through untouched (the Host
 * header included, so the same-origin check and redirects name the proxy)
 * until `deploy()`, after which `/sw.js` answers the server's worker with a
 * few lines appended. The browser's own update check then finds new bytes
 * at the same URL, as it does after a real deploy.
 *
 * Why a proxy: neither `context.route` nor CDP's Fetch domain sees the
 * browser fetching a registered worker's script to check for an update, so
 * no route can change what that check finds. And being its own origin
 * (another port of localhost) gives the spec a worker registration no other
 * spec shares, while the session cookie (localhost, any port) carries over.
 */
export interface NextBuild {
  /** `http://localhost:<port>`: open the app here. */
  origin: string;
  /**
   * From now on `/sw.js` is a new build, whose worker answers `TEST_BUILD`
   * with the returned id (`controllingBuild`).
   */
  deploy(): string;
  /**
   * deploy(), for a build that also changed one CSS rule (#1522): the pages
   * come from a second server of the same dist/ and database, keyed by the
   * new static set's id, `/bundle.css` has one more rule, and the worker's
   * manifest names its new revision. Returns the id the pages name too.
   */
  deployStyles(): Promise<{ build: string; staticId: string }>;
  /** Every path asked of the proxy, in order. */
  requests: string[];
  /**
   * The server's status for each warm request (`X-Closet-Warm`) through the
   * proxy, in order, keyed by the request's URL and whether it asked for a
   * fragment: what the worker's refetch was answered, a 304 included, which
   * its own route sees only as the request.
   */
  warmAnswers: WarmAnswer[];
  close(): Promise<void>;
}

interface WarmAnswer {
  url: string;
  fragment: boolean;
  status: number;
  /** Bytes of body sent, as compressed. */
  bodyBytes: number;
}

const NEW_RULE = '\n.sw-update-next-build{color:inherit}\n';

interface NextServer {
  port: number;
  staticId: string;
  /** The server's worker with the new bundle.css's revision in its manifest. */
  worker: string;
  close(): void;
}

/** The second server of deployStyles, on the environment's own configuration. */
async function startNextServer(worker: string): Promise<NextServer> {
  const revision = randomUUID().replaceAll('-', '');
  const changed = worker.replace(
    /(\{"revision":")[^"]+(","url":"bundle\.css"\})/,
    `$1${revision}$2`,
  );
  const manifest = [
    ...changed.matchAll(/\{"revision":"[^"]+","url":"[^"]+"\}/g),
  ].map(([entry]) => JSON.parse(entry) as ManifestEntry);
  if (changed === worker || manifest.length < 2) {
    throw new Error('no precache manifest found in /sw.js');
  }
  const staticId = staticBuildId(manifest);
  const child = fork(join(__dirname, 'next-build-server.ts'), [staticId], {
    execArgv: ['-r', 'ts-node/register/transpile-only'],
  });
  const port = await new Promise<number>((resolve, reject) => {
    child.once('message', (message) => resolve(Number(message)));
    child.once('exit', (code) =>
      reject(new Error(`next-build-server exited with ${code}`)),
    );
  });
  return { port, staticId, worker: changed, close: () => child.kill() };
}

export async function startNextBuild(): Promise<NextBuild> {
  const upstream = new URL(APP_ORIGIN);
  let build: string | undefined;
  let nextServer: NextServer | undefined;
  const warmAnswers: WarmAnswer[] = [];
  const requests: string[] = [];

  const server = createServer((req, res) => {
    const path = new URL(req.url ?? '/', 'http://proxy').pathname;
    requests.push(path);
    const forward = (headers: IncomingMessage['headers']) =>
      upstreamRequest({
        host: nextServer ? '127.0.0.1' : upstream.hostname,
        port: nextServer?.port ?? upstream.port,
        method: req.method,
        path: req.url,
        headers,
      });
    const failed = (error: Error) => {
      if (!res.headersSent) res.writeHead(502);
      res.end(String(error));
    };

    const deployed = build;
    if (nextServer && path === '/sw.js' && deployed !== undefined) {
      sendNewBuild(res, 200, nextServer.worker, deployed);
      return;
    }
    if (nextServer && path === '/bundle.css') {
      const headers = { ...req.headers };
      delete headers['accept-encoding'];
      const proxied = forward(headers);
      proxied.on('response', (answer) => {
        void readBody(answer).then((css) => {
          res.writeHead(answer.statusCode ?? 502, {
            'content-type': 'text/css; charset=utf-8',
          });
          res.end(css + NEW_RULE);
        });
      });
      proxied.on('error', failed);
      proxied.end();
      return;
    }
    if (deployed !== undefined && path === '/sw.js') {
      // Uncompressed, to append to it.
      const headers = { ...req.headers };
      delete headers['accept-encoding'];
      const proxied = forward(headers);
      proxied.on('response', (answer) => {
        void readBody(answer).then((body) =>
          sendNewBuild(res, answer.statusCode ?? 502, body, deployed),
        );
      });
      proxied.on('error', failed);
      proxied.end();
      return;
    }

    const proxied = forward(req.headers);
    proxied.on('response', (answer) => {
      if (req.headers['x-closet-warm'] !== undefined) {
        const warm: WarmAnswer = {
          url: req.url ?? '/',
          fragment: req.headers['hx-request'] === 'true',
          status: answer.statusCode ?? 0,
          bodyBytes: 0,
        };
        warmAnswers.push(warm);
        answer.on('data', (chunk: Buffer) => {
          warm.bodyBytes += chunk.length;
        });
      }
      res.writeHead(answer.statusCode ?? 502, answer.headers);
      answer.pipe(res);
    });
    proxied.on('error', failed);
    req.pipe(proxied);
  });

  await new Promise<void>((resolve) =>
    server.listen(0, 'localhost', () => resolve()),
  );
  const { port } = server.address() as AddressInfo;

  return {
    origin: `http://localhost:${port}`,
    deploy() {
      build = `build-${randomUUID()}`;
      return build;
    },
    async deployStyles() {
      const answer = await fetch(`${APP_ORIGIN}/sw.js`);
      nextServer = await startNextServer(await answer.text());
      build = `build-${randomUUID()}`;
      return { build, staticId: nextServer.staticId };
    },
    requests,
    warmAnswers,
    async close() {
      server.closeAllConnections();
      await new Promise<void>((resolve, reject) =>
        server.close((error) => (error ? reject(error) : resolve())),
      );
      nextServer?.close();
    },
  };
}

async function readBody(answer: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of answer) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks).toString('utf8');
}

function sendNewBuild(
  res: ServerResponse,
  status: number,
  worker: string,
  build: string,
) {
  if (status !== 200) {
    res.writeHead(status);
    res.end(worker);
    return;
  }
  // Appended after the minified bundle: one more message the worker
  // answers, so a spec can tell which build controls a page.
  const body = `${worker}
self.addEventListener('message', (event) => {
  if (event.data && event.data.type === 'TEST_BUILD' && event.ports[0]) {
    event.ports[0].postMessage(${JSON.stringify(build)});
  }
});
`;
  res.writeHead(200, {
    'content-type': 'text/javascript; charset=utf-8',
    'cache-control': 'no-cache',
  });
  res.end(body);
}
