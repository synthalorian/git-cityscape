import { describe, expect, it } from 'vitest';
import { generateDemoHistory } from '../src/core/demo';
import { Replayer } from '../src/core/replay';
import { isHistory } from '../src/core/types';

const DEMO_AUTHORS = new Set([
  'Nova Vector',
  'Kai Laserwave',
  'Rio Chrome',
  'Juno Grid',
  'Max Outrun',
  'Lux Palms',
  'Vera Arcade',
]);

describe('generateDemoHistory options and structural invariants', () => {
  it('returns an empty valid history for zero or negative commit requests with exact generatedAt', () => {
    for (const commits of [0, -10]) {
      const h = generateDemoHistory({ commits, seed: 3, start: 1_700_000_000 });
      expect(isHistory(h)).toBe(true);
      expect(h.version).toBe(1);
      expect(h.repo).toBe('neon-drive (demo)');
      expect(h.commits).toEqual([]);
      expect(h.files).toEqual([]);
      expect(h.authors).toEqual([]);
      expect(h.baseline).toBeUndefined();
      expect(h.generatedAt).toBe(new Date((1_700_000_000 + 3600) * 1000).toISOString());
    }
  });

  it('shifts timestamps linearly with start without perturbing seeded content', () => {
    const a = generateDemoHistory({ commits: 350, seed: 7, start: 1_000_000 });
    const b = generateDemoHistory({ commits: 350, seed: 7, start: 1_100_000 });
    expect(a.commits.length).toBeGreaterThan(100);
    expect(b.commits.length).toBe(a.commits.length);
    expect(b.files).toEqual(a.files);
    expect(b.authors).toEqual(a.authors);
    b.commits.forEach((c, i) => {
      const ac = a.commits[i];
      expect(c[0]).toBe(ac[0] + 100_000);
      expect([c[1], c[2], c[3], c[4]]).toEqual([ac[1], ac[2], ac[3], ac[4]]);
    });
    expect(Date.parse(b.generatedAt)).toBe(Date.parse(a.generatedAt) + 100_000 * 1000);
  });

  it('differs for distinct seeds and stays valid, monotonic and structurally consistent', () => {
    const seedA = generateDemoHistory({ commits: 600, seed: 1234 });
    const seedB = generateDemoHistory({ commits: 600, seed: 5678 });
    expect(seedA.commits).not.toEqual(seedB.commits);

    for (const [seed, commits] of [[1, 800], [99, 800], [0x5e7a, 800], [2_147_483_647, 500]] as const) {
      const h = generateDemoHistory({ commits, seed, start: 1_600_000_000 });
      expect(isHistory(h), `seed ${seed}`).toBe(true);
      expect(h.authors.every((a) => DEMO_AUTHORS.has(a))).toBe(true);

      const hashes = new Set<string>();
      let prevTs = 1_600_000_000;
      for (let i = 0; i < h.commits.length; i++) {
        const [ts, , , hash, changes] = h.commits[i];
        expect(ts).toBeGreaterThan(prevTs);
        prevTs = ts;
        expect(hash).toMatch(/^[0-9a-f]{10}$/);
        expect(hashes.has(hash)).toBe(false);
        hashes.add(hash);

        for (const ch of changes) {
          const file = h.files[ch[0]];
          if (ch[1] === -1) {
            expect(ch[2]).toBe(-1);
            expect(/\.(png|ogg)$/.test(file), `binary file ${file}`).toBe(true);
          } else {
            expect(ch[1]).toBeGreaterThanOrEqual(0);
            expect(ch[2]).toBeGreaterThanOrEqual(0);
          }
          const from = ch[3];
          if (from !== undefined && from >= 0) {
            const src = h.files[from];
            expect(src.split('.').pop()).toBe(file.split('.').pop());
            expect(src).not.toBe(file);
          }
        }
      }
      expect(new Date(h.generatedAt).toISOString()).toBe(h.generatedAt);
      expect(Date.parse(h.generatedAt)).toBeGreaterThanOrEqual(prevTs * 1000 + 3_600_000);

      const r = new Replayer(h, { snapshotInterval: 37 });
      for (let target = -1; target < h.commits.length; target += 11) {
        r.seek(target);
        let expectedFiles = 0;
        let expectedLines = 0;
        for (let f = 0; f < r.nFiles; f++) {
          if (r.exists[f]) {
            expectedFiles++;
            if (!r.binary[f]) expectedLines += r.lines[f];
            if (r.binary[f]) expect(r.binary[f]).toBe(1);
          } else {
            expect(r.lines[f], `deleted file lines at commit ${target}`).toBe(0);
            expect(r.binary[f]).toBe(0);
          }
          if (r.binary[f]) expect(r.exists[f]).toBe(1);
        }
        expect(r.totals()).toEqual({ files: expectedFiles, lines: expectedLines });
      }

      r.seek(h.commits.length - 1);
      for (let f = 0; f < r.nFiles; f++) {
        const t = r.touches[f];
        for (let k = 1; k < t.length; k++) expect(t[k]).toBeGreaterThan(t[k - 1]);
        const expectedLast = t.length ? t[t.length - 1] : -1;
        expect(r.lastTouched[f]).toBe(expectedLast);
        expect(r.totals().files).toBeGreaterThan(0);
      }
    }
  }, 30_000);
});
