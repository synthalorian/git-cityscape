import { describe, expect, it } from 'vitest';
import { buildTree, layoutCity, squarify, type Rect } from '../src/core/treemap';

// Lots are stored in a Float32Array.
const EPS = 1e-4;

function overlaps(a: Rect, b: Rect): boolean {
  return a.x < b.x + b.w - EPS && b.x < a.x + a.w - EPS && a.y < b.y + b.h - EPS && b.y < a.y + a.h - EPS;
}

function inside(r: Rect, c: Rect): boolean {
  return r.x >= c.x - EPS && r.y >= c.y - EPS && r.x + r.w <= c.x + c.w + EPS && r.y + r.h <= c.y + c.h + EPS;
}

describe('squarify', () => {
  const container = { x: 10, y: 20, w: 600, h: 400 };
  const values = [6, 6, 4, 3, 2, 2, 1];

  it('produces areas proportional to values and fills the container', () => {
    const rects = squarify(values, container);
    const total = values.reduce((a, b) => a + b, 0);
    rects.forEach((r, i) => expect(r.w * r.h).toBeCloseTo((values[i] / total) * container.w * container.h, 6));
    const area = rects.reduce((s, r) => s + r.w * r.h, 0);
    expect(area).toBeCloseTo(container.w * container.h, 6);
  });

  it('keeps rectangles inside the container without overlaps', () => {
    const rects = squarify(values, container);
    for (const r of rects) expect(inside(r, container)).toBe(true);
    for (let i = 0; i < rects.length; i++) for (let j = i + 1; j < rects.length; j++) expect(overlaps(rects[i], rects[j])).toBe(false);
  });

  it('returns rects in input order regardless of sorting', () => {
    const rects = squarify([1, 9], { x: 0, y: 0, w: 10, h: 10 });
    expect(rects[0].w * rects[0].h).toBeCloseTo(10);
    expect(rects[1].w * rects[1].h).toBeCloseTo(90);
  });

  it('matches the classic Bruls et al. example', () => {
    // 6x4 rectangle with values 6,6,4,3,2,2,1: first column holds the two 6s.
    const rects = squarify(values, { x: 0, y: 0, w: 6, h: 4 });
    expect(rects[0]).toEqual({ x: 0, y: 0, w: 3, h: 2 });
    expect(rects[1]).toEqual({ x: 0, y: 2, w: 3, h: 2 });
  });

  it('keeps aspect ratios reasonable for many items', () => {
    const many = Array.from({ length: 500 }, (_, i) => 1 + ((i * 7919) % 97));
    const rects = squarify(many, { x: 0, y: 0, w: 1000, h: 1000 });
    const ratios = rects.map((r) => Math.max(r.w / r.h, r.h / r.w));
    const avg = ratios.reduce((a, b) => a + b, 0) / ratios.length;
    expect(avg).toBeLessThan(2.5);
  });

  it('gives empty rects to zero, negative or NaN values', () => {
    const rects = squarify([0, 5, -1, Number.NaN], { x: 1, y: 1, w: 10, h: 10 });
    expect(rects[0].w * rects[0].h).toBe(0);
    expect(rects[2].w * rects[2].h).toBe(0);
    expect(rects[3].w * rects[3].h).toBe(0);
    expect(rects[1]).toEqual({ x: 1, y: 1, w: 10, h: 10 });
  });

  it('handles empty input and degenerate containers', () => {
    expect(squarify([], { x: 0, y: 0, w: 10, h: 10 })).toEqual([]);
    expect(squarify([1, 2], { x: 0, y: 0, w: 0, h: 10 }).every((r) => r.w * r.h === 0)).toBe(true);
  });
});

describe('buildTree', () => {
  it('sums weights and collapses single-directory chains', () => {
    const root = buildTree(['src/main/java/A.java', 'src/main/java/B.java', 'README.md', 'skip.txt'], [3, 2, 1, 0]);
    expect(root.weight).toBe(6);
    const names = root.children.map((c) => c.name).sort();
    expect(names).toEqual(['README.md', 'src/main/java']);
    const dir = root.children.find((c) => c.file < 0)!;
    expect(dir.weight).toBe(5);
    expect(dir.path).toBe('src/main/java');
    expect(dir.children.map((c) => c.file).sort()).toEqual([0, 1]);
  });
});

describe('layoutCity', () => {
  const paths = [
    'README.md',
    'src/index.ts',
    'src/core/a.ts',
    'src/core/b.ts',
    'src/ui/button.tsx',
    'src/ui/theme.css',
    'docs/guide.md',
    'tests/a.test.ts',
    'deleted/never.txt',
  ];
  const weights = [4, 10, 30, 12, 8, 3, 6, 9, 0];
  const layout = layoutCity(paths, weights, { width: 100, height: 100 });
  const lot = (f: number): Rect => ({ x: layout.lots[f * 4], y: layout.lots[f * 4 + 1], w: layout.lots[f * 4 + 2], h: layout.lots[f * 4 + 3] });

  it('places every weighted file inside the city without overlaps', () => {
    const city = { x: 0, y: 0, w: 100, h: 100 };
    const placed = paths.map((_, f) => f).filter((f) => weights[f] > 0);
    for (const f of placed) {
      expect(lot(f).w * lot(f).h).toBeGreaterThan(0);
      expect(inside(lot(f), city)).toBe(true);
    }
    for (let i = 0; i < placed.length; i++) for (let j = i + 1; j < placed.length; j++) expect(overlaps(lot(placed[i]), lot(placed[j]))).toBe(false);
    expect(lot(8).w * lot(8).h).toBe(0);
  });

  it('nests files inside their district rectangles', () => {
    const byPath = new Map(layout.districts.map((d) => [d.path, d]));
    expect([...byPath.keys()].sort()).toEqual(['docs', 'src', 'src/core', 'src/ui', 'tests']);
    expect(inside(byPath.get('src/core')!, byPath.get('src')!)).toBe(true);
    expect(inside(lot(2), byPath.get('src/core')!)).toBe(true);
    expect(inside(lot(4), byPath.get('src/ui')!)).toBe(true);
    expect(byPath.get('src')!.depth).toBe(0);
    expect(byPath.get('src/ui')!.depth).toBe(1);
  });

  it('records district depth per file', () => {
    expect(layout.depths[0]).toBe(0); // README.md at root
    expect(layout.depths[1]).toBe(1); // src/index.ts
    expect(layout.depths[2]).toBe(2); // src/core/a.ts
  });

  it('gives bigger files bigger lots within a district', () => {
    expect(lot(2).w * lot(2).h).toBeGreaterThan(lot(3).w * lot(3).h);
  });
});

describe('treemap extra boundaries', () => {
  it('squarify treats Infinity and -Infinity as empty and handles negative container sides', () => {
    const r = squarify([Infinity, 5, -Infinity, 0], { x: 3, y: 4, w: 10, h: 20 });
    expect(r[0]).toEqual({ x: 3, y: 4, w: 0, h: 0 });
    expect(r[2]).toEqual({ x: 3, y: 4, w: 0, h: 0 });
    expect(r[3]).toEqual({ x: 3, y: 4, w: 0, h: 0 });
    expect(r[1].w * r[1].h).toBeCloseTo(200, 6);

    for (const rect of [{ x: 7, y: 9, w: -4, h: 10 }, { x: 7, y: 9, w: 10, h: -2 }]) {
      const out = squarify([3, 1], rect);
      expect(out).toEqual([
        { x: 7, y: 9, w: 0, h: 0 },
        { x: 7, y: 9, w: 0, h: 0 },
      ]);
    }
  });

  it('squarify gives a single positive value the whole container and zeros at origin', () => {
    const out = squarify([0, 4, 0, -2], { x: 5, y: 6, w: 40, h: 10 });
    expect(out[1]).toEqual({ x: 5, y: 6, w: 40, h: 10 });
    for (const i of [0, 2, 3]) expect(out[i]).toEqual({ x: 5, y: 6, w: 0, h: 0 });
  });

  it('buildTree merges non-contiguous directories, preserves file indices and skips non-positive weights', () => {
    const root = buildTree(['src/z.ts', 'lib/x.ts', 'src/a.ts'], [2, 3, 5]);
    expect(root).toMatchObject({ name: '', path: '', file: -1, weight: 10 });
    expect(root.children.map((c) => c.name)).toEqual(['src', 'lib']);
    const srcDir = root.children[0];
    expect(srcDir.file).toBe(-1);
    expect(srcDir.weight).toBe(7);
    expect(srcDir.children.map((c) => c.file)).toEqual([0, 2]);
    expect(root.children[1]).toMatchObject({ name: 'lib', path: 'lib', weight: 3 });
    expect(root.children[1].children[0]).toMatchObject({ name: 'x.ts', path: 'lib/x.ts', file: 1, weight: 3 });

    const skipped = buildTree(['a.ts', 'b.ts', 'c.ts', 'd.ts'], [0, -3, Number.NaN]);
    expect(skipped.children).toEqual([]);
    expect(skipped.weight).toBe(0);
  });

  it('buildTree does not collapse a directory whose only child is a file', () => {
    const root = buildTree(['a/b/c/f.ts', 'a/b/g.ts'], [1, 1]);
    expect(root.children).toHaveLength(1);
    const top = root.children[0];
    expect(top.name).toBe('a/b');
    expect(top.path).toBe('a/b');
    expect(top.children.map((c) => c.name).sort()).toEqual(['c', 'g.ts']);
    const cDir = top.children.find((c) => c.name === 'c')!;
    expect(cDir.path).toBe('a/b/c');
    expect(cDir.children).toHaveLength(1);

    const single = buildTree(['src/only.ts'], [4]);
    expect(single.children).toHaveLength(1);
    expect(single.children[0]).toMatchObject({ name: 'src', path: 'src', file: -1, weight: 4 });
    expect(single.children[0].children[0]).toMatchObject({ name: 'only.ts', file: 0, weight: 4 });
  });

  it('layoutCity tiles the full custom box with zero padding and insets with default padding', () => {
    const paths = ['r.md', 'src/a.ts', 'src/b.ts', 'src/deep/c.ts', 'lib/d.ts', 'unused.ts'];
    const weights = [3, 10, 4, 2, 6, 0];
    const zeroPad = layoutCity(paths, weights, { width: 200, height: 50, padding: 0 });
    expect(zeroPad.width).toBe(200);
    expect(zeroPad.height).toBe(50);
    expect(zeroPad.lots).toHaveLength(paths.length * 4);
    expect(zeroPad.depths).toHaveLength(paths.length);

    const lot = (f: number): Rect => ({
      x: zeroPad.lots[f * 4],
      y: zeroPad.lots[f * 4 + 1],
      w: zeroPad.lots[f * 4 + 2],
      h: zeroPad.lots[f * 4 + 3],
    });
    const city = { x: 0, y: 0, w: 200, h: 50 };
    const placed = [0, 1, 2, 3, 4];
    let areaSum = 0;
    for (const f of placed) {
      expect(inside(lot(f), city)).toBe(true);
      expect(lot(f).w * lot(f).h).toBeGreaterThan(0);
      areaSum += lot(f).w * lot(f).h;
    }
    expect(areaSum).toBeGreaterThan(9999.5);
    expect(areaSum).toBeLessThanOrEqual(10000.5);
    for (let i = 0; i < placed.length; i++) {
      for (let j = i + 1; j < placed.length; j++) expect(overlaps(lot(placed[i]), lot(placed[j]))).toBe(false);
    }
    expect(lot(5)).toEqual({ x: 0, y: 0, w: 0, h: 0 });
    expect(zeroPad.depths[5]).toBe(0);

    const padded = layoutCity(paths, weights, { width: 200, height: 50 });
    let paddedArea = 0;
    for (const f of placed) paddedArea += padded.lots[f * 4 + 2] * padded.lots[f * 4 + 3];
    expect(paddedArea).toBeGreaterThan(0);
    expect(paddedArea).toBeLessThan(areaSum - 10);
  });

  it('layoutCity keeps non-negative finite lots on tiny boxes with aggressive padding and clamps depths to 255', () => {
    const tiny = layoutCity(['a/b/c/d.ts', 'a/b/e.ts'], [1, 1], {
      width: 0.4,
      height: 0.4,
      padding: 0.5,
      maxPadding: 50,
    });
    for (let f = 0; f < 2; f++) {
      const o = f * 4;
      for (let k = 0; k < 4; k++) expect(Number.isFinite(tiny.lots[o + k])).toBe(true);
      expect(tiny.lots[o + 2]).toBeGreaterThanOrEqual(0);
      expect(tiny.lots[o + 3]).toBeGreaterThanOrEqual(0);
    }

    const deepPaths: string[] = [];
    let prefix = '';
    for (let d = 1; d <= 260; d++) {
      prefix = prefix ? `${prefix}/d${d}` : `d${d}`;
      deepPaths.push(`${prefix}/leaf${d}.txt`);
    }
    const deep = layoutCity(deepPaths, deepPaths.map(() => 1));
    expect(deep.districts).toHaveLength(260);
    expect(deep.depths).toBeInstanceOf(Uint8Array);
    expect(deep.depths[0]).toBe(1);
    expect(deep.depths[254]).toBe(255);
    expect(deep.depths[255]).toBe(255);
    expect(deep.depths[259]).toBe(255);
  });
});
