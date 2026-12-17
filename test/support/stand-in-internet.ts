import type { AddressInfo, Server } from 'node:net';
import type { DestinationPolicy } from '../../src/web/security/outbound-fetch';
import { isPublicAddress } from '../../src/web/security/public-address';

/**
 * The specs' internet: servers on 127.0.0.1 that a destination policy
 * admits by exact address and port, so the outbound fetcher reaches them
 * while 127.0.0.1 on any other port stays the private address it must
 * refuse (`blocked-address`). Every stand-in (link-sites.ts, weather-stub.ts,
 * jmap-stub.ts, oauth-client-stub.ts, outbound-fetch.spec.ts) listens
 * through one of these. Plain 127.0.0.1 needs no loopback alias, which
 * macOS would want added with sudo on every boot (docs/decisions.md
 * 2026-12-16).
 */

/** Where every stand-in listens and what its names resolve to. */
export const STAND_IN_IP = '127.0.0.1';

export interface StandInInternet {
  /**
   * Admits 127.0.0.1 on the port of each server listening through `listen`
   * (until it closes), and, with `publicInternet`, any public address; any
   * port passes `allowsPort`, the servers' being random.
   */
  destinations: DestinationPolicy;
  /** Listens on 127.0.0.1 (a random port unless given), admitted from then on. */
  listen(server: Server, port?: number): Promise<number>;
}

export function standInInternet({
  publicInternet = false,
}: { publicInternet?: boolean } = {}): StandInInternet {
  const ports = new Set<number>();
  return {
    destinations: {
      allowsAddress: (address, port) =>
        (address === STAND_IN_IP && ports.has(port)) ||
        (publicInternet && isPublicAddress(address)),
      allowsPort: () => true,
    },
    listen: async (server, port = 0) => {
      const listening = await listenOnLoopback(server, port);
      ports.add(listening);
      server.once('close', () => ports.delete(listening));
      return listening;
    },
  };
}

/**
 * Listens on 127.0.0.1 without admitting the port: a private server, which
 * a spec checks the fetcher never reaches.
 */
export function listenOnLoopback(server: Server, port = 0): Promise<number> {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, STAND_IN_IP, () =>
      resolve((server.address() as AddressInfo).port),
    );
  });
}
