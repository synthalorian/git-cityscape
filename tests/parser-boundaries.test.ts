import { describe, expect, it } from 'vitest';
import {
  createLosslessUtf8Decoder,
  expandRenamePath,
  HistoryBuilder,
  LogStreamParser,
  parseLog,
  parseNumstatLine,
  parseZNumstat,
  RECORD_SEP,
  unquotePath,
  type RawCommit,
} from '../src/core/parser';
import { isHistory } from '../src/core/types';

const H1 = 'a'.repeat(40);
const H2 = 'b'.repeat(40);
const B1 = '1'.repeat(40);
const B2 = '2'.repeat(40);
const Z40 = '0'.repeat(40);

function header(hash: string, ts: string | number, name: string, email: string, subject: string): string {
  return `${RECORD_SEP}${hash}\0${ts}\0${name}\0${email}\0${subject}\0`;
}

describe('text-mode path quoting and rename expansion boundaries', () => {
  it('expands nested, empty-sided and slash-normalized brace renames', () => {
    expect(expandRenamePath('src/{old/sub => new/sub}/file.ts')).toEqual({
      from: 'src/old/sub/file.ts',
      to: 'src/new/sub/file.ts',
    });
    expect(expandRenamePath('{ => lib}/x.ts')).toEqual({ from: 'x.ts', to: 'lib/x.ts' });
    expect(expandRenamePath('dir/{ => sub}/x.ts')).toEqual({ from: 'dir/x.ts', to: 'dir/sub/x.ts' });
    expect(expandRenamePath('src/{a => b}//x.ts')).toEqual({ from: 'src/a/x.ts', to: 'src/b/x.ts' });
    expect(expandRenamePath('{old => new}/')).toEqual({ from: 'old', to: 'new' });
    expect(expandRenamePath('a -> b')).toBeNull();
    expect(expandRenamePath('"plain quoted.txt"')).toBeNull();
  });

  it('handles arrows and escaped quotes inside quoted rename paths', () => {
    expect(expandRenamePath('"we => ird.ts" => plain.ts')).toEqual({ from: 'we => ird.ts', to: 'plain.ts' });
    expect(expandRenamePath(String.raw`"a\\" => "b\\c"`)).toEqual({ from: 'a\\', to: 'b\\c' });
    expect(expandRenamePath('"only left" => "c\\td.txt"')).toEqual({ from: 'only left', to: 'c\td.txt' });
  });

  it('unquotes BMP text, octal-encoded astral text and unknown escapes without corrupting siblings', () => {
    expect(unquotePath('"café\\t résumé.txt"')).toBe('café\t résumé.txt');
    expect(unquotePath('"\\360\\237\\230\\200.txt"')).toBe('😀.txt');
    expect(unquotePath('"a\\qb"')).toBe('aqb');
    expect(unquotePath('"a" ')).toBe('"a" ');
    expect(unquotePath('a"b')).toBe('a"b');
    expect(unquotePath('😀.txt')).toBe('😀.txt');

    expect(parseNumstatLine('0\t0\tfile\twith\ttabs.ts')).toEqual({
      added: 0,
      deleted: 0,
      path: 'file\twith\ttabs.ts',
    });
  });
});

describe('LogStreamParser framing and malformed-token tolerance', () => {
  it('ignores noise, invalid numstats, pre-commit tokens and non-matching raw headers', () => {
    const noiseBefore = `1\t0\tbefore-commit.txt\0:100644 100644 ${B1} ${B2} M\0before.ts\0garbage\0`;
    const c1 =
      header(H1, 1700000000, ' Ann ', 'ann@x', ' subject ') +
      'noise token\0' +
      '-1\t0\tnegative-numstat\0' +
      'abc\t0\tletters-numstat\0' +
      `:100644 100644 nothex ${B2} M\0bad-raw\0` +
      `:100644 100644 ${B1} ${B2} m\0lower-status\0` +
      `:100644 100644 ${B1} ${B2} M12junk\0junk-suffix\0` +
      '\0\n' +
      `7\t2\tpath\twith\ttab.ts\0` +
      `:100644 100644 ${B1} ${B2} C075\0copied-from.ts\0copied-to.ts\0` +
      `5\t5\t\0old name\0new\nname\0`;
    const commits = parseLog(noiseBefore + c1);
    expect(commits).toHaveLength(1);
    const c = commits[0];
    expect(c.hash).toBe(H1);
    expect(c.ts).toBe(1700000000);
    expect(c.authorName).toBe(' Ann ');
    expect(c.subject).toBe(' subject ');
    expect(c.entries).toEqual([
      { added: 7, deleted: 2, path: 'path\twith\ttab.ts' },
      { added: 5, deleted: 5, path: 'new\nname', from: 'old name' },
    ]);
    expect(c.raw).toEqual([
      {
        srcMode: '100644',
        dstMode: '100644',
        srcBlob: B1,
        dstBlob: B2,
        status: 'C',
        path: 'copied-to.ts',
        from: 'copied-from.ts',
      },
    ]);
    expect(c.deleted).toEqual([]);
  });

  it('resets state cleanly between commits and handles empty or whitespace streams', () => {
    expect(parseLog('')).toEqual([]);
    expect(parseLog('\n\n\0\0')).toEqual([]);

    const text =
      header(H1, 1, 'A', 'a@x', 'first') +
      ':100644 100644 ' + B1 + ' ' + Z40 + ' D\0gone.ts\0' +
      header(H2, 2, 'B', '', 'second with empty email') +
      '3\t1\tkept.ts\0';
    const commits = parseLog(text);
    expect(commits).toHaveLength(2);
    expect(commits[0].deleted).toEqual(['gone.ts']);
    expect(commits[1]).toMatchObject({ hash: H2, ts: 2, authorName: 'B', authorEmail: '', subject: 'second with empty email', deleted: [] });
    expect(commits[1].entries).toEqual([{ added: 3, deleted: 1, path: 'kept.ts' }]);

    const inc = parseLog(`${RECORD_SEP}${H2}\0not-a-ts\0N\0E\0S\0`);
    expect(inc[0].ts).toBe(0);
  });

  it('parseZNumstat keeps whitespace inside rename path tokens and skips junk tokens', () => {
    expect(parseZNumstat('junk\0-1\t2\tbad\0\n\n4\t0\tok.ts\0')).toEqual([
      { added: 4, deleted: 0, path: 'ok.ts' },
    ]);
    expect(parseZNumstat('1\t1\t\0old\nname\twith\ttab\0\nnew name\0')).toEqual([
      { added: 1, deleted: 1, path: '\nnew name', from: 'old\nname\twith\ttab' },
    ]);
  });
});

describe('createLosslessUtf8Decoder boundary code points', () => {
  it('decodes exact UTF-8 minimum and maximum code point boundaries', () => {
    const cps = [0x7f, 0x80, 0x7ff, 0x800, 0xd7ff, 0xe000, 0xffff, 0x10000, 0x10ffff];
    const bytes = Uint8Array.from(Buffer.from(String.fromCodePoint(...cps), 'utf8'));
    for (const step of [1, 2, 3, 5, 64]) {
      const d = createLosslessUtf8Decoder();
      let out = '';
      for (let i = 0; i < bytes.length; i += step) out += d.push(bytes.subarray(i, i + step));
      out += d.flush();
      expect(out).toBe(String.fromCodePoint(...cps));
      expect(out).toBe(Buffer.from(bytes).toString('utf8'));
    }
  });

  it('maps overlong, surrogate-adjacent and out-of-range sequences to per-byte low surrogates', () => {
    const cases: [number[], number[]][] = [
      [[0xc0, 0x80], [0xdcc0, 0xdc80]],
      [[0xc1, 0xbf], [0xdcc1, 0xdcbf]],
      [[0xe0, 0x9f, 0xbf], [0xdce0, 0xdc9f, 0xdcbf]],
      [[0xed, 0xa0, 0x80], [0xdced, 0xdca0, 0xdc80]],
      [[0xf4, 0x90, 0x80, 0x80], [0xdcf4, 0xdc90, 0xdc80, 0xdc80]],
      [[0xf5, 0x80], [0xdcf5, 0xdc80]],
      [[0xff], [0xdcff]],
      [[0xf0, 0x8f, 0xbf, 0xbf], [0xdcf0, 0xdc8f, 0xdcbf, 0xdcbf]],
    ];
    for (const [bytes, expectedUnits] of cases) {
      for (let split = 0; split <= bytes.length; split++) {
        const d = createLosslessUtf8Decoder();
        const out =
          d.push(Uint8Array.from(bytes.slice(0, split))) +
          d.push(Uint8Array.from(bytes.slice(split))) +
          d.flush();
        expect(Array.from(out, (ch) => ch.charCodeAt(0)), `${bytes} @${split}`).toEqual(expectedUnits);
      }
    }
  });

  it('buffers incomplete multi-byte tails until the next push and flushes them losslessly at EOF', () => {
    const d = createLosslessUtf8Decoder();
    expect(d.push(Uint8Array.of(0xf0))).toBe('');
    expect(d.push(Uint8Array.of(0x9f, 0x98))).toBe('');
    expect(d.push(Uint8Array.of(0x80))).toBe('😀');
    expect(d.flush()).toBe('');

    const d2 = createLosslessUtf8Decoder();
    expect(d2.push(Uint8Array.of(0xe2, 0x82))).toBe('');
    const flushed = d2.flush();
    expect(Array.from(flushed, (ch) => ch.charCodeAt(0))).toEqual([0xdce2, 0xdc82]);
    expect(d2.flush()).toBe('');

    const d3 = createLosslessUtf8Decoder();
    expect(Array.from(d3.push(Uint8Array.of(0xe2, 0x28)), (ch) => ch.charCodeAt(0))).toEqual([0xdce2, 0x28]);
    expect(d3.push(Uint8Array.of(0xa9))).toBe('\uDCA9');
    expect(d3.flush()).toBe('');
  });
});

describe('HistoryBuilder author keys, message limits and baseline flag', () => {
  const baseCommit = (over: Partial<RawCommit>): RawCommit => ({
    hash: H1,
    ts: 10,
    authorName: 'A',
    authorEmail: 'a@x',
    subject: 's',
    entries: [],
    deleted: [],
    ...over,
  });

  it('interns authors by lowercased trimmed email or name and falls back to email for blank names', () => {
    const b = new HistoryBuilder();
    b.add(baseCommit({ authorName: '  Alice Smith ', authorEmail: ' ALICE@Example.com ' }));
    b.add(baseCommit({ authorName: 'Different Display', authorEmail: 'alice@EXAMPLE.com', hash: H2 }));
    b.add(baseCommit({ authorName: 'NoEmail', authorEmail: '' }));
    b.add(baseCommit({ authorName: ' noemail ', authorEmail: '' }));
    b.add(baseCommit({ authorName: '   ', authorEmail: ' space@x.io ' }));
    const h = b.build();
    expect(h.authors).toEqual(['Alice Smith', 'NoEmail', 'space@x.io']);
    expect(h.commits.map((c) => c[1])).toEqual([0, 0, 1, 1, 2]);
  });

  it('applies exact, fractional and unit message limits and hash lengths', () => {
    const exact = new HistoryBuilder({ maxMessage: 5, hashLength: 40 });
    exact.add(baseCommit({ subject: '12345' }));
    exact.add(baseCommit({ subject: '123456', hash: 'f'.repeat(40) }));
    expect(exact.build().commits[0][2]).toBe('12345');
    expect(exact.build().commits[1][2]).toBe('1234…');
    expect(exact.build().commits[0][3]).toBe(H1);

    const unit = new HistoryBuilder({ maxMessage: 1 });
    unit.add(baseCommit({ subject: 'anything' }));
    expect(unit.build().commits[0][2]).toBe('…');

    const frac = new HistoryBuilder({ maxMessage: 4.9, hashLength: 64 });
    frac.add(baseCommit({ subject: '123456' }));
    expect(frac.build().commits[0][2]).toBe('123…');
    expect(frac.build().commits[0][3]).toBe(H1);
  });

  it('omits baseline unless flagged and interns rename destination before source', () => {
    const b = new HistoryBuilder({ repo: 'custom' });
    expect('baseline' in b.build()).toBe(false);
    b.baseline = true;
    b.add(
      baseCommit({
        entries: [{ added: 4, deleted: 1, path: 'dst/new.ts', from: 'src/old.ts' }],
      }),
    );
    const h = b.build();
    expect(h.baseline).toBe(true);
    expect(h.repo).toBe('custom');
    expect(h.files).toEqual(['dst/new.ts', 'src/old.ts']);
    expect(h.commits[0][4]).toEqual([[0, 4, 1, 1]]);
    expect(isHistory(h)).toBe(true);
  });

  it('feeds LogStreamParser output straight into HistoryBuilder without losing entries', () => {
    const commits: RawCommit[] = [];
    const p = new LogStreamParser((c) => commits.push(c));
    p.push(header(H1, 100, 'A', 'a@x', 'init') + '4\t0\ta.ts\0');
    p.push(header(H2, 101, 'A', 'a@x', 'mv') + '1\t0\t\0a.ts\0b.ts\0');
    p.end();
    const b = new HistoryBuilder();
    for (const c of commits) b.add(c);
    const h = b.build();
    expect(h.commits[1][4]).toEqual([[1, 1, 0, 0]]);
    expect(isHistory(h)).toBe(true);
  });
});
