import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  COPY_BUILD_HEADER,
  COPY_CONTENT_HEADER,
  copyBuildHeaders,
  differsOnlyInBuild,
  digestInput,
  etagOf,
  PAGE_CONTENT_HEADER,
  rebuiltPage,
  shortDigest,
  withoutBuild,
} from './page-build';
import { PAGE_ACCOUNT_HEADER } from './page-cache';
import { ASSET_VERSION_HEADER } from '../static-build';

const page = (build: string, note = 'Größe 40 $& 👕') =>
  `<!DOCTYPE html><html data-asset-version="${build}"><script src="/js/a.js?v=${build}"></script><p>${note}</p></html>`;

const digest = (account: string, html: string) =>
  shortDigest(
    createHash('sha256').update(digestInput(account, html)).digest('base64url'),
  );

/** The headers send() puts on `html`, rendered for `account` by `build`. */
const headersOf = (build: string, html: string, account = '7') =>
  new Headers({
    ETag: etagOf(digest(account, html)),
    [PAGE_CONTENT_HEADER]: digest(account, withoutBuild(html, build)),
    [ASSET_VERSION_HEADER]: build,
    [PAGE_ACCOUNT_HEADER]: account,
    'Content-Security-Policy': `script-src 'sha256-${build}'`,
  });

const stored = (build: string, html: string, account = '7') =>
  new Response(html, { headers: headersOf(build, html, account) });

const confirming = (headers: Headers, status = 304) => ({ status, headers });

const text = (body: Uint8Array | undefined) =>
  body && new TextDecoder().decode(body);

describe('rebuiltPage', () => {
  it('writes the new build into a copy that hashes to the 304’s ETag', async () => {
    const answer = confirming(headersOf('newbuild', page('newbuild')));
    const body = await rebuiltPage(answer, stored('old', page('old')), '7');
    expect(text(body)).toBe(page('newbuild'));
  });

  it('refuses a copy whose body is not the one its headers describe', async () => {
    const answer = confirming(headersOf('new', page('new')));
    const headers = headersOf('old', page('old'));
    const damaged = new Response(`${page('old')}<!-- cut -->`, { headers });
    expect(await rebuiltPage(answer, damaged, '7')).toBeUndefined();
  });

  // Both notes read the same with the build left out, so the content tags
  // agree; writing the new build into the note would change what it says.
  it('refuses to rewrite a note that quotes the old build’s URL', async () => {
    const quoted = page('new', 'see ?v=new');
    const answer = confirming(headersOf('new', quoted));
    // A server that wrongly confirms it: only the ETag tells.
    const copy = stored('old', page('old', 'see ?v=old'));
    answer.headers.set('ETag', etagOf(digest('7', page('new', 'see ?v=old'))));
    expect(await rebuiltPage(answer, copy, '7')).toBeUndefined();
  });

  it('refuses another account’s 304, and a cache that changed hands', async () => {
    const copy = () => stored('old', page('old'));
    const theirs = confirming(headersOf('new', page('new'), '8'));
    expect(await rebuiltPage(theirs, copy(), '7')).toBeUndefined();
    const mine = confirming(headersOf('new', page('new')));
    expect(await rebuiltPage(mine, copy(), '8')).toBeUndefined();
    expect(await rebuiltPage(mine, copy(), undefined)).toBeUndefined();
  });

  it.each([
    'ETag',
    PAGE_CONTENT_HEADER,
    ASSET_VERSION_HEADER,
    PAGE_ACCOUNT_HEADER,
    'Content-Security-Policy',
  ])('refuses a 304 without %s', async (name) => {
    const headers = headersOf('new', page('new'));
    headers.delete(name);
    const copy = stored('old', page('old'));
    expect(await rebuiltPage(confirming(headers), copy, '7')).toBeUndefined();
  });

  it('refuses any other status', async () => {
    const answer = confirming(headersOf('new', page('new')), 200);
    const copy = stored('old', page('old'));
    expect(await rebuiltPage(answer, copy, '7')).toBeUndefined();
  });
});

describe('copyBuildHeaders', () => {
  it('names the copy’s content and build', () => {
    const headers = headersOf('old', page('old'));
    expect(copyBuildHeaders(headers)).toEqual({
      [COPY_CONTENT_HEADER]: headers.get(PAGE_CONTENT_HEADER),
      [COPY_BUILD_HEADER]: 'old',
    });
  });

  it('asks nothing for a copy the previous worker stored', () => {
    const headers = headersOf('old', page('old'));
    headers.delete(PAGE_CONTENT_HEADER);
    expect(copyBuildHeaders(headers)).toEqual({});
  });
});

describe('differsOnlyInBuild', () => {
  const rendered = { content: 'abc', build: 'new' };

  it('is the same content under another build', () => {
    expect(differsOnlyInBuild({ content: 'abc', build: 'old' }, rendered)).toBe(
      true,
    );
  });

  it.each([
    ['other content', { content: 'xyz', build: 'old' }],
    ['the same build', { content: 'abc', build: 'new' }],
    ['no build', { content: 'abc', build: undefined }],
    ['an empty build', { content: 'abc', build: '' }],
    ['no content', { content: undefined, build: 'old' }],
    ['a repeated header', { content: ['abc'], build: ['old'] }],
  ])('is not %s', (_what, copy) => {
    expect(differsOnlyInBuild(copy, rendered)).toBe(false);
  });
});
