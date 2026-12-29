import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { History } from '../src/core/types';
import { CityModel } from '../web/src/model';
import { Treemap2D } from '../web/src/treemap2d';

interface FakeEvent {
  clientX: number;
  clientY: number;
  pointerId: number;
  deltaY: number;
  preventDefault(): void;
}

function makeHistory(): History {
  return {
    version: 1,
    repo: 'r',
    generatedAt: '',
    authors: ['a'],
    files: ['src/a.ts', 'src/b.ts'],
    commits: [[1000, 0, 'init', 'h0', [[0, 40, 0], [1, 20, 0]]]],
  };
}

function setup(height = 600, width = 800) {
  const listeners = new Map<string, ((e: FakeEvent) => void)[]>();
  const rects: number[][] = [];
  const gradient = { addColorStop: vi.fn() };
  const ctx = {
    fillStyle: '',
    strokeStyle: '',
    lineWidth: 1,
    shadowColor: '',
    shadowBlur: 0,
    font: '',
    textBaseline: '',
    setTransform: vi.fn(),
    createLinearGradient: vi.fn(() => gradient),
    clearRect: vi.fn(),
    fillRect: (x: number, y: number, w: number, h: number) => { rects.push([x, y, w, h]); },
    strokeRect: vi.fn(),
    fillText: vi.fn(),
    save: vi.fn(),
    restore: vi.fn(),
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
    removeEventListener: vi.fn(),
    setPointerCapture: vi.fn(),
    getBoundingClientRect: () => ({ left: 0, top: 0, width: canvas.width || width, height: canvas.height || height }),
    getContext: () => ctx,
  };
  vi.stubGlobal('document', { createElement: () => canvas });
  vi.stubGlobal('window', { devicePixelRatio: 1, innerWidth: width, innerHeight: height });

  const container = { clientWidth: width, clientHeight: height, appendChild: vi.fn() } as unknown as HTMLElement;
  const onSelect = vi.fn();
  const onHover = vi.fn();
  const t = new Treemap2D(container, { onSelect, onHover });
  const fire = (type: string, props: Partial<FakeEvent> = {}) => {
    const e: FakeEvent = { clientX: 0, clientY: 0, pointerId: 1, deltaY: 0, preventDefault: () => {}, ...props };
    for (const fn of listeners.get(type) ?? []) fn(e);
  };
  const drawFileRects = () => {
    rects.length = 0;
    t.render(0);
    // Background + districts come first; files are drawn with rgb(...) fillStyle. Collect all rects for geometry checks.
    return rects.map((r) => [...r]);
  };
  const model = new CityModel(makeHistory());
  model.seek(0);
  t.setModel(model);
  t.setVisible(true);
  return { t, model, canvas, container, fire, onSelect, onHover, drawFileRects };
}

beforeEach(() => {
  vi.spyOn(console, 'info').mockImplementation(() => {});
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('Treemap2D pointer lifecycle', () => {
  it('clears drag state on pointercancel so later pointer moves hover instead of panning', () => {
    const s = setup();
    const before = s.drawFileRects();
    s.fire('pointerdown', { clientX: 100, clientY: 100, pointerId: 2 });
    s.fire('pointercancel', { clientX: 120, clientY: 110, pointerId: 2 });
    s.fire('pointermove', { clientX: 300, clientY: 300, pointerId: 2 });
    const after = s.drawFileRects();
    expect(after).toEqual(before);
    expect(s.onHover).toHaveBeenCalled();
  });

  it('clears drag state on lostpointercapture and on hide', () => {
    for (const mode of ['capture', 'hide'] as const) {
      const s = setup();
      const before = s.drawFileRects();
      s.fire('pointerdown', { clientX: 100, clientY: 100, pointerId: 3 });
      if (mode === 'capture') s.fire('lostpointercapture', { pointerId: 3 });
      else s.t.setVisible(false);
      s.t.setVisible(true);
      s.fire('pointermove', { clientX: 350, clientY: 250, pointerId: 3 });
      expect(s.drawFileRects()).toEqual(before);
      expect(s.onHover).toHaveBeenCalled();
    }
  });

  it('keeps scale positive and never poisons pan with NaN on short viewports', () => {
    for (const height of [140, 120, 30]) {
      const s = setup(height);
      expect((s.t as unknown as { scale(): number }).scale()).toBeGreaterThan(0);
      s.fire('wheel', { clientX: 300, clientY: 100, deltaY: -120 });
      expect(s.drawFileRects().every(([x, y, w, h]) => Number.isFinite(x) && Number.isFinite(y) && w >= 0 && h >= 0)).toBe(true);
    }

    // A wheel event on a 140px-tall viewport must not leave NaN offsets after resizing taller.
    const s = setup(140);
    s.fire('wheel', { clientX: 300, clientY: 100, deltaY: 120 });
    (s.container as unknown as { clientHeight: number }).clientHeight = 600;
    s.t.resize();
    expect(s.drawFileRects().every(([x, y, w, h]) => Number.isFinite(x) && Number.isFinite(y) && w >= 0 && h >= 0)).toBe(true);
  });

  it('still selects on click without drag and not after a drag gesture', () => {
    const s = setup();
    const { lots } = s.model.layout;
    // Compute screen point from a file lot center via the model's world -> screen mapping.
    const f = 0;
    const wx = lots[f * 4] + lots[f * 4 + 2] / 2;
    const wy = lots[f * 4 + 1] + lots[f * 4 + 3] / 2;
    const [ox, oy] = (s.t as unknown as { origin(): [number, number] }).origin();
    const scale = (s.t as unknown as { scale(): number }).scale();
    const cx = ox + wx * scale;
    const cy = oy + wy * scale;
    s.fire('pointerdown', { clientX: cx, clientY: cy, pointerId: 4 });
    s.fire('pointerup', { clientX: cx, clientY: cy, pointerId: 4 });
    expect(s.onSelect).toHaveBeenLastCalledWith(f);

    s.fire('pointerdown', { clientX: cx, clientY: cy, pointerId: 5 });
    s.fire('pointermove', { clientX: cx + 30, clientY: cy + 30, pointerId: 5 });
    s.fire('pointerup', { clientX: cx + 30, clientY: cy + 30, pointerId: 5 });
    expect(s.onSelect).toHaveBeenCalledTimes(1);
  });
});
