import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import type { Server } from 'node:http';
import { devNull, tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { intFlag, parseArgs } from '../src/cli/args';
import { main } from '../src/cli/index';
import { openBrowser, serveHistory } from '../src/cli/serve';
import { Replayer } from '../src/core/replay';
import { isHistory, type History } from '../src/core/types';
import { gitTestEnv } from './git-env';

const serveRefs = vi.hoisted(() => ({
  realServe: undefined as unknown as typeof import('../src/cli/serve').serveHistory,
}));

vi.mock('../src/cli/serve', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/cli/serve')>();
  serveRefs.realServe = actual.serveHistory;
  return {
    ...actual,
    serveHistory: vi.fn(actual.serveHistory),
    openBrowser: vi.fn(() => {}),
  };
});

function captureIo() {
  let out = '';
  let err = '';
  const logs: string[] = [];
  vi.spyOn(process.stdout, 'write').mockImplementation((chunk: unknown) => {
    out += String(chunk);
    return true;
  });
  vi.spyOn(process.stderr, 'write').mockImplementation((chunk: unknown) => {
    err += String(chunk);
    return true;
  });
  vi.spyOn(console, 'log').mockImplementation((...args: unknown[]) => {
    logs.push(args.map(String).join(' '));
  });
  return { logs, out: () => out, err: () => err };
}

describe('parseArgs and intFlag extra boundaries', () => {
  it('handles empty = values, short alias = values and = on boolean flags', () => {
    const a = parseArgs(['-o=out.json', '--output=', '--pretty=false', '-p', '--quiet']);
    expect(a.flags.get('output')).toBe('');
    expect(a.flags.get('pretty')).toBe(true);
    expect(a.flags.has('port')).toBe(true);
    expect(a.flags.get('port')).toBe('--quiet');
    expect(a.flags.has('quiet')).toBe(false);

    const b = parseArgs(['-q=false', '-p=8080']);
    expect(b.flags.get('quiet')).toBe(true);
    expect(b.flags.get('port')).toBe('8080');
  });

  it('stops option parsing at the first -- and keeps later -- tokens positional', () => {
    const a = parseArgs(['--pretty', '--', '--output', 'x', '--', '-q', '', '-']);
    expect(a.flags.size).toBe(1);
    expect(a.flags.get('pretty')).toBe(true);
    expect(a.positional).toEqual(['--output', 'x', '--', '-q', '', '-']);
  });

  it('enforces exact safe-integer limits and rejects boolean flag values', () => {
    expect(intFlag(parseArgs(['--max-commits', '007']), 'max-commits')).toBe(7);
    expect(intFlag(parseArgs(['--max-commits', '9007199254740991']), 'max-commits')).toBe(9007199254740991);
    expect(() => intFlag(parseArgs(['--max-commits', '9007199254740992']), 'max-commits')).toThrow(
      '--max-commits expects a non-negative integer',
    );
    expect(() => intFlag(parseArgs(['--max-commits', '+5']), 'max-commits')).toThrow('--max-commits');
    expect(() => intFlag(parseArgs(['-q']), 'quiet')).toThrow('--quiet expects a non-negative integer');
  });
});

describe('main(argv) command dispatch and IO', () => {
  let base: string;
  let repoDir: string;
  const gitBaseEnv = gitTestEnv({ GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: devNull });

  const git = (cwd: string, args: string[], extraEnv: Record<string, string> = {}) =>
    execFileSync('git', args, { cwd, env: { ...gitBaseEnv, ...extraEnv }, encoding: 'utf8', timeout: 20_000 }).trim();

  beforeAll(() => {
    base = mkdtempSync(join(tmpdir(), 'cityscape-main-'));
    repoDir = join(base, 'sample-repo');
    execFileSync('git', ['init', '-q', '-b', 'main', repoDir], { env: gitBaseEnv });
    git(repoDir, ['config', 'user.name', 'Main Tester']);
    git(repoDir, ['config', 'user.email', 'main@example.com']);
    git(repoDir, ['config', 'commit.gpgsign', 'false']);
    for (let i = 1; i <= 4; i++) {
      writeFileSync(join(repoDir, 'a.txt'), Array.from({ length: i * 3 }, (_, k) => `line ${k}`).join('\n') + '\n');
      git(repoDir, ['add', 'a.txt']);
      const date = `2024-03-01T00:00:0${i}Z`;
      git(repoDir, ['commit', '-qm', `c${i}`], { GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date });
      if (i === 2) git(repoDir, ['tag', '-a', '-m', 'v2 tag', 'v2']);
    }
  });

  afterAll(() => {
    rmSync(base, { recursive: true, force: true });
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('prints help with exit 1 for no command and exit 0 for help flags or help command', async () => {
    let io = captureIo();
    expect(await main([])).toBe(1);
    expect(io.logs.join('\n')).toContain('Usage:');
    vi.restoreAllMocks();

    io = captureIo();
    expect(await main(['help'])).toBe(0);
    expect(io.logs.join('\n')).toContain('Usage:');
    vi.restoreAllMocks();

    io = captureIo();
    expect(await main(['extract', '-h'])).toBe(0);
    expect(io.logs.join('\n')).toContain('Extract options:');
    expect(io.err()).toBe('');
  });

  it('handles --version and rejects unknown commands and missing specs', async () => {
    const io = captureIo();
    expect(await main(['--version', 'unknown-cmd'])).toBe(0);
    expect(io.logs).toHaveLength(1);
    expect(io.logs[0].trim().length).toBeGreaterThan(0);
    vi.restoreAllMocks();

    await expect(main(['bogus'])).rejects.toThrow(/Unknown command: bogus/);
    await expect(main(['bogus'])).rejects.toThrow(/Usage:/);
    await expect(main(['extract'])).rejects.toThrow('extract: missing <path-or-git-url>');
    await expect(main(['serve'])).rejects.toThrow('serve: missing <path-or-git-url>');
    await expect(main(['demo', '--commits', 'nope'])).rejects.toThrow('--commits expects a non-negative integer');
  });

  it('rejects the removed --all-parents flag before touching the repo', async () => {
    await expect(main(['extract', repoDir, '--all-parents', '-q'])).rejects.toThrow('--all-parents is no longer supported');
  });

  it('writes demo JSON deterministically in compact or 1-space pretty form', async () => {
    const f1 = join(base, 'demo1.json');
    const f2 = join(base, 'demo2.json');
    const prettyPath = join(base, 'demo-pretty.json');

    let io = captureIo();
    expect(await main(['demo', '-o', f1, '--commits', '40', '--seed', '123'])).toBe(0);
    expect(io.out()).toBe('');
    expect(io.err()).toContain(`Wrote ${f1} (`);
    vi.restoreAllMocks();

    captureIo();
    expect(await main(['demo', '-o', f2, '--commits', '40', '--seed', '123'])).toBe(0);
    expect(await main(['demo', '-o', prettyPath, '--commits', '40', '--seed', '123', '--pretty'])).toBe(0);

    const text1 = readFileSync(f1, 'utf8');
    const parsed = JSON.parse(text1) as History;
    expect(text1).toBe(readFileSync(f2, 'utf8'));
    expect(text1).toBe(JSON.stringify(parsed));
    expect(readFileSync(prettyPath, 'utf8')).toBe(JSON.stringify(parsed, null, 1));
    expect(isHistory(parsed)).toBe(true);
    expect(parsed.repo).toBe('neon-drive (demo)');
    expect(parsed.commits.length).toBeGreaterThan(0);
    expect(parsed.commits.length).toBeLessThanOrEqual(40);

    const zeroPath = join(base, 'demo-zero.json');
    expect(await main(['demo', '-o', zeroPath, '--commits', '0'])).toBe(0);
    const zero = JSON.parse(readFileSync(zeroPath, 'utf8')) as History;
    expect(isHistory(zero)).toBe(true);
    expect(zero.commits).toEqual([]);
  });

  it('writes demo JSON to stdout for -o - with trailing newline and no file output', async () => {
    const io = captureIo();
    expect(await main(['demo', '-o', '-', '--commits', '12', '--seed', '5', '--pretty'])).toBe(0);
    const out = io.out();
    expect(out.endsWith('\n')).toBe(true);
    expect(out.startsWith('{\n "version": 1,')).toBe(true);
    expect(io.err()).toBe('');
    const parsed = JSON.parse(out) as History;
    expect(isHistory(parsed)).toBe(true);
  });

  it('extracts to stdout quietly and to a pretty windowed file whose replay matches full tip', async () => {
    let io = captureIo();
    expect(await main(['extract', repoDir, '-o', '-', '-q'])).toBe(0);
    expect(io.err()).toBe('');
    const fullText = io.out();
    expect(fullText.endsWith('\n')).toBe(true);
    const full = JSON.parse(fullText) as History;
    expect(isHistory(full)).toBe(true);
    expect(full.repo).toBe(basename(repoDir));
    expect(full.commits.map((c) => c[2])).toEqual(['c1', 'c2', 'c3', 'c4']);
    vi.restoreAllMocks();

    const outPath = join(base, 'window.json');
    io = captureIo();
    expect(await main(['extract', repoDir, '-o', outPath, '--max-commits', '2', '--pretty', '-q'])).toBe(0);
    expect(io.out()).toBe('');
    expect(io.err()).toBe('');
    const text = readFileSync(outPath, 'utf8');
    const win = JSON.parse(text) as History;
    expect(text).toBe(JSON.stringify(win, null, 1));
    expect(win.baseline).toBe(true);
    expect(win.commits.map((c) => c[2])).toEqual([
      'Baseline: repository state before the extracted window',
      'c3',
      'c4',
    ]);

    const rw = new Replayer(win);
    const rf = new Replayer(full);
    rw.seek(win.commits.length - 1);
    rf.seek(full.commits.length - 1);
    expect(rw.totals()).toEqual(rf.totals());
    expect(Array.from(rw.lines)).toEqual(Array.from(rf.lines));

    const tagPath = join(base, 'tag.json');
    expect(await main(['extract', repoDir, '-o', tagPath, '-q', '--rev', 'v2'])).toBe(0);
    const tagged = JSON.parse(readFileSync(tagPath, 'utf8')) as History;
    expect(tagged.commits.map((c) => c[2])).toEqual(['c1', 'c2']);

    await expect(main(['extract', join(base, 'does-not-exist'), '-o', '-', '-q'])).rejects.toThrow(/Path not found/);
    await expect(main(['extract', repoDir, '-o', '-', '-q', '--rev', 'HEAD~2..HEAD'])).rejects.toThrow(/single revision/);
    expect(existsSync(outPath)).toBe(true);
  });

  it('serve command extracts, listens, logs url, opens browser with --open and serves history', async () => {
    const webRoot = join(base, 'serve-web');
    mkdirSync(webRoot, { recursive: true });
    writeFileSync(join(webRoot, 'index.html'), '<html>serve-ok</html>');

    const serveMock = vi.mocked(serveHistory);
    const openMock = vi.mocked(openBrowser);
    serveMock.mockClear();
    openMock.mockClear();
    openMock.mockImplementation(() => {});

    const first = await runServeCommand(repoDir, ['--port', '0', '--web-root', webRoot, '--host', '127.0.0.1', '--open', '-q']);
    try {
      const { server, url } = first.info;
      expect(new URL(url).port).not.toBe('0');
      expect(first.logs[0]).toBe(`git-cityscape serving ${basename(repoDir)} at ${url}`);
      expect(first.logs[1]).toBe('Press Ctrl+C to stop.');
      expect(openMock).toHaveBeenCalledTimes(1);
      expect(openMock).toHaveBeenCalledWith(url);
      expect(serveMock.mock.calls[0][1]).toEqual({ port: 0, host: '127.0.0.1', webRoot });

      const page = await fetch(url);
      expect(page.status).toBe(200);
      expect(await page.text()).toBe('<html>serve-ok</html>');
      const served = (await (await fetch(new URL('/history.json', url))).json()) as History;
      expect(isHistory(served)).toBe(true);
      expect(served.repo).toBe(basename(repoDir));
      expect(served.commits.map((c) => c[2])).toEqual(['c1', 'c2', 'c3', 'c4']);
      expect(server.listening).toBe(true);
      expect(first.settled()).toBe(false);
    } finally {
      await first.close();
    }

    serveMock.mockClear();
    openMock.mockClear();
    const second = await runServeCommand(repoDir, ['--port', '0', '--web-root', webRoot, '-q']);
    try {
      expect(openMock).not.toHaveBeenCalled();
      expect(new URL(second.info.url).hostname).toBe('localhost');
      expect((await (await fetch(new URL('/history.json', second.info.url))).json()).commits).toHaveLength(4);
    } finally {
      await second.close();
    }

    serveMock.mockImplementation(serveRefs.realServe);
    serveMock.mockClear();
    const plainDir = join(base, 'serve-missing-index');
    mkdirSync(plainDir, { recursive: true });
    await expect(main(['serve', repoDir, '--web-root', plainDir, '-q'])).rejects.toThrow(/Web app not found/);
    expect(serveMock).toHaveBeenCalledTimes(1);

    serveMock.mockClear();
    await expect(main(['serve', repoDir, '--port', 'abc', '--web-root', webRoot, '-q'])).rejects.toThrow(
      '--port expects a non-negative integer',
    );
    expect(serveMock).not.toHaveBeenCalled();
  }, 30_000);
});

async function runServeCommand(repoDir: string, extraArgs: string[]) {
  const logs: string[] = [];
  const stdoutSpy = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
  const stderrSpy = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
  const logSpy = vi.spyOn(console, 'log').mockImplementation((...args: unknown[]) => {
    logs.push(args.map(String).join(' '));
  });

  let settled = false;
  let resolveServed!: (info: { server: Server; url: string }) => void;
  const servedPromise = new Promise<{ server: Server; url: string }>((r) => {
    resolveServed = r;
  });

  vi.mocked(serveHistory).mockImplementation(async (h, o) => {
    const info = await serveRefs.realServe(h, o);
    resolveServed(info);
    return info;
  });

  const pending = main(['serve', repoDir, ...extraArgs]);
  void pending.then(
    () => {
      settled = true;
    },
    () => {
      settled = true;
    },
  );

  const info = await servedPromise;
  for (let i = 0; i < 10; i++) await Promise.resolve();

  const close = async () => {
    info.server.closeAllConnections();
    await new Promise<void>((ok) => info.server.close(() => ok()));
    stdoutSpy.mockRestore();
    stderrSpy.mockRestore();
    logSpy.mockRestore();
  };

  return { info, logs, settled: () => settled, close };
}
