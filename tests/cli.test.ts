import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { intFlag, parseArgs } from '../src/cli/args';
import { assertSingleRevision, extractHistory, inspectBlobs, logArgs, runGit } from '../src/cli/extract';
import { isRemoteSpec, repoNameFromSpec, withRepo } from '../src/cli/repo';
import { Replayer } from '../src/core/replay';
import { isHistory } from '../src/core/types';
import { gitTestEnv } from './git-env';

describe('parseArgs and intFlag', () => {
  it('parses positionals, aliases, --flag=value and -- termination', () => {
    const a = parseArgs(['extract', '/tmp/some repo', '-o', 'out.json', '--max-commits=50', '-q', '--pretty']);
    expect(a.positional).toEqual(['extract', '/tmp/some repo']);
    expect(a.flags.get('output')).toBe('out.json');
    expect(a.flags.get('max-commits')).toBe('50');
    expect(a.flags.get('quiet')).toBe(true);
    expect(a.flags.get('pretty')).toBe(true);

    const b = parseArgs(['serve', '--', '--port', '-x']);
    expect(b.positional).toEqual(['serve', '--port', '-x']);
    expect(b.flags.size).toBe(0);

    const dash = parseArgs(['extract', 'src', '-o', '-', '-']);
    expect(dash.flags.get('output')).toBe('-');
    expect(dash.positional).toEqual(['extract', 'src', '-']);
  });

  it('maps short aliases and applies last flag value', () => {
    const a = parseArgs(['serve', '-p', '3000', '--port=4000', '-h', '-v']);
    expect(a.flags.get('port')).toBe('4000');
    expect(a.flags.has('p')).toBe(false);
    expect(a.flags.get('help')).toBe(true);
    expect(a.flags.get('version')).toBe(true);
  });

  it('throws when a value-taking flag lacks a value', () => {
    expect(() => parseArgs(['extract', '.', '-o'])).toThrow('Missing value for --output');
    expect(() => parseArgs(['--rev'])).toThrow('Missing value for --rev');
  });

  it('accepts only non-negative safe decimal integers in intFlag', () => {
    expect(intFlag(parseArgs([]), 'port')).toBeUndefined();
    expect(intFlag(parseArgs(['--port', '0']), 'port')).toBe(0);
    expect(intFlag(parseArgs(['--port', '4173']), 'port')).toBe(4173);
    expect(intFlag(parseArgs(['--port', ' 80 ']), 'port')).toBe(80);
    for (const bad of ['-1', '1.5', '12abc', '0x10', '1e3', '', 'NaN', '9007199254740993']) {
      expect(() => intFlag(parseArgs(['--port', bad]), 'port')).toThrow('--port expects a non-negative integer');
    }
  });
});

describe('CLI entry point', () => {
  it('imports src/cli/index.ts without executing main and exposes a programmatic main()', () => {
    const indexUrl = pathToFileURL(resolve(__dirname, '../src/cli/index.ts')).href;
    const script = `
      import { registerHooks } from 'node:module';
      import { existsSync } from 'node:fs';
      import { fileURLToPath, pathToFileURL } from 'node:url';
      registerHooks({
        resolve(specifier, context, nextResolve) {
          if (specifier.startsWith('.') && specifier.endsWith('.js') && context.parentURL) {
            const ts = fileURLToPath(new URL(specifier, context.parentURL)).replace(/\\.js$/, '.ts');
            if (existsSync(ts)) return { url: pathToFileURL(ts).href, shortCircuit: true };
          }
          return nextResolve(specifier, context);
        },
      });
      const writeOut = process.stdout.write.bind(process.stdout);
      const exitCodes = [];
      process.exit = (code) => { exitCodes.push(code ?? 0); };
      let out = '';
      let err = '';
      const origLog = console.log;
      const origErr = console.error;
      const origWrite = process.stderr.write.bind(process.stderr);
      console.log = (...args) => { out += args.join(' ') + '\\n'; };
      console.error = (...args) => { err += args.join(' ') + '\\n'; };
      process.stderr.write = (chunk) => { err += String(chunk); return true; };
      const mod = await import(${JSON.stringify(indexUrl)});
      await new Promise((r) => setTimeout(r, 50));
      const importOut = out;
      const importErr = err;
      out = '';
      err = '';
      const code = await mod.main(['--help']);
      console.log = origLog;
      console.error = origErr;
      process.stderr.write = origWrite;
      writeOut(JSON.stringify({ exitCodes, importOut, importErr, code, helpOut: out, helpErr: err }));
    `;
    const raw = execFileSync(
      process.execPath,
      ['--no-warnings', '--experimental-transform-types', '--input-type=module', '-e', script, 'sentinel-arg'],
      { encoding: 'utf8', env: gitTestEnv(), timeout: 20_000 },
    );
    const res = JSON.parse(raw);
    expect(res.importOut).toBe('');
    expect(res.importErr).toBe('');
    expect(res.exitCodes).toEqual([]);
    expect(res.code).toBe(0);
    expect(res.helpOut).toContain('Usage:');
    expect(res.exitCodes).toEqual([]);
  });

  it('runs bin/git-cityscape via main(argv) and exits with its return code or 1 on rejection', async () => {
    const { readFileSync } = await import('node:fs');
    const binSrc = readFileSync(resolve(__dirname, '../bin/git-cityscape'), 'utf8');
    const base = mkdtempSync(join(tmpdir(), 'cityscape-bin-'));
    try {
      mkdirSync(join(base, 'bin'), { recursive: true });
      mkdirSync(join(base, 'dist', 'node', 'cli'), { recursive: true });
      writeFileSync(join(base, 'bin', 'git-cityscape'), binSrc);
      writeFileSync(
        join(base, 'dist', 'node', 'cli', 'index.js'),
        `export async function main(argv) {
          if (argv[0] === 'boom') throw new Error('kaput');
          process.stdout.write('ARGS:' + JSON.stringify(argv));
          return 7;
        }\n`,
      );
      const { spawnSync } = await import('node:child_process');
      const binPath = join(base, 'bin', 'git-cityscape');
      const ok = spawnSync(process.execPath, [binPath, 'demo', '-o', 'x.json'], { encoding: 'utf8', timeout: 10_000 });
      expect(ok.status).toBe(7);
      expect(ok.stdout).toBe('ARGS:["demo","-o","x.json"]');

      const bad = spawnSync(process.execPath, [binPath, 'boom'], { encoding: 'utf8', timeout: 10_000 });
      expect(bad.status).toBe(1);
      expect(bad.stderr).toContain('git-cityscape: kaput');
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });
});

describe('revision and git log argument guards', () => {
  it('accepts single revisions and rejects ranges, negations, sets and options', () => {
    for (const rev of ['HEAD', 'main', 'v1.2.3', 'HEAD~2', 'HEAD^', 'HEAD^2', 'HEAD@{1}', 'a'.repeat(40)]) {
      expect(() => assertSingleRevision(rev)).not.toThrow();
    }
    for (const rev of ['', '-n5', '--all', '^HEAD', 'HEAD~2..HEAD', 'HEAD...other', 'HEAD^!', 'HEAD^@', 'HEAD^-']) {
      expect(() => assertSingleRevision(rev)).toThrow(/single revision/);
    }
  });

  it('builds bounded first-parent log args including --max-count=0', () => {
    const base = logArgs('abc123');
    expect(base).not.toContain('--max-count=0');
    expect(base.some((a) => a.startsWith('--max-count'))).toBe(false);
    expect(base.slice(-2)).toEqual(['abc123', '--']);
    for (const flag of ['-z', '-M', '--first-parent', '--diff-merges=first-parent', 'core.quotepath=off']) {
      expect(base).toContain(flag);
    }
    expect(logArgs('abc123', 0)).toContain('--max-count=0');
    expect(logArgs('abc123', 25)).toContain('--max-count=25');
    expect(logArgs('abc123', -3).some((a) => a.startsWith('--max-count'))).toBe(false);
    expect(logArgs('abc123', Number.NaN).some((a) => a.startsWith('--max-count'))).toBe(false);
  });
});

describe('remote spec and repo name helpers', () => {
  let localDir: string;
  beforeAll(() => {
    localDir = mkdtempSync(join(tmpdir(), 'cityscape-local-'));
  });
  afterAll(() => rmSync(localDir, { recursive: true, force: true }));

  it('detects remote URLs and scp-style specs, preferring existing local paths', () => {
    expect(isRemoteSpec(localDir)).toBe(false);
    expect(isRemoteSpec('./relative/missing')).toBe(false);
    expect(isRemoteSpec('/tmp/missing:dir/repo')).toBe(false);
    for (const spec of [
      'https://example.com/org/repo.git',
      'HTTP://example.com/org/repo',
      'git://example.com/repo.git',
      'ssh://git@example.com/org/repo.git',
      'file:///tmp/nonexistent-cityscape/repo',
      'git@github.com:org/repo.git',
      'user.name@host.example:path/repo',
    ]) {
      expect(isRemoteSpec(spec)).toBe(true);
    }
  });

  it('extracts clean repository names from URLs and paths', () => {
    expect(repoNameFromSpec('https://github.com/org/repo.git')).toBe('repo');
    expect(repoNameFromSpec('https://github.com/org/repo.git/')).toBe('repo');
    expect(repoNameFromSpec('https://github.com/org/repo.git?ref=main#frag')).toBe('repo');
    expect(repoNameFromSpec('git@github.com:org/repo.git')).toBe('repo');
    expect(repoNameFromSpec('file:///tmp/dir/my.repo.git///')).toBe('my.repo');
    expect(repoNameFromSpec('git@host:')).toBe('repository');
  });
});

describe('withRepo and extraction boundaries', () => {
  let base: string;
  let repoDir: string;
  const env = gitTestEnv();

  function git(cwd: string, ...args: string[]): string {
    return execFileSync('git', args, { cwd, env, stdio: ['ignore', 'pipe', 'pipe'] }).toString();
  }

  beforeAll(() => {
    base = mkdtempSync(join(tmpdir(), 'cityscape-cli-'));
    repoDir = join(base, 'proj');
    mkdirSync(join(repoDir, 'sub'), { recursive: true });
    git(repoDir, 'init', '-q', '-b', 'main');
    git(repoDir, 'config', 'user.name', 'Tess Ter');
    git(repoDir, 'config', 'user.email', 'tess@example.com');
    git(repoDir, 'config', 'commit.gpgsign', 'false');
    for (let i = 1; i <= 4; i++) {
      writeFileSync(join(repoDir, 'a.txt'), Array.from({ length: i * 2 }, (_, k) => `l${k}`).join('\n') + '\n');
      git(repoDir, 'add', 'a.txt');
      git(repoDir, 'commit', '-qm', `c${i}`);
      if (i === 2) git(repoDir, 'tag', '-a', '-m', 'release two', 'v2');
    }
  });

  afterAll(() => rmSync(base, { recursive: true, force: true }));

  it('opens subdirectories with the top-level repo name and cleans up signal listeners', async () => {
    const sigint = process.listenerCount('SIGINT');
    const sigterm = process.listenerCount('SIGTERM');
    const sub = join(repoDir, 'sub');
    const result = await withRepo(sub, { quiet: true }, async (dir, name, signal) => {
      expect(dir).toBe(resolve(sub));
      expect(name).toBe('proj');
      expect(signal.aborted).toBe(false);
      return runGit(dir, ['rev-parse', '--is-inside-work-tree']);
    });
    expect(result.trim()).toBe('true');

    await expect(
      withRepo(sub, { quiet: true }, async () => {
        throw new Error('callback boom');
      }),
    ).rejects.toThrow('callback boom');
    expect(process.listenerCount('SIGINT')).toBe(sigint);
    expect(process.listenerCount('SIGTERM')).toBe(sigterm);
  });

  it('handles bare repositories and rejects missing or non-git paths', async () => {
    const bare = join(base, 'bareproj.git');
    git(base, 'init', '-q', '--bare', bare);
    const name = await withRepo(bare, { quiet: true }, async (dir) => {
      const out = await runGit(dir, ['rev-parse', '--is-bare-repository']);
      return `${basename(dir)}:${out.trim()}`;
    });
    expect(name).toBe('bareproj.git:true');

    const plain = join(base, 'not-a-repo');
    mkdirSync(plain);
    await expect(withRepo(join(base, 'missing-dir'), { quiet: true }, async () => 1)).rejects.toThrow(/Path not found/);
    await expect(withRepo(plain, { quiet: true }, async () => 1)).rejects.toThrow(/Not a git repository/);
    await expect(withRepo(repoDir, { quiet: true, rev: 'HEAD..other' }, async () => 1)).rejects.toThrow(/single revision/);
  });

  it('honors maxCommits of 0 and oversized windows and resolves annotated tags', async () => {
    const zero = await extractHistory(repoDir, { maxCommits: 0 });
    expect(isHistory(zero)).toBe(true);
    expect(zero.commits).toEqual([]);
    expect(zero.files).toEqual([]);
    expect(zero.baseline).toBeFalsy();

    const all = await extractHistory(repoDir, { maxCommits: 1000 });
    expect(all.baseline).toBeUndefined();
    expect(all.commits.map((c) => c[2])).toEqual(['c1', 'c2', 'c3', 'c4']);

    const tag = await extractHistory(repoDir, { rev: 'v2' });
    expect(tag.commits.map((c) => c[2])).toEqual(['c1', 'c2']);
    await expect(extractHistory(repoDir, { rev: 'HEAD^!' })).rejects.toThrow(/single revision/);
  });

  it('extracts shallow histories without baseline and matches full tip line counts', async () => {
    const shallow = join(base, 'shallow');
    git(base, 'clone', '-q', '--depth=2', pathToFileURL(repoDir).href, shallow);
    const h = await extractHistory(shallow);
    expect(h.baseline).toBeUndefined();
    expect(h.commits.map((c) => c[2])).toEqual(['c3', 'c4']);

    const full = await extractHistory(repoDir);
    const rs = new Replayer(h);
    const rf = new Replayer(full);
    rs.seek(h.commits.length - 1);
    rf.seek(full.commits.length - 1);
    expect(rs.totals()).toEqual(rf.totals());
    expect(rs.lines[h.files.indexOf('a.txt')]).toBe(8);
  });

  it('counts lines and detects binary blobs across boundaries in inspectBlobs', async () => {
    const hashObj = (buf: Buffer): string => {
      const out = execFileSync('git', ['hash-object', '-w', '--stdin'], { cwd: repoDir, input: buf, env });
      return out.toString().trim();
    };
    const empty = hashObj(Buffer.from(''));
    const noNl = hashObj(Buffer.from('a\nb'));
    const withNl = hashObj(Buffer.from('a\nb\n'));
    const large = hashObj(Buffer.from('line\n'.repeat(60_000)));
    const nulAt7999 = hashObj(Buffer.concat([Buffer.from('a'.repeat(7999)), Buffer.from([0, 10])]));
    const nulAt8000 = hashObj(Buffer.concat([Buffer.from('a'.repeat(8000)), Buffer.from([0, 10])]));
    const tree = git(repoDir, 'rev-parse', 'HEAD^{tree}').trim();
    const missing = '1'.repeat(40);

    expect((await inspectBlobs(repoDir, [])).size).toBe(0);
    const map = await inspectBlobs(repoDir, [empty, noNl, withNl, large, nulAt7999, nulAt8000, tree, missing, empty]);
    expect(map.get(empty)).toBe(0);
    expect(map.get(noNl)).toBe(2);
    expect(map.get(withNl)).toBe(2);
    expect(map.get(large)).toBe(60_000);
    expect(map.get(nulAt7999)).toBeNull();
    expect(map.get(nulAt8000)).toBe(1);
    expect(map.get(tree)).toBeNull();
    expect(map.get(missing)).toBeNull();
  });

  it('fetches non-branch refs and branches from remotes and removes temporary clones', async () => {
    const src = join(base, 'remote-work');
    const remote = join(base, 'remote.git');
    mkdirSync(src);
    git(src, 'init', '-q', '-b', 'main');
    git(src, 'config', 'user.name', 'Tess Ter');
    git(src, 'config', 'user.email', 'tess@example.com');
    git(src, 'config', 'commit.gpgsign', 'false');
    writeFileSync(join(src, 'a.txt'), 'base\n');
    git(src, 'add', '-A');
    git(src, 'commit', '-qm', 'base commit');
    git(src, 'checkout', '-qb', 'pr-branch');
    writeFileSync(join(src, 'pr.txt'), 'pull request\n');
    git(src, 'add', '-A');
    git(src, 'commit', '-qm', 'pr work');
    git(src, 'checkout', '-qb', 'feature', 'main');
    writeFileSync(join(src, 'feat.txt'), 'feature\n');
    git(src, 'add', '-A');
    git(src, 'commit', '-qm', 'feature work');
    git(src, 'checkout', '-q', 'main');
    git(base, 'clone', '-q', '--bare', src, remote);

    const gitInRemote = (...args: string[]) =>
      execFileSync('git', args, { cwd: remote, env, stdio: ['ignore', 'pipe', 'pipe'] }).toString();
    const prSha = gitInRemote('rev-parse', 'pr-branch').trim();
    gitInRemote('update-ref', 'refs/pull/1/head', prSha);
    gitInRemote('branch', '-qD', 'pr-branch');

    const url = pathToFileURL(remote).href;
    const cityscapeTemps = () =>
      new Set(readdirSync(tmpdir()).filter((n) => n.startsWith('git-cityscape-')));
    const before = cityscapeTemps();

    const pullSubjects = await withRepo(url, { quiet: true, rev: 'refs/pull/1/head' }, async (d, _name, signal) => {
      const h = await extractHistory(d, { rev: 'refs/pull/1/head', signal });
      return h.commits.map((c) => c[2]);
    });
    expect(pullSubjects).toEqual(['base commit', 'pr work']);

    const featureSubjects = await withRepo(url, { quiet: true, rev: 'feature' }, async (d, _name, signal) => {
      const h = await extractHistory(d, { rev: 'feature', signal });
      return h.commits.map((c) => c[2]);
    });
    expect(featureSubjects).toEqual(['base commit', 'feature work']);

    await expect(
      withRepo(url, { quiet: true, rev: 'refs/missing/thing' }, (d, _name, signal) =>
        extractHistory(d, { rev: 'refs/missing/thing', signal }),
      ),
    ).rejects.toThrow(/Unknown revision/);

    const after = cityscapeTemps();
    expect([...after].filter((n) => !before.has(n))).toEqual([]);
  });

  it('isolates fixture commits from ambient git identity and repository env vars', () => {
    const prevAuthor = process.env.GIT_AUTHOR_NAME;
    const prevCommitter = process.env.GIT_COMMITTER_NAME;
    process.env.GIT_AUTHOR_NAME = 'Ambient Override';
    process.env.GIT_COMMITTER_NAME = 'Ambient Override';
    try {
      const clean = gitTestEnv();
      expect(clean.GIT_AUTHOR_NAME).toBeUndefined();
      expect(clean.GIT_COMMITTER_NAME).toBeUndefined();
      expect(clean.PATH).toBe(process.env.PATH);

      const isolated = join(base, 'isolated');
      mkdirSync(isolated);
      execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: isolated, env: clean });
      execFileSync('git', ['config', 'user.name', 'Tess Ter'], { cwd: isolated, env: clean });
      execFileSync('git', ['config', 'user.email', 'tess@example.com'], { cwd: isolated, env: clean });
      execFileSync('git', ['config', 'commit.gpgsign', 'false'], { cwd: isolated, env: clean });
      writeFileSync(join(isolated, 'f.txt'), 'hi\n');
      execFileSync('git', ['add', 'f.txt'], { cwd: isolated, env: clean });
      execFileSync('git', ['commit', '-qm', 'init'], { cwd: isolated, env: clean });
      const author = execFileSync('git', ['log', '-1', '--format=%an'], { cwd: isolated, env: clean }).toString().trim();
      expect(author).toBe('Tess Ter');
    } finally {
      if (prevAuthor === undefined) delete process.env.GIT_AUTHOR_NAME;
      else process.env.GIT_AUTHOR_NAME = prevAuthor;
      if (prevCommitter === undefined) delete process.env.GIT_COMMITTER_NAME;
      else process.env.GIT_COMMITTER_NAME = prevCommitter;
    }
  });
});
