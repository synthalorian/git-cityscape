import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { devNull, tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { extractHistory, inspectBlobs, logArgs, resolveRevision, runGit } from '../src/cli/extract';
import { repoNameFromSpec, withRepo } from '../src/cli/repo';
import { BINARY_LINES, DELETED, REWRITTEN } from '../src/core/types';
import { Replayer } from '../src/core/replay';
import { gitTestEnv } from './git-env';

const AMBIENT_KEYS = [
  'GIT_DIR',
  'GIT_WORK_TREE',
  'GIT_INDEX_FILE',
  'GIT_COMMON_DIR',
  'GIT_CONFIG_NOSYSTEM',
  'GIT_CONFIG_GLOBAL',
];

describe('extract and repo boundaries', () => {
  let base: string;
  let repoDir: string;
  let savedEnv: Record<string, string | undefined>;
  const env = gitTestEnv({ GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: devNull });

  const git = (cwd: string, args: string[], extraEnv: Record<string, string> = {}) =>
    execFileSync('git', args, { cwd, env: { ...env, ...extraEnv }, encoding: 'utf8', timeout: 20_000 }).trim();

  const commitAll = (cwd: string, subject: string, isoDate: string) => {
    git(cwd, ['add', '-A']);
    git(cwd, ['commit', '-qm', subject], { GIT_AUTHOR_DATE: isoDate, GIT_COMMITTER_DATE: isoDate });
  };

  beforeAll(() => {
    savedEnv = {};
    for (const k of AMBIENT_KEYS) {
      savedEnv[k] = process.env[k];
      delete process.env[k];
    }
    process.env.GIT_CONFIG_NOSYSTEM = '1';
    process.env.GIT_CONFIG_GLOBAL = devNull;

    base = mkdtempSync(join(tmpdir(), 'cityscape-re-'));
    repoDir = join(base, 'revrepo');
    execFileSync('git', ['init', '-q', '-b', 'main', repoDir], { env });
    git(repoDir, ['config', 'user.name', 'Repo Tester']);
    git(repoDir, ['config', 'user.email', 'repo@example.com']);
    git(repoDir, ['config', 'commit.gpgsign', 'false']);

    writeFileSync(join(repoDir, 'a.txt'), 'one\ntwo\n');
    commitAll(repoDir, 'c1', '2024-01-01T00:00:01Z');
    writeFileSync(join(repoDir, 'a.txt'), 'one\ntwo\nthree\n');
    commitAll(repoDir, 'c2', '2024-01-01T00:00:02Z');
    git(repoDir, ['tag', '-a', '-m', 'annotated v1', 'v1']);
  });

  afterAll(() => {
    for (const k of AMBIENT_KEYS) {
      if (savedEnv[k] === undefined) delete process.env[k];
      else process.env[k] = savedEnv[k];
    }
    rmSync(base, { recursive: true, force: true });
  });

  it('resolveRevision resolves default HEAD, detached HEAD and tags, and peels only commits', async () => {
    const head = git(repoDir, ['rev-parse', 'HEAD']);
    const parent = git(repoDir, ['rev-parse', 'HEAD~1']);
    expect(await resolveRevision(repoDir, undefined)).toBe(head);
    expect(await resolveRevision(repoDir, 'HEAD~1')).toBe(parent);
    expect(await resolveRevision(repoDir, 'v1')).toBe(head);
    expect(await resolveRevision(repoDir, git(repoDir, ['rev-parse', 'v1']))).toBe(head);

    git(repoDir, ['checkout', '-q', '--detach', 'HEAD']);
    expect(await resolveRevision(repoDir, undefined)).toBe(head);
    git(repoDir, ['checkout', '-q', 'main']);

    const tree = git(repoDir, ['rev-parse', 'HEAD^{tree}']);
    await expect(resolveRevision(repoDir, tree)).rejects.toThrow(`Unknown revision or not a commit: ${tree}`);
    const blob = git(repoDir, ['rev-parse', 'HEAD:a.txt']);
    await expect(resolveRevision(repoDir, blob)).rejects.toThrow(`Unknown revision or not a commit: ${blob}`);
    await expect(resolveRevision(repoDir, 'no-such-branch-xyz')).rejects.toThrow(
      'Unknown revision or not a commit: no-such-branch-xyz',
    );
  });

  it('resolveRevision distinguishes an unborn branch from a broken detached HEAD', async () => {
    const empty = join(base, 'unborn');
    execFileSync('git', ['init', '-q', '-b', 'main', empty], { env });
    expect(await resolveRevision(empty, undefined)).toBeNull();
    await expect(resolveRevision(empty, 'HEAD')).rejects.toThrow('Unknown revision or not a commit: HEAD');

    const broken = join(base, 'broken-detached');
    execFileSync('git', ['init', '-q', '-b', 'main', broken], { env });
    const headRel = git(broken, ['rev-parse', '--git-path', 'HEAD']);
    const headPath = resolve(broken, headRel);
    writeFileSync(headPath, `${'0'.repeat(40)}\n`);
    await expect(resolveRevision(broken, undefined)).rejects.toThrow('HEAD does not point to a commit');
  });

  it('logArgs floors fractional maxCommits and ignores non-finite values', () => {
    expect(logArgs('HEAD', 2.7)).toContain('--max-count=2');
    expect(logArgs('HEAD', 0).at(-2)).toBe('HEAD');
    expect(logArgs('HEAD', Number.POSITIVE_INFINITY).some((a) => a.startsWith('--max-count='))).toBe(false);
    expect(logArgs('HEAD', Number.NEGATIVE_INFINITY).some((a) => a.startsWith('--max-count='))).toBe(false);
  });

  it('inspectBlobs rejects non-blob commit/tag objects and non-hex requests without throwing', async () => {
    const commitOid = git(repoDir, ['rev-parse', 'HEAD']);
    const tagOid = git(repoDir, ['rev-parse', 'v1']);
    const hashStdin = (s: string) =>
      execFileSync('git', ['hash-object', '-w', '--stdin'], { cwd: repoDir, env, input: s, encoding: 'utf8' }).trim();
    const nlOid = hashStdin('\n');
    const crlf = hashStdin('a\r\nb\r\n');
    const crlfNoEnd = hashStdin('a\r\nb');

    const map = await inspectBlobs(repoDir, [commitOid, tagOid, nlOid, crlf, crlfNoEnd, 'not-an-oid']);
    expect(map.get(commitOid)).toBeNull();
    expect(map.get(tagOid)).toBeNull();
    expect(map.get(nlOid)).toBe(1);
    expect(map.get(crlf)).toBe(2);
    expect(map.get(crlfNoEnd)).toBe(2);
    expect(map.get('not-an-oid')).toBeNull();
  });

  it('inspectBlobs rejects when its signal is already aborted', async () => {
    const commitOid = git(repoDir, ['rev-parse', 'HEAD']);
    const ac = new AbortController();
    ac.abort();
    await expect(inspectBlobs(repoDir, [commitOid], { signal: ac.signal })).rejects.toThrow(/abort/i);
  });

  it('resolves binary-to-text transitions across full history and right after binary or text baselines', async () => {
    const dir = join(base, 'bintext');
    execFileSync('git', ['init', '-q', '-b', 'main', dir], { env });
    git(dir, ['config', 'user.name', 'T']);
    git(dir, ['config', 'user.email', 't@x']);
    git(dir, ['config', 'commit.gpgsign', 'false']);

    writeFileSync(join(dir, 'data.bin'), Buffer.from([0, 1, 2, 0, 3, 4, 0, 5]));
    writeFileSync(join(dir, 'keep.txt'), 'one\ntwo\n');
    commitAll(dir, 'add binary', '2024-02-01T00:00:01Z');

    writeFileSync(join(dir, 'data.bin'), 'alpha\nbeta\ngamma\n');
    commitAll(dir, 'to text', '2024-02-01T00:00:02Z');

    writeFileSync(join(dir, 'data.bin'), 'alpha\nbeta\ngamma\ndelta\nepsilon\n');
    commitAll(dir, 'edit text', '2024-02-01T00:00:03Z');

    writeFileSync(join(dir, 'data.bin'), Buffer.from([0, 9, 0, 8]));
    commitAll(dir, 'back to binary', '2024-02-01T00:00:04Z');

    writeFileSync(join(dir, 'data.bin'), 't1\nt2\nt3\nt4\nt5\nt6\n');
    commitAll(dir, 'text again', '2024-02-01T00:00:05Z');

    const full = await extractHistory(dir);
    const fullDataIdx = full.files.indexOf('data.bin');
    expect(full.baseline).toBeUndefined();
    expect(full.commits[0][4]).toContainEqual([fullDataIdx, -1, -1]);
    expect(full.commits[1][4]).toContainEqual([fullDataIdx, 3, 0, REWRITTEN]);
    expect(full.commits[2][4]).toContainEqual([fullDataIdx, 2, 0]);
    expect(full.commits[3][4]).toContainEqual([fullDataIdx, -1, -1]);
    expect(full.commits[4][4]).toContainEqual([fullDataIdx, 6, 0, REWRITTEN]);

    const win = await extractHistory(dir, { maxCommits: 4 });
    expect(win.baseline).toBe(true);
    expect(win.commits.map((c) => c[2])).toEqual([
      'Baseline: repository state before the extracted window',
      'to text',
      'edit text',
      'back to binary',
      'text again',
    ]);
    expect(win.authors[win.commits[0][1]]).toBe('(history before window)');

    const dataIdx = win.files.indexOf('data.bin');
    expect(win.commits[0][4].filter((c) => c[0] === dataIdx)).toEqual([[dataIdx, -1, -1]]);
    expect(win.commits[1][4]).toContainEqual([dataIdx, 3, 0, REWRITTEN]);

    const rw = new Replayer(win);
    const rf = new Replayer(full);
    rw.seek(0);
    expect(rw.exists[dataIdx]).toBe(1);
    expect(rw.binary[dataIdx]).toBe(1);
    expect(rw.lines[dataIdx]).toBe(BINARY_LINES);

    rw.seek(1);
    expect(rw.binary[dataIdx]).toBe(0);
    expect(rw.lines[dataIdx]).toBe(3);

    rw.seek(2);
    expect(rw.lines[dataIdx]).toBe(5);

    rw.seek(win.commits.length - 1);
    rf.seek(full.commits.length - 1);
    expect(rw.totals()).toEqual(rf.totals());
    expect(rw.totals()).toEqual({ files: 2, lines: 8 });
    expect(rw.lines[dataIdx]).toBe(6);
    expect(rw.lines[win.files.indexOf('keep.txt')]).toBe(2);

    const winTextBase = await extractHistory(dir, { maxCommits: 2 });
    const wiData = winTextBase.files.indexOf('data.bin');
    expect(winTextBase.commits.map((c) => c[2])).toEqual([
      'Baseline: repository state before the extracted window',
      'back to binary',
      'text again',
    ]);
    expect(winTextBase.commits[0][4]).toContainEqual([wiData, 5, 0]);
    const rw2 = new Replayer(winTextBase);
    rw2.seek(0);
    expect(rw2.lines[wiData]).toBe(5);
    expect(rw2.binary[wiData]).toBe(0);
    rw2.seek(1);
    expect(rw2.binary[wiData]).toBe(1);
    rw2.seek(2);
    expect(rw2.lines[wiData]).toBe(6);
    expect(rw2.totals()).toEqual(rf.totals());
  });

  it('clamps baseline timestamp to 0 when the first windowed commit is at the epoch', async () => {
    const dir = join(base, 'epoch');
    execFileSync('git', ['init', '-q', '-b', 'main', dir], { env });
    git(dir, ['config', 'user.name', 'T']);
    git(dir, ['config', 'user.email', 't@x']);
    git(dir, ['config', 'commit.gpgsign', 'false']);
    for (let i = 1; i <= 2; i++) {
      writeFileSync(join(dir, 'f.txt'), `v${i}\n`);
      commitAll(dir, `e${i}`, '1970-01-01T00:00:00Z');
    }
    const win = await extractHistory(dir, { maxCommits: 1 });
    expect(win.baseline).toBe(true);
    expect(win.commits[0][0]).toBe(0);
    expect(win.commits[1][0]).toBe(0);
  });

  it('reports onProgress every 1000 streamed commits and reconstructs large window baselines', async () => {
    const dir = join(base, 'big-import');
    execFileSync('git', ['init', '-q', '-b', 'main', dir], { env });
    let stream = '';
    for (let i = 0; i < 2005; i++) {
      const subject = `c${i}`;
      const body = 'line\n'.repeat((i % 7) + 1);
      stream +=
        `commit refs/heads/main\nmark :${i + 1}\n` +
        `author Bulk <bulk@example.com> ${1700000000 + i} +0000\n` +
        `committer Bulk <bulk@example.com> ${1700000000 + i} +0000\n` +
        `data ${subject.length}\n${subject}\n` +
        `M 100644 inline f.txt\ndata ${body.length}\n${body}\n\n`;
    }
    stream += 'done\n';
    const imp = spawnSync('git', ['fast-import', '--quiet'], {
      cwd: dir,
      env,
      input: stream,
      encoding: 'utf8',
      timeout: 60_000,
    });
    expect(imp.status, imp.stderr).toBe(0);

    const fullProgress: number[] = [];
    const full = await extractHistory(dir, { onProgress: (n) => fullProgress.push(n) });
    expect(fullProgress).toEqual([1000, 2000]);
    expect(full.commits.length).toBe(2005);
    expect(full.baseline).toBeUndefined();
    expect(full.commits[0][2]).toBe('c0');
    expect(full.commits[2004][2]).toBe('c2004');

    const winProgress: number[] = [];
    const win = await extractHistory(dir, { maxCommits: 1500, onProgress: (n) => winProgress.push(n) });
    expect(winProgress).toEqual([1000]);
    expect(win.commits.length).toBe(1501);
    expect(win.commits[1][2]).toBe('c505');
    expect(win.commits[win.commits.length - 1][2]).toBe('c2004');
    expect(win.commits[0][3]).toBe(git(dir, ['rev-parse', 'HEAD~1500']).slice(0, 10));

    const rw = new Replayer(win);
    const rf = new Replayer(full);
    rw.seek(0);
    expect(rw.lines[win.files.indexOf('f.txt')]).toBe((504 % 7) + 1);
    rw.seek(win.commits.length - 1);
    rf.seek(full.commits.length - 1);
    expect(rw.totals()).toEqual(rf.totals());
    expect(rw.lines[win.files.indexOf('f.txt')]).toBe((2004 % 7) + 1);
  }, 60_000);

  it('withRepo strips .git for bare repo names, keeps worktree names and cleans local signals', async () => {
    const bare = join(base, 'bare-name.git');
    execFileSync('git', ['init', '-q', '--bare', bare], { env });
    const bareInfo = await withRepo(bare, { quiet: true }, async (dir, name) => ({ dir, name }));
    expect(bareInfo.name).toBe('bare-name');
    expect(bareInfo.dir).toBe(resolve(bare));

    const dotGit = join(base, 'worktree.git');
    execFileSync('git', ['init', '-q', '-b', 'main', dotGit], { env });
    const wtName = await withRepo(dotGit, { quiet: true }, async (_dir, name) => name);
    expect(wtName).toBe('worktree.git');
    expect(existsSync(dotGit)).toBe(true);
  });

  it('withRepo remote clones without rev use --single-branch --no-tags and clean temp clones on error', async () => {
    const src = join(base, 'remote-src');
    execFileSync('git', ['init', '-q', '-b', 'main', src], { env });
    git(src, ['config', 'user.name', 'T']);
    git(src, ['config', 'user.email', 't@x']);
    git(src, ['config', 'commit.gpgsign', 'false']);
    writeFileSync(join(src, 'main.txt'), 'main\n');
    commitAll(src, 'main root', '2024-04-01T00:00:01Z');
    git(src, ['tag', '-a', '-m', 'tag on main', 'v-main']);
    git(src, ['checkout', '-qb', 'side']);
    writeFileSync(join(src, 'side.txt'), 'side\n');
    commitAll(src, 'side work', '2024-04-01T00:00:02Z');
    git(src, ['tag', 'side-tag']);
    git(src, ['checkout', '-q', 'main']);

    const url = pathToFileURL(src).href;
    let cloneTmp = '';
    await withRepo(url, { quiet: true }, async (dir, name) => {
      cloneTmp = dirname(dir);
      expect(existsSync(cloneTmp)).toBe(true);
      expect(name).toBe(repoNameFromSpec(url));
      expect((await runGit(dir, ['tag', '-l'])).trim()).toBe('');
      const branches = (await runGit(dir, ['branch', '--format=%(refname:short)'])).split('\n').map((s) => s.trim()).filter(Boolean);
      expect(branches).toContain('main');
      expect(branches).not.toContain('side');
      await expect(extractHistory(dir, { rev: 'side' })).rejects.toThrow('Unknown revision or not a commit: side');
      const h = await extractHistory(dir);
      expect(h.commits.map((c) => c[2])).toEqual(['main root']);
      return h;
    });
    expect(cloneTmp).not.toBe('');
    expect(existsSync(cloneTmp)).toBe(false);

    let failTmp = '';
    await expect(
      withRepo(url, { quiet: true, rev: 'refs/heads/side' }, async (dir, _name, signal) => {
        failTmp = dirname(dir);
        const h = await extractHistory(dir, { rev: 'refs/heads/side', signal });
        expect(h.commits.map((c) => c[2])).toEqual(['main root', 'side work']);
        throw new Error('callback exploded');
      }),
    ).rejects.toThrow('callback exploded');
    expect(failTmp).not.toBe('');
    expect(existsSync(failTmp)).toBe(false);

    const tagH = await withRepo(url, { quiet: true, rev: 'v-main' }, async (dir, _name, signal) =>
      extractHistory(dir, { rev: 'v-main', signal }),
    );
    expect(tagH.commits.map((c) => c[2])).toEqual(['main root']);
  }, 60_000);

  it('extractHistory preserves deletion and non-rename binary transitions through REWRITTEN tuples', async () => {
    const dir = join(base, 'cycle-bin');
    execFileSync('git', ['init', '-q', '-b', 'main', dir], { env });
    git(dir, ['config', 'user.name', 'T']);
    git(dir, ['config', 'user.email', 't@x']);
    git(dir, ['config', 'commit.gpgsign', 'false']);

    writeFileSync(join(dir, 'f.dat'), 'l1\nl2\nl3\n');
    commitAll(dir, 'text1', '2024-05-01T00:00:01Z');
    writeFileSync(join(dir, 'f.dat'), Buffer.from([0, 1, 0, 2]));
    commitAll(dir, 'bin1', '2024-05-01T00:00:02Z');
    writeFileSync(join(dir, 'f.dat'), 'a\nb\nc\nd\n');
    writeFileSync(join(dir, 'b.dat'), Buffer.from([0, 0, 1, 0]));
    commitAll(dir, 'text2', '2024-05-01T00:00:03Z');
    git(dir, ['rm', '-q', 'f.dat', 'b.dat']);
    commitAll(dir, 'remove', '2024-05-01T00:00:04Z');

    const h = await extractHistory(dir);
    const fi = h.files.indexOf('f.dat');
    const bi = h.files.indexOf('b.dat');
    expect(h.commits[1][4]).toContainEqual([fi, -1, -1]);
    expect(h.commits[2][4]).toContainEqual([fi, 4, 0, REWRITTEN]);
    expect(h.commits[3][4]).toHaveLength(2);
    expect(h.commits[3][4]).toContainEqual([fi, 0, 4, DELETED]);
    expect(h.commits[3][4]).toContainEqual([bi, -1, -1, DELETED]);

    const r = new Replayer(h);
    r.seek(3);
    expect(r.exists[fi]).toBe(0);
    expect(r.exists[bi]).toBe(0);
    expect(r.totals()).toEqual({ files: 0, lines: 0 });
    expect(basename(dir)).toBe('cycle-bin');
  });
});
