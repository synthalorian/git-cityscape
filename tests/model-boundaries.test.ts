import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { CommitTuple, History } from '../src/core/types';
import { CITY_SIZE, CityModel, MAX_HEIGHT, MIN_HEIGHT, NEON, extOf, hexToRgb } from '../web/src/model';

const OTHER = '#8a7fb8';

function makeModel(files: string[], commits: CommitTuple[], authors = ['A', 'B']): CityModel {
  const h: History = { version: 1, repo: 'r', generatedAt: '', authors, files, commits };
  return new CityModel(h);
}

function expectRgbNear(actual: ArrayLike<number>, expected: [number, number, number], offset = 0): void {
  for (let i = 0; i < 3; i++) expect(actual[offset + i]).toBeCloseTo(expected[i], 6);
}

beforeEach(() => {
  vi.spyOn(console, 'info').mockImplementation(() => {});
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe('hexToRgb and extOf boundaries', () => {
  it('converts hex colors to unit RGB triples', () => {
    expect(hexToRgb('#000000')).toEqual([0, 0, 0]);
    expect(hexToRgb('#ffffff')).toEqual([1, 1, 1]);
    expect(hexToRgb('#ff2a6d')).toEqual([1, 42 / 255, 109 / 255]);
    expect(hexToRgb('#8a7fb8')).toEqual([138 / 255, 127 / 255, 184 / 255]);
    for (const c of hexToRgb('#01ffc3')) expect(c).toBeGreaterThanOrEqual(0);
    for (const c of hexToRgb('#01ffc3')) expect(c).toBeLessThanOrEqual(1);
  });

  it('maps all special basenames case-insensitively and handles multi-dot dotfiles and roots', () => {
    const special: [string, string][] = [
      ['dir/Makefile', 'makefile'],
      ['DOCKERFILE', 'dockerfile'],
      ['path/To/LiCeNsE', 'license'],
      ['README', 'readme'],
      ['Gemfile', 'gemfile'],
      ['RAKEFILE', 'rakefile'],
      ['Procfile', 'procfile'],
    ];
    for (const [p, expected] of special) expect(extOf(p)).toBe(expected);

    expect(extOf('.eslintrc.js')).toBe('js');
    expect(extOf('.env.local')).toBe('local');
    expect(extOf('.gitignore')).toBe('(none)');
    expect(extOf('Makefile.ts')).toBe('ts');
    expect(extOf('a.b.c.D')).toBe('d');
    expect(extOf('')).toBe('(none)');
    expect(extOf('.')).toBe('(none)');
    expect(extOf('dir/')).toBe('(none)');
  });
});

describe('CityModel palettes, unplaced extensions and height scaling', () => {
  it('assigns NEON to top 16 extensions and deterministic palette colors beyond 16', () => {
    const n = NEON.length + 5;
    const files = Array.from({ length: n }, (_, i) => `src/file${i}.ext${i}`);
    const commits: CommitTuple[] = files.map((_, f) => [100 + f, 0, `add ${f}`, `h${f}`, [[f, 10, 0]]]);
    const m = makeModel(files, commits, ['A']);
    expect(NEON).toHaveLength(16);
    expect(m.placed).toHaveLength(n);
    expect(m.extLegend).toHaveLength(n);
    expect(m.extLegend.reduce((s, e) => s + e.count, 0)).toBe(n);

    for (let i = 0; i < n; i++) {
      const key = `ext${i}`;
      const entry = m.extLegend[i];
      expect(entry.key).toBe(key);
      expect(entry.label).toBe(`.${key}`);
      expect(entry.count).toBe(1);
      expect(entry.color).toBe(m.extColors.get(key));
      if (i < NEON.length) {
        expect(m.extColors.get(key)).toBe(NEON[i]);
      } else {
        expect(NEON).toContain(m.extColors.get(key)!);
      }
    }

    const m2 = makeModel(files, commits, ['A']);
    for (let i = NEON.length; i < n; i++) {
      expect(m2.extColors.get(`ext${i}`)).toBe(m.extColors.get(`ext${i}`));
    }
  });

  it('ranks more than 16 authors with OTHER overflow and stable tie-breaking on equal counts', () => {
    const n = NEON.length + 3;
    const authors = Array.from({ length: n }, (_, i) => `Author ${i}`);
    const commits: CommitTuple[] = [];
    // Author i gets (n - i) commits; file 0 is touched by all so history is valid.
    for (let i = 0; i < n; i++) {
      for (let k = 0; k < n - i; k++) commits.push([1000 + commits.length, i, 'c', `h${commits.length}`, [[0, 1, 0]]]);
    }
    const m = makeModel(['f.ts'], commits, authors);
    expect(m.authorLegend).toHaveLength(n);
    for (let rank = 0; rank < n; rank++) {
      expect(m.authorLegend[rank]).toMatchObject({ label: authors[rank], key: rank, count: n - rank });
      if (rank < NEON.length) expect(m.authorColors[rank]).toBe(NEON[rank]);
      else {
        expect(m.authorColors[rank]).toBe(OTHER);
        expect(m.authorLegend[rank].color).toBe(OTHER);
      }
    }

    const tie = makeModel(
      ['f.ts'],
      [
        [1, 0, 'a', 'h0', [[0, 1, 0]]],
        [2, 2, 'b', 'h1', [[0, 1, 0]]],
        [3, 1, 'c', 'h2', [[0, 1, 0]]],
        [4, 2, 'd', 'h3', [[0, 1, 0]]],
      ],
      ['zero', 'one', 'two'],
    );
    expect(tie.authorLegend.map((e) => [e.key, e.count])).toEqual([
      [2, 2],
      [0, 1],
      [1, 1],
    ]);
  });

  it('keeps never-existing file extensions out of legend and colors those files with OTHER in ext mode', () => {
    const m = makeModel(
      ['src/live.ts', 'ghost/never.xyz', 'src/also.ts'],
      [[1, 0, 'init', 'h0', [[0, 10, 0], [2, 5, 0]]]],
    );
    expect(m.placed).toEqual([0, 2]);
    expect(m.extLegend.map((e) => e.key).sort()).toEqual(['ts']);
    expect(m.extColors.has('xyz')).toBe(false);
    expect(m.extLegend.find((e) => e.key === 'xyz')).toBeUndefined();

    for (const f of [0, 2]) {
      const lotArea = m.layout.lots[f * 4 + 2] * m.layout.lots[f * 4 + 3];
      expect(lotArea).toBeGreaterThan(0);
    }
    const ghostO = 1 * 4;
    expect(Array.from(m.layout.lots.slice(ghostO, ghostO + 4))).toEqual([0, 0, 0, 0]);

    const out = new Array<number>(8).fill(-1);
    m.color(1, out, 2);
    expectRgbNear(out, hexToRgb(OTHER), 2);
    expect(out.slice(0, 2)).toEqual([-1, -1]);
    expect(out.slice(5)).toEqual([-1, -1, -1]);
  });

  it('scales heights monotonically within bounds and handles maxPeak of 1 and negative lines', () => {
    const emptyPeak = makeModel(['empty.txt'], []);
    expect(emptyPeak.maxPeak).toBe(1);
    expect(emptyPeak.height(0)).toBe(MIN_HEIGHT);
    expect(emptyPeak.height(-10)).toBe(MIN_HEIGHT);
    for (const mode of ['linear', 'sqrt', 'log'] as const) {
      emptyPeak.setHeightMode(mode);
      expect(emptyPeak.height(1)).toBeCloseTo(MAX_HEIGHT, 8);
    }

    const m = makeModel(['big.txt'], [[1, 0, 'add', 'h0', [[0, 100, 0]]]]);
    expect(m.maxPeak).toBe(100);
    expect(CITY_SIZE * 0.25).toBe(MAX_HEIGHT);
    for (const mode of ['linear', 'sqrt', 'log'] as const) {
      m.setHeightMode(mode);
      const hs = [0, 1, 10, 50, 100, 1000].map((l) => m.height(l));
      expect(hs[0]).toBe(MIN_HEIGHT);
      expect(m.height(-1)).toBe(MIN_HEIGHT);
      for (let i = 1; i < hs.length; i++) expect(hs[i]).toBeGreaterThanOrEqual(hs[i - 1]);
      for (const h of hs) {
        expect(h).toBeGreaterThanOrEqual(MIN_HEIGHT);
        expect(h).toBeLessThanOrEqual(MAX_HEIGHT);
      }
      expect(m.height(m.maxPeak)).toBeCloseTo(MAX_HEIGHT, 8);
    }
    m.setHeightMode('log');
    const logSmall = m.height(10);
    m.setHeightMode('linear');
    expect(logSmall).toBeGreaterThan(m.height(10));
  });
});

describe('CityModel ordering, recency and version semantics', () => {
  it('breaks timestamp ties in recentCommits by descending commit index and respects limit and seek', () => {
    const ts = [100, 200, 200, 100, 300, 200];
    const commits: CommitTuple[] = ts.map((t, i) => [t, 0, `c${i}`, `h${i}`, [[0, 1, 0]]]);
    const m = makeModel(['app.ts'], commits);
    m.seek(5);
    expect(m.recentCommits(0)).toEqual([4, 5, 2, 1, 3, 0]);
    expect(m.recentCommits(0, 3)).toEqual([4, 5, 2]);
    expect(m.recentCommits(0, 1)).toEqual([4]);
    expect(m.recentCommits(0, 0)).toEqual([]);
    m.seek(2);
    expect(m.recentCommits(0, 10)).toEqual([2, 1, 0]);
  });

  it('clamps non-positive glowDecay to 1 in recency and keeps recency 0 before start or on deleted files', () => {
    const m = makeModel(
      ['a.ts', 'gone.ts'],
      [
        [1, 0, 'add', 'h0', [[0, 5, 0], [1, 5, 0]]],
        [2, 0, 'idle', 'h1', [[0, 1, 0]]],
        [3, 0, 'del gone', 'h2', [[1, 0, 5, -1]]],
      ],
    );
    m.glowDecay = 0;
    m.seek(2);
    expect(m.recency(0)).toBeCloseTo(Math.exp(-1), 10);
    m.glowDecay = -50;
    expect(m.recency(0)).toBeCloseTo(Math.exp(-1), 10);
    expect(m.recency(1)).toBe(0);
    m.seek(-1);
    expect(m.recency(0)).toBe(0);
  });

  it('only bumps version on seek when floored replay index changes, and setters always bump', () => {
    const m = makeModel(
      ['a.ts'],
      [
        [1, 0, '0', 'h0', [[0, 1, 0]]],
        [2, 0, '1', 'h1', [[0, 1, 0]]],
        [3, 0, '2', 'h2', [[0, 1, 0]]],
      ],
    );
    const v0 = m.version;
    m.seek(1.8);
    expect(m.index).toBe(1);
    expect(m.version).toBe(v0 + 1);
    m.seek(1.2);
    expect(m.index).toBe(1);
    expect(m.version).toBe(v0 + 1);

    m.setColorMode('author');
    m.setColorMode('author');
    expect(m.colorMode).toBe('author');
    expect(m.version).toBe(v0 + 3);
    m.setHeightMode('log');
    expect(m.version).toBe(v0 + 4);
  });
});
