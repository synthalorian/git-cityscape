import { describe, expect, it } from 'vitest';
import { Replayer } from '../src/core/replay';
import { BINARY_LINES, DELETED, isHistory, REWRITTEN, type Change, type CommitTuple, type History } from '../src/core/types';

function hist(files: string[], commits: CommitTuple[], authors = ['a', 'b']): History {
  return { version: 1, repo: 't', generatedAt: '', authors, files, commits };
}

interface State {
  lines: number[];
  exists: number[];
  binary: number[];
  lastAuthor: number[];
  lastTouched: number[];
}

/** Independent from-scratch linear replay of commits 0..upTo with plain JS arrays. */
function oracleAt(h: History, upTo: number): State {
  const n = h.files.length;
  const s: State = {
    lines: new Array(n).fill(0),
    exists: new Array(n).fill(0),
    binary: new Array(n).fill(0),
    lastAuthor: new Array(n).fill(-1),
    lastTouched: new Array(n).fill(-1),
  };
  const target = Math.min(h.commits.length - 1, Math.floor(upTo));
  for (let i = 0; i <= target; i++) {
    const [, author, , , changes] = h.commits[i];
    const preLines = s.lines.slice();
    const preBin = s.binary.slice();
    const clearedSources = new Set<number>();
    for (const ch of changes) {
      const from = ch[3];
      if (from !== undefined && from >= 0 && from !== ch[0] && !clearedSources.has(from)) {
        clearedSources.add(from);
        s.lines[from] = 0;
        s.exists[from] = 0;
        s.binary[from] = 0;
      }
    }
    for (const ch of changes) {
      const f = ch[0];
      const added = ch[1];
      const deleted = ch[2];
      const from = ch[3];
      if (from === DELETED) {
        s.lines[f] = 0;
        s.exists[f] = 0;
        s.binary[f] = 0;
      } else if (from === REWRITTEN) {
        s.lines[f] = Math.max(0, added);
        s.binary[f] = 0;
        s.exists[f] = 1;
      } else {
        const isRenameSource = from !== undefined && from >= 0 && from !== f;
        const base = isRenameSource ? preLines[from] : s.exists[f] ? s.lines[f] : 0;
        const wasBinary = isRenameSource ? preBin[from] === 1 : s.binary[f] === 1;
        if (added < 0 || deleted < 0) {
          s.binary[f] = 1;
          s.lines[f] = Math.max(base, BINARY_LINES);
        } else {
          s.binary[f] = 0;
          s.lines[f] = Math.max(0, (wasBinary ? 0 : base) + added - deleted);
        }
        s.exists[f] = 1;
      }
      s.lastAuthor[f] = author;
      s.lastTouched[f] = i;
    }
  }
  return s;
}

function expectStateMatches(r: Replayer, s: State): void {
  expect(r.index).toBeGreaterThanOrEqual(-1);
  expect(Array.from(r.lines)).toEqual(s.lines);
  expect(Array.from(r.exists)).toEqual(s.exists);
  expect(Array.from(r.binary)).toEqual(s.binary);
  expect(Array.from(r.lastAuthor)).toEqual(s.lastAuthor);
  expect(Array.from(r.lastTouched)).toEqual(s.lastTouched);

  let files = 0;
  let lines = 0;
  s.exists.forEach((e, f) => {
    if (e) {
      files++;
      if (!s.binary[f]) lines += s.lines[f];
    }
  });
  expect(r.totals()).toEqual({ files, lines });
}

describe('Replayer snapshot and index invariants against an independent oracle', () => {
  it('matches from-scratch replay for binary flips, rewrites, renames and deletions across random seeks', () => {
    const files = Array.from({ length: 14 }, (_, i) => `f${i}.dat`);
    let seed = 987654321;
    const rand = (max: number) => {
      seed = (Math.imul(seed, 1103515245) + 12345) >>> 0;
      return Math.floor((seed / 4294967296) * max);
    };

    const commits: CommitTuple[] = [];
    for (let i = 0; i < 70; i++) {
      const changes: Change[] = [];
      const nChanges = 1 + rand(3);
      for (let k = 0; k < nChanges; k++) {
        const f = rand(files.length);
        const kind = rand(7);
        if (kind <= 1) changes.push([f, rand(11), rand(9)]);
        else if (kind === 2) changes.push([f, -1, -1]);
        else if (kind === 3) changes.push([f, rand(31), 0, REWRITTEN]);
        else if (kind === 4) changes.push([f, 0, 0, DELETED]);
        else if (kind === 5) changes.push([f, -1, -1, DELETED]);
        else {
          const from = (f + 1 + rand(files.length - 1)) % files.length;
          changes.push([f, rand(5), rand(3), from]);
        }
      }
      commits.push([1_700_000_000 + i, rand(2), `c${i}`, `h${i}`, changes]);
    }
    const h = hist(files, commits);
    expect(isHistory(h)).toBe(true);

    const nCommits = h.commits.length;
    const peak = new Array(files.length).fill(0);
    const ever = new Array(files.length).fill(0);
    for (let i = 0; i < nCommits; i++) {
      const s = oracleAt(h, i);
      for (let f = 0; f < files.length; f++) {
        if (s.lines[f] > peak[f]) peak[f] = s.lines[f];
        if (s.exists[f]) ever[f] = 1;
      }
    }

    const targets: number[] = [];
    for (let t = 0; t < nCommits; t++) targets.push(t, t, t - 1, Math.max(0, t - 3), Math.min(nCommits - 1, t + 4));
    for (let k = 0; k < 200; k++) targets.push(rand(nCommits + 20) - 10);

    for (const snapshotInterval of [1, 3, 7, 200]) {
      const r = new Replayer(h, { snapshotInterval });
      expect(Array.from(r.peakLines)).toEqual(peak);
      expect(Array.from(r.everExists)).toEqual(ever);
      for (let f = 0; f < files.length; f++) {
        const expectedUniqueTouches = h.commits.flatMap((c, ci) => (c[4].some((ch) => ch[0] === f) ? [ci] : []));
        expect([...new Set(r.touches[f])]).toEqual(expectedUniqueTouches);
        for (let k = 1; k < r.touches[f].length; k++) {
          expect(r.touches[f][k]).toBeGreaterThanOrEqual(r.touches[f][k - 1]);
        }
        expect(r.historyOf(f, nCommits - 1).every((ci, k, arr) => ci >= 0 && ci <= nCommits - 1 && (k === 0 || ci > arr[k - 1]))).toBe(true);
      }

      const fixedHistorySnapshots = files.map((_, f) => r.historyOf(f, nCommits - 3));
      let lastTarget = -1;
      expectStateMatches(r, oracleAt(h, -1));
      expect(r.index).toBe(-1);
      for (const rawTarget of targets) {
        const expectedIdx = Math.max(-1, Math.min(nCommits - 1, Math.floor(rawTarget)));
        r.seek(rawTarget);
        expect(r.index, `seek(${rawTarget}) after ${lastTarget} interval ${snapshotInterval}`).toBe(expectedIdx);
        expectStateMatches(r, oracleAt(h, expectedIdx));
        for (let f = 0; f < files.length; f += 5) expect(r.historyOf(f, nCommits - 3)).toEqual(fixedHistorySnapshots[f]);
        lastTarget = expectedIdx;
      }
    }
  });

  it('floors fractional seeks and never partially applies a commit', () => {
    const h = hist(['x'], [[1, 0, 'a', 'h0', [[0, 10, 0]]], [2, 1, 'b', 'h1', [[0, 7, 2]]]]);
    const r = new Replayer(h, { snapshotInterval: 1 });
    r.seek(1.99);
    expect(r.index).toBe(1);
    expect(r.lines[0]).toBe(15);
    r.seek(1.01);
    expect(r.index).toBe(1);
    expect(r.lines[0]).toBe(15);
    r.seek(0.99);
    expect(r.index).toBe(0);
    expect(r.lines[0]).toBe(10);
    r.seek(-0.2);
    expect(r.index).toBe(-1);
    expect(r.lines[0]).toBe(0);
  });

  it('tracks binary placeholders, peaks and resets across text->binary->rename->text transitions', () => {
    const h = hist(
      ['big.txt', 'moved.bin'],
      [
        [1, 0, 'add text', 'h0', [[0, 50, 0]]],
        [2, 1, 'to binary', 'h1', [[0, -1, -1]]],
        [3, 0, 'rename binary', 'h2', [[1, -1, -1, 0]]],
        [4, 1, 'delta on new path', 'h3', [[1, 4, 2]]],
      ],
    );
    const r = new Replayer(h, { snapshotInterval: 2 });
    r.seek(1);
    expect(r.binary[0]).toBe(1);
    expect(r.lines[0]).toBe(50);
    expect(r.totals()).toEqual({ files: 1, lines: 0 });

    r.seek(2);
    expect(Array.from(r.exists)).toEqual([0, 1]);
    expect(Array.from(r.lines)).toEqual([0, 50]);
    expect(Array.from(r.binary)).toEqual([0, 1]);
    expect(r.totals()).toEqual({ files: 1, lines: 0 });
    expect(Array.from(r.peakLines)).toEqual([50, 50]);

    r.seek(3);
    expect(r.binary[1]).toBe(0);
    expect(r.lines[1]).toBe(2);
    expect(r.totals()).toEqual({ files: 1, lines: 2 });
    expect(Array.from(r.peakLines)).toEqual([50, 50]);
  });
});

describe('Replayer historyOf across rename swaps and untouched paths', () => {
  it('separates pre-swap path incarnations and attributes histories correctly', () => {
    const r = new Replayer(
      hist(
        ['a', 'b', 'never'],
        [
          [1, 0, 'add a', 'h0', [[0, 5, 0]]],
          [2, 1, 'add b', 'h1', [[1, 9, 0]]],
          [3, 0, 'swap names', 'h2', [[0, 0, 0, 1], [1, 0, 0, 0]]],
          [4, 1, 'edit current a', 'h3', [[0, 2, 1]]],
        ],
      ),
    );
    expect(r.historyOf(0, 1)).toEqual([0]);
    expect(r.historyOf(1, 1)).toEqual([1]);
    expect(r.historyOf(0, 2)).toEqual([1, 2]);
    expect(r.historyOf(1, 2)).toEqual([0, 2]);
    expect(r.historyOf(0, 3)).toEqual([1, 2, 3]);
    expect(r.historyOf(1, 3)).toEqual([0, 2]);

    r.seek(3);
    expect(r.historyOf(0)).toEqual([1, 2, 3]);
    expect(Object.fromEntries(r.authorsOf(0))).toEqual({ 0: 1, 1: 2 });
    expect(Object.fromEntries(r.authorsOf(1))).toEqual({ 0: 2 });

    expect(r.historyOf(2)).toEqual([]);
    expect(r.authorsOf(2).size).toBe(0);
    expect(r.authorsOf(0, -1).size).toBe(0);
    expect(r.authorsOf(0, 1_000_000)).toEqual(r.authorsOf(0));
    expect(r.lastAuthor[2]).toBe(-1);
    expect(r.lastTouched[2]).toBe(-1);
    expect(Array.from(r.everExists)).toEqual([1, 1, 0]);

    expect(r.renamedFrom.get(0)).toEqual([{ from: 1, at: 2 }]);
    expect(r.renamedFrom.get(1)).toEqual([{ from: 0, at: 2 }]);
    expect(r.renamedFrom.has(2)).toBe(false);
  });

  it('keeps chained rename edges in renamedFrom in commit order', () => {
    const r = new Replayer(
      hist(
        ['a', 'b', 'c'],
        [
          [1, 0, 'add a', 'h0', [[0, 5, 0]]],
          [2, 0, 'a -> b', 'h1', [[1, 0, 0, 0]]],
          [3, 1, 'b -> c', 'h2', [[2, 1, 0, 1]]],
        ],
      ),
    );
    expect(r.index).toBe(-1);
    expect(r.historyOf(2)).toEqual([]);
    expect(r.historyOf(2, 2)).toEqual([0, 1, 2]);
    expect(r.renamedFrom.get(1)).toEqual([{ from: 0, at: 1 }]);
    expect(r.renamedFrom.get(2)).toEqual([{ from: 1, at: 2 }]);
    expect(r.renamedFrom.has(0)).toBe(false);
    r.seek(2);
    expect(r.historyOf(2)).toEqual([0, 1, 2]);
    expect(r.lines[2]).toBe(6);
    expect(r.exists[0]).toBe(0);
    expect(r.exists[1]).toBe(0);
    expect(r.exists[2]).toBe(1);
  });
});
