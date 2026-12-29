import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, rmSync, symlinkSync, writeFileSync, appendFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { extractHistory, runGit } from '../src/cli/extract';
import { withRepo } from '../src/cli/repo';
import { pathToFileURL } from 'node:url';
import {
  expandRenamePath,
  createLosslessUtf8Decoder,
  HistoryBuilder,
  LogStreamParser,
  parseLog,
  parseNumstatLine,
  parseZNumstat,
  unquotePath,
  type RawCommit,
} from '../src/core/parser';
import { Replayer } from '../src/core/replay';
import { gitTestEnv } from './git-env';

const RS = '\x1e';
const US = '\x1f';

function header(hash: string, ts: number, name: string, email: string, subject: string): string {
  return `${RS}${hash}\0${ts}\0${name}\0${email}\0${subject}`;
}

describe('parseNumstatLine (text mode)', () => {
  it('parses a plain entry', () => {
    expect(parseNumstatLine('12\t3\tsrc/app.ts')).toEqual({ added: 12, deleted: 3, path: 'src/app.ts' });
  });

  it('marks binary files with -1', () => {
    expect(parseNumstatLine('-\t-\tassets/logo.png')).toEqual({ added: -1, deleted: -1, path: 'assets/logo.png' });
  });

  it('expands {old => new} renames inside a directory', () => {
    expect(parseNumstatLine('1\t2\tsrc/{core => lib}/util.ts')).toEqual({
      added: 1,
      deleted: 2,
      path: 'src/lib/util.ts',
      from: 'src/core/util.ts',
    });
  });

  it('expands renames with an empty side', () => {
    expect(expandRenamePath('{ => packages/web}/index.ts')).toEqual({ from: 'index.ts', to: 'packages/web/index.ts' });
    expect(expandRenamePath('src/{old => }/x.ts')).toEqual({ from: 'src/old/x.ts', to: 'src/x.ts' });
  });

  it('expands file-name renames', () => {
    expect(expandRenamePath('docs/{a.md => b.md}')).toEqual({ from: 'docs/a.md', to: 'docs/b.md' });
    expect(parseNumstatLine('0\t0\told.txt => new.txt')).toEqual({ added: 0, deleted: 0, path: 'new.txt', from: 'old.txt' });
  });

  it('returns null for non-numstat lines', () => {
    expect(parseNumstatLine(' create mode 100644 a.txt')).toBeNull();
    expect(parseNumstatLine('')).toBeNull();
    expect(expandRenamePath('plain/path.ts')).toBeNull();
  });

  it('unquotes C-style quoted paths', () => {
    expect(unquotePath('"tab\\there.txt"')).toBe('tab\there.txt');
    expect(unquotePath('"caf\\303\\251.md"')).toBe('café.md');
    expect(unquotePath('normal.txt')).toBe('normal.txt');
  });

  it('preserves astral characters in C-style quoted paths', () => {
    expect(unquotePath('"assets/😀.txt"')).toBe('assets/😀.txt');
    expect(unquotePath('"😀-caf\\303\\251\\t.txt"')).toBe('😀-café\t.txt');
  });

  it('handles backslash escapes, octal runs and malformed quoting in unquotePath', () => {
    expect(unquotePath('"\\a\\b\\f\\v\\r\\n\\t\\\\\\""')).toBe('\x07\b\f\v\r\n\t\\"');
    expect(unquotePath('"\\101\\102\\103"')).toBe('ABC');
    expect(unquotePath('"unterminated')).toBe('"unterminated');
    expect(unquotePath('"')).toBe('"');
    expect(unquotePath('"abc' + '\\"')).toBe('abc' + '\\');
  });

  it('parses separately quoted rename paths produced by git', () => {
    expect(parseNumstatLine('0\t0\t"a\\tb.txt" => "c\\td.txt"')).toEqual({
      added: 0,
      deleted: 0,
      from: 'a\tb.txt',
      path: 'c\td.txt',
    });
    expect(parseNumstatLine('0\t0\t"q\\"uote.txt" => other => file.txt')).toEqual({
      added: 0,
      deleted: 0,
      from: 'q"uote.txt',
      path: 'other => file.txt',
    });
    expect(parseNumstatLine('0\t0\tweird => name.txt => "q\\"uote2.txt"')).toEqual({
      added: 0,
      deleted: 0,
      from: 'weird => name.txt',
      path: 'q"uote2.txt',
    });
    expect(parseNumstatLine('4\t1\t"a\\nb.txt"')).toEqual({ added: 4, deleted: 1, path: 'a\nb.txt' });
    expect(expandRenamePath('"unterminated => "closed"')).toBeNull();
  });
});

const Z40 = '0'.repeat(40);
const B1 = '1'.repeat(40);
const B2 = '2'.repeat(40);

describe('-z log stream parsing', () => {
  const record =
    header('a'.repeat(40), 1700000000, 'Ada', 'ada@x.io', 'Rename & delete') +
    `\0\n:100644 000000 ${B1} ${Z40} D\0img.png\0` +
    `:100644 100644 ${B1} ${B1} R100\0src/a/x.ts\0src/a/y.ts\0` +
    `:100644 100644 ${B1} ${B2} M\0README.md\0` +
    '-\t-\timg.png\0' +
    '0\t0\t\0src/a/x.ts\0src/a/y.ts\0' +
    '5\t1\tREADME.md\0';

  it('parses header, raw entries, renames, binary and deletions', () => {
    const [c] = parseLog(record);
    expect(c.hash).toBe('a'.repeat(40));
    expect(c.ts).toBe(1700000000);
    expect(c.authorName).toBe('Ada');
    expect(c.authorEmail).toBe('ada@x.io');
    expect(c.subject).toBe('Rename & delete');
    expect(c.entries).toEqual([
      { added: -1, deleted: -1, path: 'img.png' },
      { added: 0, deleted: 0, path: 'src/a/y.ts', from: 'src/a/x.ts' },
      { added: 5, deleted: 1, path: 'README.md' },
    ]);
    expect(c.deleted).toEqual(['img.png']);
    expect(c.raw).toEqual([
      { status: 'D', srcMode: '100644', dstMode: '000000', srcBlob: B1, dstBlob: Z40, path: 'img.png' },
      { status: 'R', srcMode: '100644', dstMode: '100644', srcBlob: B1, dstBlob: B1, path: 'src/a/y.ts', from: 'src/a/x.ts' },
      { status: 'M', srcMode: '100644', dstMode: '100644', srcBlob: B1, dstBlob: B2, path: 'README.md' },
    ]);
  });

  it('keeps paths containing spaces, arrows and braces literally', () => {
    const r = header('b'.repeat(40), 1, 'B', 'b@x', 'odd') + '\0\n3\t0\tweird {a => b} name.txt\0';
    const [c] = parseLog(r);
    expect(c.entries).toEqual([{ added: 3, deleted: 0, path: 'weird {a => b} name.txt' }]);
  });

  it('does not treat record or unit separators in paths and subjects as framing', () => {
    const odd = `before${RS}${'c'.repeat(40)}after`;
    const r =
      header('b'.repeat(40), 1, `Na${US}me`, 'b@x', `sub${RS}ject${US}x`) +
      `\0\n:000000 100644 ${Z40} ${B1} A\0${odd}\0` +
      `:100644 100644 ${B1} ${B2} R090\0${RS}old\0new${RS}\0` +
      `3\t0\t${odd}\0` +
      `1\t1\t\0${RS}old\0new${RS}\0` +
      header('d'.repeat(40), 2, 'D', 'd@x', 'next') +
      '\0\n2\t0\tf\0';
    const commits = parseLog(r);
    expect(commits).toHaveLength(2);
    expect(commits[0].authorName).toBe(`Na${US}me`);
    expect(commits[0].subject).toBe(`sub${RS}ject${US}x`);
    expect(commits[0].entries).toEqual([
      { added: 3, deleted: 0, path: odd },
      { added: 1, deleted: 1, path: `new${RS}`, from: `${RS}old` },
    ]);
    expect(commits[0].raw!.map((e) => e.path)).toEqual([odd, `new${RS}`]);
    expect(commits[1].entries).toEqual([{ added: 2, deleted: 0, path: 'f' }]);
  });

  it('parses control characters, quotes and arrows in paths without touching the filesystem', () => {
    const ctrl = `odd${RS}name${US}\t"q" > arrow\n`;
    const r =
      header('b'.repeat(40), 1, 'B', 'b@x', `sub${RS}${US}`) +
      `\0\n:000000 100644 ${Z40} ${B1} A\0${ctrl}\0` +
      `:100644 100644 ${B1} ${B2} R100\0${ctrl}\0target => with "quotes"\0` +
      `2\t0\t${ctrl}\0` +
      '0\t0\t\0' + `${ctrl}\0target => with "quotes"\0`;
    const [c] = parseLog(r);
    expect(c.subject).toBe(`sub${RS}${US}`);
    expect(c.entries).toEqual([
      { added: 2, deleted: 0, path: ctrl },
      { added: 0, deleted: 0, path: 'target => with "quotes"', from: ctrl },
    ]);
  });

  it('handles commits without file changes', () => {
    const r = header('c'.repeat(40), 2, 'C', 'c@x', 'empty') + '\0' + header('d'.repeat(40), 3, 'D', 'd@x', 'next') + '\0\n1\t0\tf\0';
    const commits = parseLog(r);
    expect(commits).toHaveLength(2);
    expect(commits[0].entries).toEqual([]);
    expect(commits[1].entries).toHaveLength(1);
  });

  it('produces identical results regardless of chunk boundaries', () => {
    const text = record + record.replace('a'.repeat(40), 'e'.repeat(40));
    const whole = parseLog(text);
    const chunked: RawCommit[] = [];
    const p = new LogStreamParser((c) => chunked.push(c));
    for (const ch of text) p.push(ch);
    p.end();
    expect(chunked).toEqual(whole);
    expect(whole).toHaveLength(2);
  });
});

describe('createLosslessUtf8Decoder', () => {
  it('decodes valid UTF-8 and round-trips invalid bytes losslessly across arbitrary chunk splits', () => {
    const bytes = new Uint8Array([
      0x63, 0x61, 0x66, 0xc3, 0xa9, 0x2f, // "café/"
      0xe2, 0x82, 0xac, // euro sign
      0xef, 0xbf, 0xbd, // literal U+FFFD
      0xe9, // invalid lone byte 0xe9
      0x2e, 0x74, 0x78, 0x74, 0x00,
      0xe8, // invalid lone byte 0xe8
      0x00,
      0xed, 0xa0, 0x80, // CESU-8 encoded surrogate (invalid UTF-8)
      0xf0, 0x9f, 0x8e, // truncated 4-byte sequence at end
    ]);
    for (let split = 0; split <= bytes.length; split++) {
      const d = createLosslessUtf8Decoder();
      const text = d.push(bytes.subarray(0, split)) + d.push(bytes.subarray(split)) + d.flush();
      const expected =
        'café/€\ufffd' + String.fromCharCode(0xdce9) + '.txt\0' + String.fromCharCode(0xdce8) + '\0' +
        String.fromCharCode(0xdced, 0xdca0, 0xdc80) +
        String.fromCharCode(0xdcf0, 0xdc9f, 0xdc8e);
      expect(text).toBe(expected);
    }

    // Byte-by-byte feeding must give the same result as one chunk.
    const d = createLosslessUtf8Decoder();
    let text = '';
    for (const b of bytes) text += d.push(Uint8Array.of(b));
    text += d.flush();
    expect(text.includes('\ufffd')).toBe(true); // only the literal U+FFFD survives
    expect(text.indexOf(String.fromCharCode(0xdce9))).toBeGreaterThan(text.indexOf('\ufffd'));
  });

  it('keeps non-UTF-8 path tokens distinct through LogStreamParser and JSON', () => {
    const enc = new TextEncoder();
    const p1 = new Uint8Array([...enc.encode('caf'), 0xe9, ...enc.encode('.txt')]);
    const p2 = new Uint8Array([...enc.encode('caf'), 0xe8, ...enc.encode('.txt')]);
    const tokens = [
      enc.encode(`${RS}${'a'.repeat(40)}`),
      enc.encode('1'),
      enc.encode('A'),
      enc.encode('a@x'),
      enc.encode('init'),
      enc.encode(`\n:000000 100644 ${Z40} ${B1} A`),
      p1,
      enc.encode(`:000000 100644 ${Z40} ${B1} A`),
      p2,
      new Uint8Array([...enc.encode('3\t0\t'), ...p1]),
      new Uint8Array([...enc.encode('1\t0\t'), ...p2]),
    ];
    const bytes: number[] = [];
    tokens.forEach((t, i) => {
      if (i > 0) bytes.push(0);
      bytes.push(...t);
    });
    const all = Uint8Array.from(bytes);
    const commits: RawCommit[] = [];
    const p = new LogStreamParser((c) => commits.push(c));
    const dec = createLosslessUtf8Decoder();
    for (let i = 0; i < all.length; i += 3) p.push(dec.push(all.subarray(i, i + 3)));
    p.push(dec.flush());
    p.end();
    expect(commits).toHaveLength(1);
    const b = new HistoryBuilder();
    b.add(commits[0]);
    const h = b.build();
    expect(h.files).toHaveLength(2);
    expect(h.files[0]).not.toBe(h.files[1]);
    expect(h.commits[0][4]).toEqual([[0, 3, 0], [1, 1, 0]]);
    const roundTripped = JSON.parse(JSON.stringify(h));
    expect(roundTripped.files).toEqual(h.files);
    expect(roundTripped.commits[0][4]).toEqual(h.commits[0][4]);
  });
});

describe('parseZNumstat', () => {
  it('parses plain, binary and rename entries', () => {
    expect(parseZNumstat('1\t2\ta\0-\t-\tb.png\0' + '0\t0\t\0old\0new\0')).toEqual([
      { added: 1, deleted: 2, path: 'a' },
      { added: -1, deleted: -1, path: 'b.png' },
      { added: 0, deleted: 0, path: 'new', from: 'old' },
    ]);
  });

  it('skips truncated rename pairs and tolerates leading newlines', () => {
    expect(parseZNumstat('\n1\t2\ta\0\n0\t0\t\0only-old')).toEqual([{ added: 1, deleted: 2, path: 'a' }]);
    expect(parseZNumstat('')).toEqual([]);
  });
});

describe('stream framing and builder options', () => {
  it('parses copies, type changes, unterminated final tokens and bad timestamps', () => {
    const text =
      `${RS}abc\0not-a-number\0Name\0n@x\0sub\0` +
      `\n:100644 100644 ${B1} ${B2} C85\0orig.ts\0copy.ts\0` +
      `:100644 120000 ${B1} ${B2} T\0link\0` +
      `${RS}def\0${'0'}\0B\0b@x\0no-nul-at-eof\0` +
      '2\t0\tlast.txt';
    const commits = parseLog(text);
    expect(commits).toHaveLength(2);
    expect(commits[0].ts).toBe(0);
    expect(commits[0].raw!.map((r) => r.status)).toEqual(['C', 'T']);
    expect(commits[0].raw![0].from).toBe('orig.ts');
    expect(commits[0].entries).toEqual([]);
    expect(commits[1]).toMatchObject({ hash: 'def', ts: 0, subject: 'no-nul-at-eof', entries: [{ added: 2, deleted: 0, path: 'last.txt' }] });
  });

  it('applies maxMessage and hashLength bounds and handles self-renames and fallback authors', () => {
    const b = new HistoryBuilder({ maxMessage: 5, hashLength: 7 });
    b.add({ hash: 'abcdef0123456789', ts: 1, authorName: '  ', authorEmail: '', subject: '123456789', deleted: [], entries: [{ added: 2, deleted: 1, path: 'a', from: 'a' }] });
    b.add({ hash: 'ffeeddccbbaa', ts: 2, authorName: '', authorEmail: 'e@x', subject: 'short', deleted: [], entries: [] });
    const h = b.build();
    expect(h.commits[0]).toEqual([1, 0, '1234…', 'abcdef0', [[0, 2, 1]]]);
    expect(h.commits[1][2]).toBe('short');
    expect(h.commits[1][3]).toBe('ffeeddc');
    expect(h.authors).toEqual(['unknown', 'e@x']);

    const zero = new HistoryBuilder({ maxMessage: 0 });
    zero.add({ hash: 'abc', ts: 1, authorName: 'A', authorEmail: 'a@x', subject: 'hello', deleted: [], entries: [] });
    expect(zero.build().commits[0][2]).toBe('…');
  });
});

describe('HistoryBuilder', () => {
  it('interns authors by email and encodes renames and deletions', () => {
    const b = new HistoryBuilder({ repo: 'demo' });
    b.add({ hash: '1'.repeat(40), ts: 1, authorName: 'Ann', authorEmail: 'ANN@x.io', subject: 'init', deleted: [], entries: [{ added: 10, deleted: 0, path: 'a.ts' }] });
    b.add({
      hash: '2'.repeat(40),
      ts: 2,
      authorName: 'Ann B.',
      authorEmail: 'ann@x.io',
      subject: 'mv',
      deleted: ['gone.bin'],
      entries: [
        { added: 1, deleted: 0, path: 'b.ts', from: 'a.ts' },
        { added: -1, deleted: -1, path: 'gone.bin' },
      ],
    });
    const h = b.build();
    expect(h.authors).toEqual(['Ann']);
    expect(h.files).toEqual(['a.ts', 'b.ts', 'gone.bin']);
    expect(h.commits[0]).toEqual([1, 0, 'init', '1111111111', [[0, 10, 0]]]);
    expect(h.commits[1][4]).toEqual([
      [1, 1, 0, 0],
      [2, -1, -1, -1],
    ]);
  });
});

describe('extractHistory against a real repository', () => {
  let dir: string;
  const git = (...args: string[]) =>
    execFileSync('git', args, {
      cwd: dir,
      stdio: ['ignore', 'pipe', 'pipe'],
      env: gitTestEnv(),
    }).toString();

  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), 'cityscape-test-'));
    git('init', '-q', '-b', 'main');
    git('config', 'user.name', 'Tess Ter');
    git('config', 'user.email', 'tess@example.com');
    git('config', 'commit.gpgsign', 'false');
    mkdirSync(join(dir, 'src/core'), { recursive: true });
    writeFileSync(join(dir, 'src/core/util.ts'), 'a\nb\nc\nd\n');
    writeFileSync(join(dir, 'logo.png'), Buffer.from([0, 1, 2, 3, 0, 255]));
    writeFileSync(join(dir, 'README.md'), '# hi\n');
    git('add', '-A');
    git('commit', '-qm', 'init');
    mkdirSync(join(dir, 'src/lib'));
    git('mv', 'src/core/util.ts', 'src/lib/util.ts');
    appendFileSync(join(dir, 'src/lib/util.ts'), 'e\n');
    git('rm', '-q', 'logo.png');
    git('add', '-A');
    git('commit', '-qm', 'move util, drop logo');
    git('checkout', '-qb', 'feature');
    appendFileSync(join(dir, 'README.md'), 'feature\nmore\n');
    git('commit', '-qam', 'feature work');
    git('checkout', '-q', 'main');
    writeFileSync(join(dir, 'main.txt'), 'x\n');
    git('add', 'main.txt');
    git('commit', '-qm', 'main work');
    git('merge', '-q', '--no-ff', '--no-edit', 'feature');
  });

  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  it('extracts first-parent history with renames, binary deletes and merge diffs', async () => {
    const h = await extractHistory(dir, { repo: 'fixture' });
    expect(h.repo).toBe('fixture');
    expect(h.authors).toEqual(['Tess Ter']);
    expect(h.commits.map((c) => c[2])).toEqual(['init', 'move util, drop logo', 'main work', "Merge branch 'feature'"]);
    const idx = (p: string) => h.files.indexOf(p);
    expect(h.commits[1][4]).toEqual(
      expect.arrayContaining([
        [idx('src/lib/util.ts'), 1, 0, idx('src/core/util.ts')],
        [idx('logo.png'), -1, -1, -1],
      ]),
    );
    // The merge commit carries the first-parent diff (feature branch changes).
    expect(h.commits[3][4]).toEqual([[idx('README.md'), 2, 0]]);

    const r = new Replayer(h);
    r.seek(h.commits.length - 1);
    expect(r.lines[idx('src/lib/util.ts')]).toBe(5);
    expect(r.exists[idx('src/core/util.ts')]).toBe(0);
    expect(r.exists[idx('logo.png')]).toBe(0);
    expect(r.lines[idx('README.md')]).toBe(3);
    expect(r.totals()).toEqual({ files: 3, lines: 9 });
  });

  it('adds a baseline commit when limiting the window', async () => {
    const h = await extractHistory(dir, { maxCommits: 2 });
    expect(h.baseline).toBe(true);
    expect(h.commits).toHaveLength(3);
    const r = new Replayer(h);
    r.seek(h.commits.length - 1);
    expect(r.lines[h.files.indexOf('src/lib/util.ts')]).toBe(5);
    expect(r.lines[h.files.indexOf('README.md')]).toBe(3);
  });

  it('walks a requested branch and rejects invalid revisions and ranges', async () => {
    const h = await extractHistory(dir, { rev: 'feature' });
    expect(h.commits.map((c) => c[2])).toEqual(['init', 'move util, drop logo', 'feature work']);
    await expect(extractHistory(dir, { rev: 'no-such-branch' })).rejects.toThrow(/Unknown revision/);
    await expect(extractHistory(dir, { rev: 'HEAD~2..HEAD' })).rejects.toThrow(/single revision/);
    await expect(extractHistory(dir, { rev: '^HEAD' })).rejects.toThrow(/single revision/);
    await expect(extractHistory(dir, { rev: '--output=/tmp/x' })).rejects.toThrow(/single revision/);
  });
});

describe('extractHistory edge cases', () => {
  const dirs: string[] = [];
  const env = gitTestEnv();
  function repo(): { dir: string; git: (...args: string[]) => string } {
    const dir = mkdtempSync(join(tmpdir(), 'cityscape-edge-'));
    dirs.push(dir);
    const git = (...args: string[]) => execFileSync('git', args, { cwd: dir, stdio: ['ignore', 'pipe', 'pipe'], env }).toString();
    git('init', '-q', '-b', 'main');
    git('config', 'user.name', 'Tess Ter');
    git('config', 'user.email', 'tess@example.com');
    git('config', 'commit.gpgsign', 'false');
    return { dir, git };
  }
  afterAll(() => dirs.forEach((d) => rmSync(d, { recursive: true, force: true })));

  it('returns an empty history for a repository without commits', async () => {
    const { dir } = repo();
    const h = await extractHistory(dir);
    expect(h.commits).toEqual([]);
    await expect(extractHistory(dir, { rev: 'main' })).rejects.toThrow(/Unknown revision/);
  });

  it('records binary-to-text conversions with an absolute line count', async () => {
    const { dir, git } = repo();
    writeFileSync(join(dir, 'data.bin'), Buffer.from([0, 1, 2, 0, 3]));
    git('add', '-A');
    git('commit', '-qm', 'binary');
    writeFileSync(join(dir, 'data.bin'), 'one\ntwo\nthree');
    git('commit', '-qam', 'now text');
    appendFileSync(join(dir, 'data.bin'), '\nfour\n');
    git('commit', '-qam', 'more text');
    const h = await extractHistory(dir);
    const f = h.files.indexOf('data.bin');
    expect(h.commits[1][4]).toEqual([[f, 3, 0, -2]]);
    const r = new Replayer(h);
    r.seek(0);
    expect(r.binary[f]).toBe(1);
    r.seek(1);
    expect(r.binary[f]).toBe(0);
    expect(r.lines[f]).toBe(3);
    r.seek(2);
    expect(r.lines[f]).toBe(4);
  });

  it('keeps emptied files, and handles subjects and paths containing separators', async () => {
    const { dir, git } = repo();
    const odd = 'odd name.txt';
    writeFileSync(join(dir, odd), 'a\nb\n');
    writeFileSync(join(dir, 'x.txt'), 'a\nb\nc\n');
    git('add', '-A');
    git('commit', '-qm', `init ${RS} with ${US} separators`);
    writeFileSync(join(dir, 'x.txt'), '');
    git('commit', '-qam', 'empty x');
    const h = await extractHistory(dir);
    expect(h.files).toContain(odd);
    expect(h.commits[0][2]).toBe(`init ${RS} with ${US} separators`);
    const r = new Replayer(h);
    r.seek(1);
    expect(r.lines[h.files.indexOf(odd)]).toBe(2);
    expect(r.exists[h.files.indexOf('x.txt')]).toBe(1);
    expect(r.lines[h.files.indexOf('x.txt')]).toBe(0);
  });

  it('records binary-to-text renames with text line counts while keeping binary renames binary', async () => {
    const { dir, git } = repo();
    const binaryBody = Buffer.from('l1\n'.repeat(100), 'utf8');
    writeFileSync(join(dir, 'convert.bin'), Buffer.concat([Buffer.from([0]), binaryBody]));
    writeFileSync(join(dir, 'keep.bin'), Buffer.from([0, 7, 8, 0, 9]));
    git('add', '-A');
    git('commit', '-qm', 'add binaries');

    git('mv', 'convert.bin', 'converted.txt');
    writeFileSync(join(dir, 'converted.txt'), binaryBody);
    git('mv', 'keep.bin', 'moved.bin');
    git('add', '-A');
    git('commit', '-qm', 'rename binaries');

    const rawShow = git('show', '--numstat', '-z', '--format=', 'HEAD');
    expect(parseZNumstat(rawShow).find((e) => e.path === 'converted.txt')).toMatchObject({ added: -1, from: 'convert.bin' });

    const h = await extractHistory(dir);
    const r = new Replayer(h);
    r.seek(h.commits.length - 1);
    const to = h.files.indexOf('converted.txt');
    const moved = h.files.indexOf('moved.bin');
    expect(h.files[h.commits[1][4].find((c) => c[0] === to)![3]!]).toBe('convert.bin');
    expect(r.exists[to]).toBe(1);
    expect(r.binary[to]).toBe(0);
    expect(r.lines[to]).toBe(100);
    expect(r.exists[h.files.indexOf('convert.bin')]).toBe(0);
    expect(r.exists[moved]).toBe(1);
    expect(r.binary[moved]).toBe(1);
    expect(r.totals()).toEqual({ files: 2, lines: 100 });
  });

  it.skipIf(process.platform === 'win32')('resolves binary-to-symlink type changes to text symlink lengths', async () => {
    const { dir, git } = repo();
    writeFileSync(join(dir, 'thing'), Buffer.from([0, 1, 2, 0, 255]));
    git('add', '-A');
    git('commit', '-qm', 'add binary file');

    rmSync(join(dir, 'thing'));
    symlinkSync('target-name', join(dir, 'thing'));
    git('add', '-A');
    git('commit', '-qm', 'turn binary into symlink');

    const rawShow = git('show', '--numstat', '-z', '--format=', 'HEAD');
    expect(parseZNumstat(rawShow)).toEqual([{ added: -1, deleted: -1, path: 'thing' }]);

    const h = await extractHistory(dir);
    const r = new Replayer(h);
    r.seek(1);
    const f = h.files.indexOf('thing');
    expect(r.exists[f]).toBe(1);
    expect(r.binary[f]).toBe(0);
    expect(r.lines[f]).toBe(1);
    expect(r.totals()).toEqual({ files: 1, lines: 1 });
  });

  it('builds a complete baseline tree for windows starting after the root', async () => {
    const { dir, git } = repo();
    writeFileSync(join(dir, 'a.txt'), '1\n2\n');
    writeFileSync(join(dir, 'b.bin'), Buffer.from([0, 3, 4]));
    git('add', '-A');
    git('commit', '-qm', 'c1');
    writeFileSync(join(dir, 'a.txt'), '1\n2\n3\n');
    mkdirSync(join(dir, 'sub'));
    writeFileSync(join(dir, 'sub/c.md'), '# hi\n');
    git('add', '-A');
    git('commit', '-qm', 'c2');
    writeFileSync(join(dir, 'a.txt'), '1\n');
    git('add', '-A');
    git('commit', '-qm', 'c3');

    const parent = git('rev-parse', 'HEAD~1').trim();
    const h = await extractHistory(dir, { maxCommits: 1 });
    expect(h.baseline).toBe(true);
    expect(h.commits).toHaveLength(2);
    expect(h.commits[0][3]).toBe(parent.slice(0, 10));

    const r = new Replayer(h);
    r.seek(0);
    const a = h.files.indexOf('a.txt');
    const b = h.files.indexOf('b.bin');
    const c = h.files.indexOf('sub/c.md');
    expect([r.exists[a], r.lines[a], r.exists[b], r.binary[b], r.exists[c], r.lines[c]]).toEqual([1, 3, 1, 1, 1, 1]);
    r.seek(1);
    expect(r.lines[a]).toBe(1);
    expect(r.totals()).toEqual({ files: 3, lines: 2 });
  });

  it.skipIf(process.platform === 'win32')('keeps non-UTF-8 filenames distinct in real git extraction and baselines', async () => {
    const { dir, git } = repo();
    const p1 = Buffer.concat([Buffer.from(dir + '/caf'), Buffer.from([0xe9]), Buffer.from('.txt')]);
    const p2 = Buffer.concat([Buffer.from(dir + '/caf'), Buffer.from([0xe8]), Buffer.from('.txt')]);
    writeFileSync(p1, 'one\ntwo\nthree\n');
    writeFileSync(p2, 'a\n');
    git('add', '-A');
    git('commit', '-qm', 'latin1 names');
    writeFileSync(p2, 'a\nb\n');
    writeFileSync(join(dir, 'later.txt'), 'x\n');
    git('add', '-A');
    git('commit', '-qm', 'edit second and add third');

    const h = await extractHistory(dir);
    expect(h.files).toHaveLength(3);
    const unique = new Set(h.files);
    expect(unique.size).toBe(3);
    const r = new Replayer(h);
    r.seek(0);
    expect(r.totals()).toEqual({ files: 2, lines: 4 });
    const f3 = h.files.findIndex((_, idx) => r.lines[idx] === 3);
    const f1 = h.files.findIndex((_, idx) => r.lines[idx] === 1 && r.exists[idx]);
    expect(f3).toBeGreaterThanOrEqual(0);
    expect(f1).toBeGreaterThanOrEqual(0);
    r.seek(1);
    expect(r.totals()).toEqual({ files: 3, lines: 6 });
    expect(r.lines[f3]).toBe(3);
    expect(r.lines[f1]).toBe(2);

    const hw = await extractHistory(dir, { maxCommits: 1 });
    expect(hw.baseline).toBe(true);
    const rw = new Replayer(hw);
    rw.seek(0);
    expect(rw.totals()).toEqual({ files: 2, lines: 4 });
    expect(new Set(hw.files).size).toBe(3);
  });

  it('cancels running git processes through the abort signal', async () => {
    const { dir } = repo();
    const ac = new AbortController();
    ac.abort();
    await expect(runGit(dir, ['status'], { signal: ac.signal })).rejects.toThrow(/abort/i);
  });

  it('clones remote branches and tags when a revision is requested', async () => {
    const { dir, git } = repo();
    writeFileSync(join(dir, 'a.txt'), 'a\n');
    git('add', '-A');
    git('commit', '-qm', 'init');
    git('checkout', '-qb', 'side');
    writeFileSync(join(dir, 'b.txt'), 'b\n');
    git('add', '-A');
    git('commit', '-qm', 'side work');
    git('tag', 'v1');
    git('checkout', '-q', 'main');
    git('branch', '-qD', 'side');
    const url = pathToFileURL(dir).href;
    const subjects = await withRepo(url, { quiet: true, rev: 'v1' }, async (d, _name, signal) => {
      const h = await extractHistory(d, { rev: 'v1', signal });
      return h.commits.map((c) => c[2]);
    });
    expect(subjects).toEqual(['init', 'side work']);
  });

  it('matches -z ground truth when parsing text numstat for quoted and unicode renames', () => {
    const { dir, git } = repo();
    writeFileSync(join(dir, 'café.txt'), 'cafe\n');
    writeFileSync(join(dir, 'plain.ts'), 'plain\n');
    writeFileSync(join(dir, 'sp ace.txt'), 'space\n');
    git('add', '-A');
    git('commit', '-qm', 'init');
    git('mv', 'café.txt', 'résumé.txt');
    git('mv', 'plain.ts', 'plain2.ts');
    git('mv', 'sp ace.txt', 'renamed space.txt');
    git('commit', '-qm', 'renames');

    const z = parseZNumstat(git('show', '--numstat', '-z', '--format=', 'HEAD'));
    const text = execFileSync('git', ['-c', 'core.quotePath=true', 'show', '--numstat', '--format=', 'HEAD'], {
      cwd: dir,
      stdio: ['ignore', 'pipe', 'pipe'],
      env,
    }).toString('utf8');
    const textEntries = text
      .split('\n')
      .filter((l) => l.trim() !== '')
      .flatMap((line) => {
        const e = parseNumstatLine(line);
        return e ? [e] : [];
      });
    expect(textEntries).toHaveLength(z.length);
    const byPath = (a: { path: string }, b: { path: string }) => a.path.localeCompare(b.path);
    expect(textEntries.map((e) => ({ ...e })).sort(byPath)).toEqual(z.map((e) => ({ ...e })).sort(byPath));

    const h = extractHistory(dir);
    return h.then((hist) => {
      const r = new Replayer(hist);
      r.seek(hist.commits.length - 1);
      expect(r.lines[hist.files.indexOf('résumé.txt')]).toBe(1);
      expect(r.lines[hist.files.indexOf('plain2.ts')]).toBe(1);
      expect(r.lines[hist.files.indexOf('renamed space.txt')]).toBe(1);
    });
  });
});
