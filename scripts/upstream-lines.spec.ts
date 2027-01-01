import { execFileSync, spawnSync } from 'node:child_process';
import {
  appendFileSync,
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

// scripts/ci/upstream_lines.sh over a scratch repo (#1234): "upstream" is the fork point and its
// ancestors, whoever wrote the later commits.
const ROOT = join(__dirname, '..');
const OWNER = 'kashhq@users.noreply.github.com';
const LONG_LINE =
  'export const inheritedSentenceLongEnoughToMatch = compute(first);';
const BOT_LINE = 'const botWrittenLineLongEnoughToBeInTheCorpus = run(1, 2);';

let repo: string;

// No user or system git config (signing, hooks, default branch) leaks into the scratch repo.
const hermetic = {
  ...process.env,
  GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_CONFIG_NOSYSTEM: '1',
};

function git(...args: string[]): string {
  return execFileSync('git', args, {
    cwd: repo,
    encoding: 'utf8',
    env: hermetic,
  }).trim();
}

function commit(email: string, files: Record<string, string>): string {
  for (const [name, text] of Object.entries(files)) {
    writeFileSync(join(repo, name), text);
  }
  git('add', '.');
  execFileSync('git', ['commit', '-q', '-m', 'c'], {
    cwd: repo,
    env: {
      ...hermetic,
      GIT_AUTHOR_NAME: 'n',
      GIT_AUTHOR_EMAIL: email,
      GIT_COMMITTER_NAME: 'n',
      GIT_COMMITTER_EMAIL: email,
    },
  });
  return git('rev-parse', 'HEAD');
}

function run(base: string, env: Record<string, string> = {}) {
  writeFileSync(join(repo, 'scripts/ci/upstream_base'), `${base}\n`);
  const result = spawnSync('bash', ['scripts/ci/upstream_lines.sh'], {
    cwd: repo,
    encoding: 'utf8',
    env: { ...hermetic, ...env },
  });
  return { status: result.status, out: result.stdout, err: result.stderr };
}

beforeEach(() => {
  repo = mkdtempSync(join(tmpdir(), 'upstream-lines-'));
  git('init', '-q', '-b', 'main');
  git('config', 'user.name', 'n');
  git('config', 'user.email', 'n@example.com');
  mkdirSync(join(repo, 'scripts/ci'), { recursive: true });
  for (const file of ['upstream-rewraps.ts', 'upstream-match.ts']) {
    copyFileSync(join(ROOT, 'scripts', file), join(repo, 'scripts', file));
  }
  copyFileSync(
    join(ROOT, 'scripts/ci/upstream_lines.sh'),
    join(repo, 'scripts/ci/upstream_lines.sh'),
  );
  writeFileSync(
    join(repo, 'scripts/ci/upstream_exempt.txt'),
    `inherited.txt\texempt word\ninherited.txt\t${LONG_LINE}\n`,
  );
  symlinkSync(join(ROOT, 'node_modules'), join(repo, 'node_modules'));
  symlinkSync(join(ROOT, 'tsconfig.json'), join(repo, 'tsconfig.json'));
  // The harness files stay untracked, so blame never sees them.
  writeFileSync(
    join(repo, '.git', 'info', 'exclude'),
    'scripts\nnode_modules\ntsconfig.json\n',
  );
});

afterEach(() => rmSync(repo, { recursive: true, force: true }));

describe('upstream_lines.sh', () => {
  it('reports a bot commit as post-fork, and counts only a copy of inherited text', () => {
    const base = commit('up@example.com', {
      'inherited.txt': `exempt word\n${LONG_LINE}\n`,
    });
    commit('bot@example.com', { 'bot.txt': `${BOT_LINE}\n` });
    commit(OWNER, { 'mine.txt': `${BOT_LINE}\n` });
    const clean = run(base);
    expect(clean.out).toContain('UPSTREAM 0 substantive');
    // -C blames the owner's copy of a bot line to the bot's commit: post-fork either way.
    expect(clean.out).toContain('2 post-fork other-author line(s)');
    expect(clean.out).toMatch(/^post-fork\t1\tbot\.txt$/m);
    expect(clean.status).toBe(0);

    commit(OWNER, { 'copy.txt': `  ${LONG_LINE.slice(0, -1)},\n` });
    const dirty = run(base);
    expect(dirty.out).toMatch(/^rewrapped\tcopy\.txt:1\t/m);
    expect(dirty.status).toBe(1);
  });

  it('counts a line from a fork-point ancestor whatever its author', () => {
    commit('up@example.com', { 'a.txt': 'first inherited commit line here\n' });
    const base = commit('bot@example.com', {
      'b.txt': 'second inherited commit line here\n',
    });
    commit(OWNER, { 'mine.txt': 'a line the owner wrote today\n' });
    const result = run(base);
    expect(result.out).toMatch(/^1\t1\ta\.txt$/m);
    expect(result.out).toMatch(/^1\t1\tb\.txt$/m);
    expect(result.status).toBe(1);
  });

  it('counts a content line that is a bare sha, not mistaking it for a blame header', () => {
    const base = commit('up@example.com', {
      'sha.txt': `${'a'.repeat(40)}\n`,
    });
    commit(OWNER, { 'mine.txt': 'a line the owner wrote today\n' });
    const result = run(base);
    expect(result.out).toMatch(/^1\t1\tsha\.txt$/m);
    expect(result.status).toBe(1);
  });

  it('lets a `*` entry exempt any file, and reports an unused one as stale', () => {
    const rewrapped = `${LONG_LINE.slice(0, -1)},`;
    writeFileSync(
      join(repo, 'scripts/ci/upstream_exempt.txt'),
      `*\texempt word\n*\t${LONG_LINE}\n*\t${rewrapped}\n`,
    );
    const base = commit('up@example.com', {
      'inherited.txt': `exempt word\n${LONG_LINE}\n`,
      'with space.txt': 'exempt word\n',
    });
    // Tracked, as in the real tree: a `*` entry must not be found as a copy of its own line.
    git('add', '-f', 'scripts/ci/upstream_exempt.txt');
    commit(OWNER, { 'copy.txt': `  ${rewrapped}\n` });
    const used = run(base);
    expect(used.out).toContain('UPSTREAM 0 substantive');
    expect(used.out).toContain('4 exempt');
    expect(used.status).toBe(0);

    appendFileSync(
      join(repo, 'scripts/ci/upstream_exempt.txt'),
      '*\tno line says this\n',
    );
    const unused = run(base);
    expect(unused.err).toContain('*\tno line says this');
    expect(unused.err).not.toContain('exempt word');
    expect(unused.status).toBe(1);
  });

  it('stops with exit 2 when one blame fails, never reading it as clean', () => {
    const base = commit('up@example.com', {
      'inherited.txt': `exempt word\n${LONG_LINE}\n`,
    });
    commit(OWNER, { 'bad file.txt': 'a line the owner wrote today\n' });
    const realGit = execFileSync('which', ['git'], { encoding: 'utf8' }).trim();
    // Under scripts/, which the scratch repo excludes.
    writeFileSync(
      join(repo, 'scripts/git'),
      `#!/bin/sh\ncase "$*" in "blame "*"bad file.txt") exit 128 ;; esac\nexec ${realGit} "$@"\n`,
      { mode: 0o755 },
    );
    const result = run(base, {
      PATH: `${join(repo, 'scripts')}:${process.env.PATH}`,
    });
    expect(result.err).toContain('git blame failed for bad file.txt');
    expect(result.out).not.toContain('UPSTREAM');
    expect(result.status).toBe(2);
  });

  it('refuses a fork point that is not an ancestor of HEAD', () => {
    commit(OWNER, { 'a.txt': 'a line the owner wrote today\n' });
    git('checkout', '-q', '-b', 'side');
    const side = commit(OWNER, { 'b.txt': 'a line on the side branch\n' });
    git('checkout', '-q', 'main');
    commit(OWNER, { 'c.txt': 'a line on the main branch\n' });
    const result = run(side);
    expect(result.status).toBe(2);
    expect(result.err).toContain('is not an ancestor of HEAD');
  });

  it('refuses a clone that lacks the fork point', () => {
    commit(OWNER, { 'mine.txt': 'a line the owner wrote today\n' });
    const result = run('0'.repeat(40));
    expect(result.status).toBe(2);
    expect(result.err).toContain('is not in this clone');
  });
});
