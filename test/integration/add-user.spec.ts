import { PassThrough, Readable } from 'node:stream';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { user } from '../../src/db/schema';
import { runAddUser } from '../../src/maintenance/add-user';
import type { TerminalInput } from '../../src/maintenance/password-input';
import { captureLogs } from '../support/log-capture';
import { createTestApp, TestApp } from './harness';

/**
 * `npm run user:add -- <email>`, run as the CLI runs it (runAddUser) against
 * the test app's database.
 */
const PASSWORD = 'Household789!';

const piped = (text: string): TerminalInput => Readable.from([text]);

/** A terminal that types the next line each time it is prompted. */
const typed = (output: PassThrough, ...lines: string[]): TerminalInput => {
  const input = Object.assign(new PassThrough(), {
    isTTY: true,
    setRawMode: () => {},
  });
  output.on('data', (chunk: Buffer) => {
    if (chunk.toString().endsWith(': ')) {
      setImmediate(() => input.write(`${lines.shift()}\r`));
    }
  });
  return input;
};

async function run(
  t: TestApp,
  args: string[],
  input: TerminalInput | ((output: PassThrough) => TerminalInput),
) {
  const output = new PassThrough();
  const errors = new PassThrough();
  let stdout = '';
  let stderr = '';
  output.on('data', (chunk: Buffer) => (stdout += chunk.toString()));
  errors.on('data', (chunk: Buffer) => (stderr += chunk.toString()));
  const { logger, logs } = captureLogs();
  const status = await runAddUser({
    args,
    db: t.db,
    input: typeof input === 'function' ? input(output) : input,
    output,
    errors,
    logger,
  });
  return {
    status,
    stdout,
    stderr,
    logged: logs.records.map((record) => record.msg),
  };
}

const accounts = (t: TestApp) =>
  t.db
    .select({ email: user.email, password: user.password })
    .from(user)
    .orderBy(user.id);

describe('user:add with registration closed', () => {
  let t: TestApp;

  beforeAll(async () => {
    t = await createTestApp({ REGISTRATION: 'closed' });
  });

  afterAll(() => t?.cleanup());

  it('adds an account that can sign in with registration closed', async () => {
    const result = await run(
      t,
      [' Partner@Example.com '],
      piped(`${PASSWORD}\n`),
    );
    expect(result.status).toBe(0);
    expect(result.stderr).toBe('');
    expect(result.stdout).toMatch(/^Added user \d+\. .*Profile.*user:sso/);
    expect(result.logged).toEqual([
      expect.stringMatching(/^User \d+ added via CLI$/),
    ]);
    expect(result.stdout + result.logged.join('')).not.toContain(PASSWORD);
    expect((await accounts(t)).map((row) => row.email)).toContain(
      'partner@example.com',
    );
    await t.login('partner@example.com', PASSWORD);
  });

  it('refuses a taken address in another letter case and keeps its password', async () => {
    const email = 'taken@example.com';
    expect((await run(t, [email], piped(`${PASSWORD}\n`))).status).toBe(0);
    const before = await accounts(t);

    const result = await run(
      t,
      ['TAKEN@example.com'],
      piped('Different789!\n'),
    );
    expect(result.status).toBe(1);
    expect(result.stderr).toBe(`An account already uses ${email}\n`);
    expect(result.logged).toEqual([]);
    expect(await accounts(t)).toEqual(before);
  });

  it('inserts nothing for a weak password, a bad address or a missing argument', async () => {
    const before = await accounts(t);

    const weak = await run(t, ['weak@example.com'], piped('short\n'));
    expect(weak.status).toBe(1);
    expect(weak.stderr).toContain('8 characters or more');

    const long = `${'a'.repeat(250)}@example.com`;
    for (const address of ['not-an-address', 'a b@example.com', long]) {
      const bad = await run(t, [address], piped(`${PASSWORD}\n`));
      expect(bad.status).toBe(1);
      expect(bad.stderr).toContain(address);
    }

    expect((await run(t, [], piped(''))).status).toBe(2);
    expect((await run(t, ['a@example.com', 'b'], piped(''))).status).toBe(2);
    expect(await accounts(t)).toEqual(before);
  });

  it('asks twice on a terminal, echoing neither, and refuses a mismatch', async () => {
    const before = await accounts(t);
    const mismatch = await run(t, ['tty@example.com'], (output) =>
      typed(output, PASSWORD, `${PASSWORD}x`),
    );
    expect(mismatch.status).toBe(1);
    expect(await accounts(t)).toEqual(before);

    const result = await run(t, ['tty@example.com'], (output) =>
      typed(output, PASSWORD, PASSWORD),
    );
    expect(result.status).toBe(0);
    expect(result.stdout).toContain('Repeat it: ');
    expect(result.stdout + result.stderr).not.toContain(PASSWORD);
    await t.login('tty@example.com', PASSWORD);
  });
});

describe('user:add with REGISTRATION=first-user', () => {
  let t: TestApp;

  beforeAll(async () => {
    t = await createTestApp({ REGISTRATION: 'first-user' });
    // The harness's owner goes: the server then has not seen an account.
    await t.db.delete(user);
  });

  afterAll(() => t?.cleanup());

  it('counts as the first account, so the running server closes sign-up', async () => {
    const signUp = () =>
      t.inject({ method: 'GET', url: '/auth/register', anonymous: true });
    expect((await signUp()).statusCode).toBe(200);

    const added = await run(t, ['first@example.com'], piped(`${PASSWORD}\n`));
    expect(added.status).toBe(0);
    expect((await signUp()).statusCode).toBe(302);
  });
});
