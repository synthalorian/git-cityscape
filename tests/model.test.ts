import { afterEach, describe, expect, it, vi } from 'vitest';
import type { History } from '../src/core/types';
import { CITY_SIZE, CityModel, extOf, fmtDate, hexToRgb, MAX_HEIGHT, MIN_HEIGHT } from '../web/src/model';

afterEach(() => vi.restoreAllMocks());

describe('CityModel', () => {
  it('defaults to sqrt so ordinary files remain visible beside a large history file', () => {
    const m = new CityModel({
      version: 1, repo: 'express', generatedAt: '', authors: ['a'],
      files: ['History.md', 'index.js'],
      commits: [[1, 0, 'init', 'h0', [[0, 10000, 0], [1, 100, 0]]]],
    });
    expect(m.heightMode).toBe('sqrt');
    const ordinaryHeight = m.height(100);
    expect(m.height(10000)).toBe(MAX_HEIGHT);
    expect(MAX_HEIGHT).toBeLessThanOrEqual(CITY_SIZE / 4);
    m.setHeightMode('linear');
    expect(ordinaryHeight).toBeGreaterThan(m.height(100) * 4);
    for (const mode of ['linear', 'sqrt', 'log'] as const) {
      m.setHeightMode(mode);
      expect(m.height(1000000)).toBe(MAX_HEIGHT);
      expect(m.height(10000)).toBe(MAX_HEIGHT);
      expect(m.height(100)).toBeGreaterThan(m.height(1));
      expect(m.height(0)).toBe(MIN_HEIGHT);
    }
  });

  it('lists recent file commits by timestamp before limiting, without changing replay order', () => {
    vi.spyOn(console, 'info').mockImplementation(() => {});
    const h: History = {
      version: 1, repo: 'r', generatedAt: '', authors: ['a'], files: ['app.ts'],
      commits: Array.from({ length: 15 }, (_, i) => [
        i === 0 ? 100 : i, 0, `commit ${i}`, `h${i}`, [[0, 1, 0]],
      ]),
    };
    const m = new CityModel(h);
    m.seek(14);
    const replayOrder = m.replayer.historyOf(0);
    expect(m.recentCommits(0)).toEqual([0, 14, 13, 12, 11, 10, 9, 8, 7, 6, 5, 4]);
    expect(m.replayer.historyOf(0)).toEqual(replayOrder);
    m.seek(2);
    expect(m.recentCommits(0)).toEqual([0, 2, 1]);
  });

  it('gives files that exist but are always empty a lot and a visible height', () => {
    vi.spyOn(console, 'info').mockImplementation(() => {});
    const h: History = {
      version: 1,
      repo: 'r',
      generatedAt: '',
      authors: ['a'],
      files: ['src/app.ts', 'assets/.gitkeep', 'never'],
      commits: [[1, 0, 'init', 'h0', [[0, 40, 0], [1, 0, 0]]]],
    };
    const m = new CityModel(h);
    expect(m.placed).toEqual([0, 1]);
    const lots = m.layout.lots;
    expect(lots[1 * 4 + 2] * lots[1 * 4 + 3]).toBeGreaterThan(0);
    m.seek(0);
    expect(m.height(m.replayer.lines[1])).toBe(MIN_HEIGHT);
  });

  it('formats commit dates with consistent local date/time and never throws on extreme values', () => {
    const prevTz = process.env.TZ;
    try {
      process.env.TZ = 'America/New_York';
      const ts = Date.UTC(2024, 0, 1, 2, 30, 0) / 1000; // 2024-01-01 02:30 UTC = 2023-12-31 21:30 in New York
      const d = new Date(ts * 1000);
      if (d.getTimezoneOffset() === 300) {
        expect(fmtDate(ts, true)).toBe('2023-12-31 21:30');
        expect(fmtDate(ts, false)).toBe('2023-12-31');
      }

      process.env.TZ = 'Pacific/Kiritimati'; // UTC+14
      if (new Date(ts * 1000).getTimezoneOffset() === -840) {
        expect(fmtDate(ts, true)).toBe('2024-01-01 16:30');
        expect(fmtDate(ts, false)).toBe('2024-01-01');
      }

      // Compare against local getters for arbitrary timestamps regardless of host timezone.
      const sample = 1704153600;
      const local = new Date(sample * 1000);
      const pad = (n: number) => String(n).padStart(2, '0');
      const expectedLocal = `${local.getFullYear()}-${pad(local.getMonth() + 1)}-${pad(local.getDate())} ${pad(local.getHours())}:${pad(local.getMinutes())}`;
      expect(fmtDate(sample, true)).toBe(expectedLocal);

      for (const bad of [Number.NaN, Infinity, -Infinity, 1e20, -1e20, 8.64e13]) {
        expect(() => fmtDate(bad, true)).not.toThrow();
        expect(() => fmtDate(bad, false)).not.toThrow();
      }
      expect(d.getUTCHours()).toBe(2);
    } finally {
      if (prevTz === undefined) delete process.env.TZ;
      else process.env.TZ = prevTz;
    }
  });

  it('derives extensions from basenames without treating trailing dots or dotfiles as extensions', () => {
    expect(extOf('src/app.ts')).toBe('ts');
    expect(extOf('Archive.TAR.GZ')).toBe('gz');
    expect(extOf('Makefile')).toBe('makefile');
    expect(extOf('.gitignore')).toBe('(none)');
    expect(extOf('a.b/file')).toBe('(none)');
    expect(extOf('trailing.')).toBe('(none)');
  });

  it('tracks version bumps, author colors, recency decay and lot hit-testing', () => {
    vi.spyOn(console, 'info').mockImplementation(() => {});
    const h: History = {
      version: 1,
      repo: 'r',
      generatedAt: '',
      authors: ['Ann', 'Bob'],
      files: ['src/a.ts', 'b.png'],
      commits: [
        [1, 0, 'add', 'h0', [[0, 10, 0], [1, -1, -1]]],
        [2, 1, 'edit a', 'h1', [[0, 5, 0]]],
        [3, 1, 'del a', 'h2', [[0, 0, 15, -1]]],
      ],
    };
    const m = new CityModel(h);
    expect(m.authorLegend.map((e) => [e.label, e.count])).toEqual([
      ['Bob', 2],
      ['Ann', 1],
    ]);
    expect(m.extLegend.map((e) => [e.label, e.count])).toEqual([
      ['.ts', 1],
      ['.png', 1],
    ]);

    const expectRgb = (actual: ArrayLike<number>, expected: [number, number, number], offset = 0) => {
      for (let i = 0; i < 3; i++) expect(actual[offset + i]).toBeCloseTo(expected[i], 6);
    };

    m.setColorMode('author');
    const out = new Float32Array(6).fill(-1);
    m.color(0, out, 3);
    expectRgb(out, hexToRgb('#8a7fb8'), 3);
    expect(Array.from(out.slice(0, 3))).toEqual([-1, -1, -1]);

    const v0 = m.version;
    m.seek(0);
    expect(m.version).toBe(v0 + 1);
    m.seek(0);
    expect(m.version).toBe(v0 + 1);

    expect(m.recency(0)).toBe(1);
    m.setColorMode('ext');
    m.color(0, out, 0);
    expectRgb(out, hexToRgb(m.extColors.get('ts')!));

    m.glowDecay = 10;
    m.seek(1);
    expect(m.recency(0)).toBe(1);
    expect(m.recency(1)).toBeCloseTo(Math.exp(-1 / 10), 10);
    m.setColorMode('author');
    m.color(0, out, 0);
    expectRgb(out, hexToRgb(m.authorColors[1]));

    const lots = m.layout.lots;
    const cx = lots[0] + lots[2] / 2;
    const cy = lots[1] + lots[3] / 2;
    expect(m.fileAt(cx, cy)).toBe(0);
    m.seek(2);
    expect(m.recency(0)).toBe(0);
    expect(m.fileAt(cx, cy)).toBe(-1);
    expect(m.fileAt(-100, -100)).toBe(-1);
  });
});
