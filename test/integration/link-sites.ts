import {
  createServer,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from 'node:http';
import {
  createSecureServer,
  type Http2SecureServer,
  type Http2ServerRequest,
  type Http2ServerResponse,
  type Http2Session,
} from 'node:http2';
import { createServer as createHttpsServer } from 'node:https';
import { TLSSocket } from 'node:tls';
import sharp from 'sharp';
import type { AppOptions } from '../../src/app';
import type { ResolvedAddress } from '../../src/web/security/outbound-fetch';
import { STAND_IN_IP, standInInternet } from '../support/stand-in-internet';
import { selfSignedCertificate } from '../support/tls-certificate';

/**
 * A shop on the "internet" for the link import's specs, the way
 * outbound-fetch.spec.ts builds one: an HTTP server on 127.0.0.1, reached
 * as `shop.test` through a scripted resolver (and as `www.shop.test`, the
 * same server) and a destination policy that admits 127.0.0.1 on this
 * shop's ports alone (test/support/stand-in-internet.ts). Everything else
 * keeps the production rules: `intranet.test` resolves to a private address
 * and must be refused (not 127.0.0.1, which on the shop's own port the
 * policy admits); an unknown name does not resolve. Hand `outboundFetch`
 * to createTestApp.
 *
 * The same pages are served over TLS too (`secureUrl`), with a throwaway
 * certificate for both names that the fetcher trusts only through
 * `outboundFetch.tls` (#496a): never NODE_TLS_REJECT_UNAUTHORIZED. That
 * server speaks HTTP/2, and HTTP/1.1 to a client offering only that, unless
 * `protocol: 'http/1.1'` has it offer HTTP/1.1 alone (#496b's fallback).
 */

const SHOP_HOST = 'shop.test';
/** The same shop under `www.`, for a redirect from it to the apex (#347). */
export const WWW_SHOP_HOST = 'www.shop.test';
export const INTRANET_HOST = 'intranet.test';
/** Where `intranet.test` points: a private address no policy admits. */
export const INTRANET_IP = '10.0.0.1';

const NAMES: Record<string, string> = {
  [SHOP_HOST]: STAND_IN_IP,
  [WWW_SHOP_HOST]: STAND_IN_IP,
  [INTRANET_HOST]: INTRANET_IP,
};

function resolve(hostname: string): Promise<ResolvedAddress[]> {
  const address = NAMES[hostname];
  if (!address) {
    return Promise.reject(
      Object.assign(new Error(`getaddrinfo ENOTFOUND ${hostname}`), {
        code: 'ENOTFOUND',
      }),
    );
  }
  return Promise.resolve([{ address, family: 4 }]);
}

/** A JPEG product shot in one colour. */
export function productShot(background: string): Promise<Buffer> {
  return sharp({ create: { width: 600, height: 800, channels: 3, background } })
    .jpeg()
    .toBuffer();
}

export interface Page {
  status?: number;
  type: string;
  body: string | Buffer;
  headers?: Record<string, string>;
  /** Runs before the page is answered: what happens while the app is fetching it. */
  meanwhile?: () => Promise<void>;
}

/** One request as the site saw it. */
interface SiteRequest {
  /** The path, query included. */
  path: string;
  /** Host, or h2's `:authority`. */
  host: string | undefined;
  /** The SNI the TLS client sent (false: none); null over plain HTTP. */
  servername: string | false | null;
  /** The protocol ALPN agreed (false: none); null over plain HTTP. */
  alpn: string | false | null;
}

export interface LinkSitesOptions {
  /** What the TLS server offers by ALPN; `h2` (the default) adds HTTP/1.1. */
  protocol?: 'h2' | 'http/1.1';
}

type SiteHandler = (
  req: IncomingMessage | Http2ServerRequest,
  res: ServerResponse | Http2ServerResponse,
) => void;

export interface LinkSites {
  outboundFetch: NonNullable<AppOptions['outboundFetch']>;
  /** `http://shop.test:<port><path>` (or another host at the same port). */
  url(path: string, host?: string): string;
  /** `https://shop.test:<port><path>`: the same pages over TLS. */
  secureUrl(path: string, host?: string): string;
  /** Serve `page` at `path` from now on. */
  serve(path: string, page: Page): void;
  /** Every path requested, in order (query included). */
  hits: string[];
  /** Every request, in order, with its Host, SNI and ALPN. */
  requests: SiteRequest[];
  close(): Promise<void>;
}

function closeServer(server: Server): Promise<void> {
  return new Promise((done) => {
    server.closeAllConnections();
    server.close(() => done());
  });
}

/**
 * An h2 server has no closeAllConnections: its open sessions end with it,
 * destroyed before their sockets. Destroying only the sockets leaves each
 * session for the GC, and one collected undestroyed aborts the worker
 * (Http2Session::~Http2Session, docs/decisions.md 2026-11-22).
 */
function closeSecureServer(
  server: Server | Http2SecureServer,
  sessions: Set<Http2Session>,
  sockets: Set<TLSSocket>,
): Promise<void> {
  return new Promise((done) => {
    for (const session of sessions) session.destroy();
    for (const socket of sockets) socket.destroy();
    server.close(() => done());
  });
}

/** The TLS socket a request came in on; null over plain HTTP. */
function tlsSocketOf(
  req: IncomingMessage | Http2ServerRequest,
): TLSSocket | null {
  const socket = 'stream' in req ? req.stream.session?.socket : req.socket;
  return socket instanceof TLSSocket ? socket : null;
}

export async function startLinkSites({
  protocol = 'h2',
}: LinkSitesOptions = {}): Promise<LinkSites> {
  const pages = new Map<string, Page>();
  const hits: string[] = [];
  const requests: SiteRequest[] = [];
  const handler: SiteHandler = (req, res) => {
    const path = req.url ?? '/';
    hits.push(path);
    const tls = tlsSocketOf(req);
    requests.push({
      path,
      host: 'stream' in req ? req.authority : req.headers.host,
      servername: tls ? tls.servername : null,
      alpn: tls ? tls.alpnProtocol : null,
    });
    const page = pages.get(path);
    if (!page) {
      res.writeHead(404, { 'content-type': 'text/plain' });
      res.end('not found');
      return;
    }
    const answer = () => {
      res.writeHead(page.status ?? 200, {
        'content-type': page.type,
        ...page.headers,
      });
      res.end(page.body);
    };
    if (!page.meanwhile) return answer();
    page.meanwhile().then(answer, (error: unknown) => {
      res.writeHead(500, { 'content-type': 'text/plain' });
      res.end(String(error));
    });
  };
  const certificate = selfSignedCertificate([SHOP_HOST, WWW_SHOP_HOST]);
  const server: Server = createServer(handler);
  const secureServer =
    protocol === 'h2'
      ? createSecureServer({ ...certificate, allowHTTP1: true }, handler)
      : createHttpsServer(certificate, handler);
  const secureSockets = new Set<TLSSocket>();
  secureServer.on('secureConnection', (socket: TLSSocket) => {
    secureSockets.add(socket);
    socket.once('close', () => secureSockets.delete(socket));
  });
  // Only the h2 server emits 'session'.
  const sessions = new Set<Http2Session>();
  secureServer.on('session', (session: Http2Session) => {
    sessions.add(session);
    session.once('close', () => sessions.delete(session));
  });
  const internet = standInInternet({ publicInternet: true });
  const [port, securePort] = await Promise.all([
    internet.listen(server),
    internet.listen(secureServer),
  ]);
  return {
    outboundFetch: {
      resolve,
      destinations: internet.destinations,
      tls: { ca: [certificate.cert] },
    },
    url: (path, host = SHOP_HOST) => `http://${host}:${port}${path}`,
    secureUrl: (path, host = SHOP_HOST) =>
      `https://${host}:${securePort}${path}`,
    serve: (path, page) => pages.set(path, page),
    hits,
    requests,
    close: async () => {
      await Promise.all([
        closeServer(server),
        closeSecureServer(secureServer, sessions, secureSockets),
      ]);
    },
  };
}

export function html(body: string): Page {
  return { type: 'text/html; charset=utf-8', body };
}

export function jpeg(body: Buffer): Page {
  return { type: 'image/jpeg', body };
}
