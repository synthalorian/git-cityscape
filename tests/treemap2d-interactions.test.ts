import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { CommitTuple, History } from '../src/core/types';
import { CityModel } from '../web/src/model';
import { Treemap2D } from '../web/src/treemap2d';

interface FakeEvent {
  clientX: number;
  clientY: number;
  pointerId: number;
  deltaY: number;
  preventDefault: ReturnType<typeof vi.fn>;
}

interface FillCall {
  style: unknown;
  x: number;
  y: number;
  w: number;
  h: number;
}

interface StrokeCall {
  style: unknown;
  lineWidth: number;
  x: number;
  y: number;
  w: number;
  h: number;
}

function defaultHistory(): History {
  const commits: CommitTuple[] = [[1000, 0, 'init', 'h0', [[0, 40, 0], [1, 20, 0], [2, 30, 0], [3, 10, 0]]]];
  for (let i = 1; i <= 9; i++) commits.push([1000 + i, 0, `edit ${i}`, `h${i}`, [[1, 1, 0]]]);
  commits.push([2000, 0, 'delete root', 'h-del', [[3, 0, 10, -1]]]);
  return {
    version: 1,
    repo: 'r',
    generatedAt: '',
    authors: ['a'],
    files: ['src/a.ts', 'src/b.ts', 'lib/c.ts', 'root.md'],
    commits,
  };
}

function setup(opts: { height?: number; width?: number; history?: History; left?: number; top?: number } = {}) {
  const height = opts.height ?? 600;
  const width = opts.width ?? 800;
  const listeners = new Map<string, ((e: FakeEvent) => void)[]>();
  const fills: FillCall[] = [];
  const strokes: StrokeCall[] = [];
  const texts: { text: string; x: number; y: number }[] = [];
  const transforms: number[][] = [];
  const gradient = { addColorStop: vi.fn() };

  const ctx = {
    fillStyle: '' as unknown,
    strokeStyle: '' as unknown,
    lineWidth: 1,
    shadowColor: '',
    shadowBlur: 0,
    font: '',
    textBaseline: '',
    setTransform: (...args: number[]) => {
      transforms.push(args);
    },
    createLinearGradient: () => gradient,
    fillRect: (x: number, y: number, w: number, h: number) => {
      fills.push({ style: ctx.fillStyle, x, y, w, h });
    },
    strokeRect: (x: number, y: number, w: number, h: number) => {
      strokes.push({ style: ctx.strokeStyle, lineWidth: ctx.lineWidth, x, y, w, h });
    },
    fillText: (text: string, x: number, y: number) => {
      texts.push({ text, x, y });
    },
    save: () => {},
    restore: () => {},
  };

  const canvas = {
    className: '',
    style: {} as Record<string, string>,
    width: 0,
    height: 0,
    addEventListener: (type: string, fn: (e: FakeEvent) => void) => {
      const list = listeners.get(type) ?? [];
      list.push(fn);
      listeners.set(type, list);
    },
    setPointerCapture: () => {},
    getBoundingClientRect: () => ({
      left: opts.left ?? 0,
      top: opts.top ?? 0,
      width: canvas.width,
      height: canvas.height,
      right: (opts.left ?? 0) + canvas.width,
      bottom: (opts.top ?? 0) + canvas.height,
    }),
    getContext: () => ctx,
  };

  vi.stubGlobal('document', { createElement: (tag: string) => (tag === 'canvas' ? canvas : {}) });
  vi.stubGlobal('window', { devicePixelRatio: 1, innerWidth: width, innerHeight: height });

  const container = { clientWidth: width, clientHeight: height, appendChild: vi.fn() } as unknown as HTMLElement;
  const onSelect = vi.fn();
  const onHover = vi.fn();
  const t = new Treemap2D(container, { onSelect, onHover });

  const fire = (type: string, props: Partial<FakeEvent> = {}) => {
    const e: FakeEvent = {
      clientX: 0,
      clientY: 0,
      pointerId: 1,
      deltaY: 0,
      ...props,
      preventDefault: vi.fn(),
    };
    for (const fn of listeners.get(type) ?? []) fn(e);
    return e;
  };

  const priv = t as unknown as {
    scale(): number;
    origin(): [number, number];
    toWorld(x: number, y: number): [number, number];
  };

  const model = new CityModel(opts.history ?? defaultHistory());
  model.seek(0);

  const screenOfLotCenter = (f: number): [number, number] => {
    const lots = model.layout.lots;
    const [ox, oy] = priv.origin();
    const s = priv.scale();
    const rect = canvas.getBoundingClientRect();
    const wx = lots[f * 4] + lots[f * 4 + 2] / 2;
    const wy = lots[f * 4 + 1] + lots[f * 4 + 3] / 2;
    return [rect.left + ox + wx * s, rect.top + oy + wy * s];
  };

  const fileFills = () => fills.filter((c) => typeof c.style === 'string' && (c.style as string).startsWith('rgb('));

  const resetDrawLog = () => {
    fills.length = 0;
    strokes.length = 0;
    texts.length = 0;
  };

  return { t, model, canvas, container, fire, onSelect, onHover, priv, fills, strokes, texts, transforms, fileFills, resetDrawLog, screenOfLotCenter };
}

beforeEach(() => {
  vi.spyOn(console, 'info').mockImplementation(() => {});
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('Treemap2D zoom, pan and reset', () => {
  it('clamps zoom to [0.5, 40] and keeps the world point under the cursor fixed even at limits', () => {
    const s = setup({ left: 17, top: 23 });
    s.t.setModel(s.model);
    s.t.setVisible(true);

    const s0 = s.priv.scale();
    for (let i = 0; i < 25; i++) {
      const e = s.fire('wheel', { clientX: 123, clientY: 234, deltaY: -100_000 });
      expect(e.preventDefault).toHaveBeenCalledOnce();
    }
    expect(s.priv.scale()).toBeCloseTo(40 * s0, 6);

    for (const [cx, cy] of [[123, 234], [0, 0], [700, 500]]) {
      for (const deltaY of [-500, 800, -100_000, 100_000]) {
        const [wx, wy] = s.priv.toWorld(cx, cy);
        s.fire('wheel', { clientX: cx, clientY: cy, deltaY });
        const [nx, ny] = s.priv.toWorld(cx, cy);
        expect(Math.abs(nx - wx)).toBeLessThan(1e-6);
        expect(Math.abs(ny - wy)).toBeLessThan(1e-6);
        expect(s.priv.scale()).toBeGreaterThanOrEqual(0.5 * s0 - 1e-6);
        expect(s.priv.scale()).toBeLessThanOrEqual(40 * s0 + 1e-6);
      }
    }

    for (let i = 0; i < 30; i++) s.fire('wheel', { clientX: 200, clientY: 200, deltaY: 100_000 });
    expect(s.priv.scale()).toBeCloseTo(0.5 * s0, 6);
  });

  it('resets pan and zoom on double-click and resetView after gestures', () => {
    const s = setup({ left: 5, top: 9 });
    s.t.setModel(s.model);
    s.t.setVisible(true);
    const before = (s.t.render(0), s.fileFills().map((f) => [f.x, f.y, f.w, f.h]));

    s.fire('wheel', { clientX: 300, clientY: 200, deltaY: -300 });
    s.fire('pointerdown', { clientX: 100, clientY: 100, pointerId: 2 });
    s.fire('pointermove', { clientX: 160, clientY: 140, pointerId: 2 });
    s.fire('pointerup', { clientX: 160, clientY: 140, pointerId: 2 });
    s.resetDrawLog();
    s.t.render(0);
    expect(s.fileFills().map((f) => [f.x, f.y, f.w, f.h])).not.toEqual(before);

    s.fire('dblclick');
    s.resetDrawLog();
    s.t.render(0);
    expect(s.fileFills().map((f) => [f.x, f.y, f.w, f.h])).toEqual(before);

    s.fire('wheel', { clientX: 300, clientY: 200, deltaY: -300 });
    s.t.resetView();
    s.resetDrawLog();
    s.t.render(0);
    expect(s.fileFills().map((f) => [f.x, f.y, f.w, f.h])).toEqual(before);
  });
});

describe('Treemap2D resize and render gating', () => {
  it('caps DPR at 2, floors backing dimensions and falls back to window size on zero container', () => {
    const s = setup({ width: 801, height: 503 });
    s.t.setModel(s.model);
    s.t.setVisible(true);
    (window as unknown as { devicePixelRatio: number }).devicePixelRatio = 3;
    s.t.resize();
    expect(s.canvas.width).toBe(801 * 2);
    expect(s.canvas.height).toBe(503 * 2);
    expect(s.canvas.style.width).toBe('801px');
    expect(s.canvas.style.height).toBe('503px');
    s.t.render(0);
    expect(s.transforms.at(-1)).toEqual([2, 0, 0, 2, 0, 0]);

    (window as unknown as { devicePixelRatio: number }).devicePixelRatio = 1.5;
    s.t.resize();
    expect(s.canvas.width).toBe(Math.floor(801 * 1.5));
    expect(s.canvas.height).toBe(Math.floor(503 * 1.5));
    s.resetDrawLog();
    s.t.render(0);
    expect(s.transforms.at(-1)).toEqual([1.5, 0, 0, 1.5, 0, 0]);

    (window as unknown as { devicePixelRatio: number }).devicePixelRatio = 0;
    (s.container as { clientWidth: number }).clientWidth = 0;
    (s.container as { clientHeight: number }).clientHeight = 0;
    (window as unknown as { innerWidth: number; innerHeight: number }).innerWidth = 1024;
    (window as unknown as { innerWidth: number; innerHeight: number }).innerHeight = 768;
    s.t.resize();
    expect(s.canvas.width).toBe(1024);
    expect(s.canvas.height).toBe(768);
    expect(s.canvas.style.width).toBe('1024px');
    expect(s.canvas.style.height).toBe('768px');
  });

  it('skips drawing while hidden or without a model and toggles display style', () => {
    const s = setup();
    s.t.setVisible(true);
    s.resetDrawLog();
    s.t.render(0);
    expect(s.fills).toEqual([]);

    s.t.setModel(s.model);
    s.t.render(0);
    expect(s.fills.length).toBeGreaterThan(0);

    s.t.setVisible(false);
    expect(s.canvas.style.display).toBe('none');
    s.resetDrawLog();
    s.t.render(0);
    expect(s.fills).toEqual([]);

    s.t.setVisible(true);
    expect(s.canvas.style.display).toBe('block');
    s.t.render(0);
    expect(s.fills.length).toBeGreaterThan(0);
  });

  it('draws only existing placed files with minimum 0.6px rects and white selection stroke', () => {
    const h = defaultHistory();
    h.files.push('src/tiny.ts');
    h.commits[0][4].push([4, 1, 0]);
    h.commits.push([3000, 0, 'tiny edit', 'h-t', [[4, 1, 0]]]);
    const s = setup({ history: h });
    s.t.setModel(s.model);
    s.t.setVisible(true);

    s.model.seek(0);
    s.t.render(0);
    expect(s.fileFills()).toHaveLength(5);

    s.model.seek(10);
    s.resetDrawLog();
    s.t.render(0);
    expect(s.fileFills()).toHaveLength(4);

    s.model.seek(-1);
    s.resetDrawLog();
    s.t.render(0);
    expect(s.fileFills()).toHaveLength(0);
    expect(s.fills.length).toBeGreaterThan(0);

    s.model.seek(10);
    s.model.glowDecay = 1;
    s.model.selected = -1;
    s.resetDrawLog();
    s.t.render(0);
    expect(s.strokes.filter((st) => st.style === '#ffffff')).toHaveLength(0);

    s.model.selected = 0;
    expect(s.model.recency(0)).toBeLessThan(0.05);
    s.resetDrawLog();
    s.t.render(0);
    const white = s.strokes.filter((st) => st.style === '#ffffff');
    expect(white).toHaveLength(1);
    expect(white[0].lineWidth).toBe(2);

    for (let i = 0; i < 15; i++) s.fire('wheel', { clientX: 400, clientY: 300, deltaY: 100_000 });
    s.resetDrawLog();
    s.t.render(0);
    const tinyFills = s.fileFills();
    expect(tinyFills.length).toBeGreaterThan(0);
    for (const f of tinyFills) {
      expect(Number.isFinite(f.x) && Number.isFinite(f.y)).toBe(true);
      expect(f.w).toBeGreaterThanOrEqual(0.6);
      expect(f.h).toBeGreaterThanOrEqual(0.6);
    }
  });
});

describe('Treemap2D labels and pointer callbacks', () => {
  it('draws full or ellipsis-truncated labels only for shallow large districts with finite coordinates', () => {
    const s = setup();
    s.t.setModel(s.model);
    s.t.setVisible(true);
    s.t.render(0);
    expect(s.texts.length).toBeGreaterThan(0);
    expect(s.texts.map((t) => t.text)).toContain('src');
    for (const t of s.texts) {
      expect(Number.isFinite(t.x) && Number.isFinite(t.y)).toBe(true);
      const ok = s.model.layout.districts.some(
        (d) =>
          d.depth <= 2 &&
          (d.name === t.text || (t.text.endsWith('…') && t.text.length > 1 && d.name.startsWith(t.text.slice(0, -1)))),
      );
      expect(ok, `unexpected label ${t.text}`).toBe(true);
    }

    const longName = 'verylongdistrictsegmentname';
    const narrow = setup({
      history: {
        version: 1,
        repo: 'r',
        generatedAt: '',
        authors: ['a'],
        files: [`${longName}/a.ts`, 'other/x.ts'],
        commits: [[1, 0, 'init', 'h', [[0, 25, 0], [1, 75, 0]]]],
      },
    });
    narrow.model.seek(0);
    narrow.t.setModel(narrow.model);
    narrow.t.setVisible(true);
    narrow.t.render(0);
    const narrowTexts = narrow.texts.map((t) => t.text);
    expect(narrowTexts).toContain('verylongdistrictseg…');
    expect(narrowTexts).toContain('other');
    expect(narrowTexts).not.toContain(longName);
  });

  it('maps hover and click through canvas rect offsets, skips hover while dragging and handles pointerleave', () => {
    const s = setup({ left: 31, top: 47 });
    s.t.setModel(s.model);
    s.t.setVisible(true);

    const [cx, cy] = s.screenOfLotCenter(0);
    s.fire('pointermove', { clientX: cx, clientY: cy });
    expect(s.onHover).toHaveBeenLastCalledWith(0, cx, cy);

    s.fire('pointerleave');
    expect(s.onHover).toHaveBeenLastCalledWith(-1, 0, 0);

    const farWorldX = -500;
    const farWorldY = -500;
    const [ox, oy] = s.priv.origin();
    const sc = s.priv.scale();
    const farX = 31 + ox + farWorldX * sc;
    const farY = 47 + oy + farWorldY * sc;
    s.fire('pointermove', { clientX: farX, clientY: farY });
    expect(s.onHover).toHaveBeenLastCalledWith(-1, farX, farY);

    s.fire('pointerdown', { clientX: farX, clientY: farY, pointerId: 5 });
    s.fire('pointerup', { clientX: farX, clientY: farY, pointerId: 5 });
    expect(s.onSelect).toHaveBeenLastCalledWith(-1);
    s.onSelect.mockClear();

    const hoverCount = s.onHover.mock.calls.length;
    s.fire('pointerdown', { clientX: cx, clientY: cy, pointerId: 6 });
    s.fire('pointermove', { clientX: cx + 2, clientY: cy + 2, pointerId: 6 });
    expect(s.onHover).toHaveBeenCalledTimes(hoverCount);
    s.fire('pointerup', { clientX: cx + 2, clientY: cy + 2, pointerId: 6 });
    expect(s.onHover).toHaveBeenCalledTimes(hoverCount);
    expect(s.onSelect).toHaveBeenCalledTimes(1);
  });
});
