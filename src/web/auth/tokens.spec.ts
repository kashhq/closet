import jwt from 'jsonwebtoken';
import { describe, expect, it } from 'vitest';
import { createSessionTokens } from './tokens';

const SECRET = 'a-secret-for-the-tokens-spec-0123456789abcdef';
const tokens = createSessionTokens(SECRET);
const sign = (claims: Record<string, unknown>, expiresIn = 60) =>
  jwt.sign({ userId: 1, pwf: 'abcdefgh', ...claims }, SECRET, {
    algorithm: 'HS256',
    expiresIn,
  });
const DAY_MS = 24 * 60 * 60 * 1000;
const account = {
  id: 1,
  email: 'a@example.com',
  password: 'hash',
  sessionEpoch: null,
  sessionVersion: 0,
};

describe('session token claims', () => {
  it('carries the restore epoch as sep, and none while never restored', () => {
    const restored = tokens.issue({ ...account, sessionEpoch: 'epoch-1' });
    expect(tokens.verify(restored)?.claims.sep).toBe('epoch-1');
    const never = tokens.issue({ ...account, sessionEpoch: null });
    expect(tokens.verify(never)?.claims).not.toHaveProperty('sep');
  });

  it('accepts a token without sep (issued before restore epochs)', () => {
    expect(tokens.verify(sign({}))?.claims).toMatchObject({ userId: 1 });
    expect(tokens.verify(sign({}))?.claims).not.toHaveProperty('sep');
  });

  it.each([
    ['a number', 5],
    ['an object', { a: 1 }],
    ['null', null],
  ])('rejects a sep that is %s', (_label, sep) => {
    expect(tokens.verify(sign({ sep }))).toBeUndefined();
  });

  it('carries the session version as sv, and reads a token without it as 0', () => {
    const issued = tokens.issue({
      id: 1,
      email: 'a@example.com',
      password: 'hash',
      sessionEpoch: null,
      sessionVersion: 3,
    });
    expect(tokens.verify(issued)?.claims.sv).toBe(3);
    expect(tokens.verify(sign({}))?.claims.sv).toBe(0);
  });

  it.each([
    ['a string', '1'],
    ['a fraction', 1.5],
    ['null', null],
  ])('rejects an sv that is %s', (_label, sv) => {
    expect(tokens.verify(sign({ sv }))).toBeUndefined();
  });

  it('marks a session opened through SSO, and no other', () => {
    expect(tokens.verify(tokens.issue(account, 'sso'))?.claims.sso).toBe(true);
    expect(tokens.verify(tokens.issue(account))?.claims).not.toHaveProperty(
      'sso',
    );
    expect(tokens.verify(sign({ sso: 'yes' }))).toBeUndefined();
  });

  it('refuses a token with an audience: our other tokens on this secret', () => {
    expect(
      tokens.verify(
        jwt.sign({ userId: 1, pwf: 'abcdefgh' }, SECRET, {
          algorithm: 'HS256',
          audience: 'sso-transaction',
          expiresIn: 60,
        }),
      ),
    ).toBeUndefined();
  });
});

describe('session lifetime (SSO rule 3: 30 days, absolute)', () => {
  it('reads an expired token, saying it expired, rather than refusing it', () => {
    const issued = tokens.issue(account);
    const day29 = new Date(Date.now() + 29 * DAY_MS);
    const day31 = new Date(Date.now() + 31 * DAY_MS);
    expect(tokens.verify(issued, day29)?.expired).toBe(false);
    expect(tokens.verify(issued, day31)).toMatchObject({
      expired: true,
      claims: { userId: 1 },
    });
  });

  it('caps a 365-day token from before the cap at 30 days from its iat', () => {
    const old = sign({}, 365 * 24 * 60 * 60);
    expect(
      tokens.verify(old, new Date(Date.now() + 29 * DAY_MS))?.expired,
    ).toBe(false);
    expect(
      tokens.verify(old, new Date(Date.now() + 31 * DAY_MS))?.expired,
    ).toBe(true);
  });

  it('refuses a token without exp or iat', () => {
    const bare = jwt.sign({ userId: 1, pwf: 'abcdefgh' }, SECRET, {
      algorithm: 'HS256',
      noTimestamp: true,
    });
    expect(tokens.verify(bare)).toBeUndefined();
  });
});
