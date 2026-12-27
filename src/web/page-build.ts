/**
 * A page that differs from its stored copy only by the static build it names
 * (#1522, src/web/shell/updates.md): the server answers the worker's refetch
 * 304 (send(), src/web/render.ts), and the worker writes the new build into
 * the copy it holds (PageRefresh, views/assets/src-sw.ts). Shared by both:
 * keep it free of Node and DOM.
 *
 * Nothing here is trusted to be right about a page's text: a rewritten copy
 * is kept only when it hashes to the server's own strict ETag (rebuiltPage).
 */

import { pageAccount } from './page-cache';
import { ASSET_VERSION } from './page-contract';
import { ASSET_VERSION_HEADER } from '../static-build';

/**
 * On every page read, beside the ETag: the same digest over the page with
 * its build left out (withoutBuild). Never a validator by itself: a browser
 * without the worker would keep its old body, naming the old build's scripts.
 */
export const PAGE_CONTENT_HEADER = 'X-Page-Content';

/** What only the worker's refetch sends: its copy's PAGE_CONTENT_HEADER and build. */
export const COPY_CONTENT_HEADER = 'X-Copy-Content';
export const COPY_BUILD_HEADER = 'X-Copy-Build';

interface HeaderReader {
  get(name: string): string | null;
  has(name: string): boolean;
}

interface Answer {
  status: number;
  headers: HeaderReader;
}

// The two forms in which the layout writes the build: every static URL and
// the importmap, and <html>. The bare id is left alone, so a garment's note
// that mentions it is no reason to download the page.
function buildMarks(build: string): readonly [string, string] {
  return [`?v=${build}`, `${ASSET_VERSION}="${build}"`];
}

function swapBuild(html: string, from: string, to: string): string {
  const marks = buildMarks(to);
  return buildMarks(from).reduce(
    // A function: `$&` in a replacement string would be a pattern.
    (text, mark, i) => text.replaceAll(mark, () => marks[i]),
    html,
  );
}

/** The page with its build left out: NUL, which no stored text can hold. */
export function withoutBuild(html: string, build: string): string {
  return swapBuild(html, build, '\0');
}

/** What a page's digests cover: whose page it is, then its text. */
export function digestInput(account: string, html: string): string {
  return `${account}\0${html}`;
}

const DIGEST_LENGTH = 27;

/** A sha256 in base64url as the page headers carry it. */
export function shortDigest(base64url: string): string {
  return base64url.slice(0, DIGEST_LENGTH);
}

/** The ETag of a page's digest (weak: why is at pageDigest, src/web/render.ts). */
export function etagOf(digest: string): string {
  return `W/"${digest}"`;
}

/**
 * Whether a refetch's own headers say its copy is this page under another
 * build. `copyBuild` is whatever the client sent: compared, never written
 * into anything.
 */
export function differsOnlyInBuild(
  copy: { content: unknown; build: unknown },
  page: { content: string; build: string },
): boolean {
  return (
    copy.content === page.content &&
    typeof copy.build === 'string' &&
    copy.build !== '' &&
    copy.build !== page.build
  );
}

/**
 * The headers asking for that 304, from the stored copy; none for a copy
 * without a content tag (stored before #1522), which is fetched whole when
 * its ETag no longer matches.
 */
export function copyBuildHeaders(copy: HeaderReader): Record<string, string> {
  const content = copy.get(PAGE_CONTENT_HEADER);
  const build = copy.get(ASSET_VERSION_HEADER);
  if (!content || !build) return {};
  return { [COPY_CONTENT_HEADER]: content, [COPY_BUILD_HEADER]: build };
}

/**
 * The stored copy's body naming the build a 304 names, or undefined when it
 * may not be kept and the page must be fetched whole: the 304 is for another
 * account, another content or no other build; it lacks a header the copy
 * needs (the CSP too: it allows the importmap by its hash, so the old one
 * would block the new build's); or the rewritten body is not, byte for byte,
 * the page whose ETag it carries.
 */
export async function rebuiltPage(
  answer: Answer,
  copy: { headers: HeaderReader; text(): Promise<string> },
  owner: string | undefined,
): Promise<Uint8Array<ArrayBuffer> | undefined> {
  const account = pageAccount(copy.headers);
  const content = copy.headers.get(PAGE_CONTENT_HEADER);
  const sameAccount =
    account === owner && pageAccount(answer.headers) === account;
  const sameContent =
    !!content && answer.headers.get(PAGE_CONTENT_HEADER) === content;
  if (answer.status !== 304 || !sameAccount || !sameContent) return undefined;
  const from = copy.headers.get(ASSET_VERSION_HEADER);
  const to = answer.headers.get(ASSET_VERSION_HEADER);
  const hasPolicy = answer.headers.has('Content-Security-Policy');
  if (!from || !to || !hasPolicy) return undefined;
  const html = swapBuild(await copy.text(), from, to);
  const digest = await sha256(digestInput(account, html));
  return etagOf(digest) === answer.headers.get('ETag')
    ? new TextEncoder().encode(html)
    : undefined;
}

/** shortDigest by Web Crypto, all a worker has; the server's is node:crypto's. */
async function sha256(text: string): Promise<string> {
  const hash = await crypto.subtle.digest(
    'SHA-256',
    new TextEncoder().encode(text),
  );
  const base64 = btoa(String.fromCharCode(...new Uint8Array(hash)));
  return shortDigest(base64.replaceAll('+', '-').replaceAll('/', '_'));
}
