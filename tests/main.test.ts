import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { History } from '../src/core/types';
import type { CityModel } from '../web/src/model';

const views = vi.hoisted(() => ({
  cities: [] as FakeView[],
  treemaps: [] as FakeView[],
  failCityCtor: false,
  failTreemapRender: false,
}));

interface ViewCallbacks {
  onSelect(file: number): void;
  onHover(file: number, x: number, y: number): void;
}

class FakeView {
  model: CityModel | null = null;
  visible = true;
  autoRotate = false;
  setVisibleCalls: boolean[] = [];
  focusCalls: number[] = [];
  resetCalls = 0;
  resizeCalls = 0;
  renders: number[] = [];
  updates: [number, number][] = [];
  constructor(_el: unknown, public cb: ViewCallbacks) {}

  setModel(m: CityModel) {
    this.model = m;
  }
  setVisible(v: boolean) {
    this.visible = v;
    this.setVisibleCalls.push(v);
  }
  resize() {
    this.resizeCalls++;
  }
  resetView() {
    this.resetCalls++;
  }
  focus(f: number) {
    this.focusCalls.push(f);
  }
  update(dt: number, time: number) {
    this.updates.push([dt, time]);
  }
  render(time: number) {
    this.renders.push(time);
    if (views.failTreemapRender) throw new Error('treemap render boom');
  }
}

vi.mock('../web/src/city3d', () => ({
  City3D: class extends FakeView {
    constructor(el: unknown, cb: ViewCallbacks) {
      super(el, cb);
      if (views.failCityCtor) throw new Error('WebGL unavailable in test');
      views.cities.push(this);
    }
  },
}));

vi.mock('../web/src/treemap2d', () => ({
  Treemap2D: class extends FakeView {
    constructor(el: unknown, cb: ViewCallbacks) {
      super(el, cb);
      views.treemaps.push(this);
    }
  },
}));

type Handler = (e: FakeDomEvent) => void;

interface FakeDomEvent {
  target: { closest?: (sel: string) => unknown } | FakeEl;
  key?: string;
  shiftKey?: boolean;
  preventDefault: ReturnType<typeof vi.fn>;
  dataTransfer?: { files?: { name: string; text(): Promise<string> }[] };
}

class FakeEl {
  innerHTML = '';
  textContent = '';
  value = '';
  min = '';
  max = '';
  clientWidth = 600;
  clientHeight = 32;
  width = 0;
  height = 0;
  files: { name: string; text(): Promise<string> }[] | undefined = [];
  options: { text: string; value: string }[] = [];
  style: Record<string, string> = {};
  dataset: Record<string, string> = {};
  listeners = new Map<string, Handler[]>();
  classes = new Set<string>();
  classList = {
    add: (...names: string[]) => names.forEach((n) => this.classes.add(n)),
    remove: (...names: string[]) => names.forEach((n) => this.classes.delete(n)),
    contains: (name: string) => this.classes.has(name),
    toggle: (name: string, force?: boolean) => {
      const want = force === undefined ? !this.classes.has(name) : force;
      if (want) this.classes.add(name);
      else this.classes.delete(name);
      return want;
    },
  };

  constructor(public id: string, initClass = '') {
    for (const c of initClass.split(/\s+/).filter(Boolean)) this.classes.add(c);
  }

  addEventListener(type: string, fn: Handler) {
    const list = this.listeners.get(type) ?? [];
    list.push(fn);
    this.listeners.set(type, list);
  }

  removeEventListener() {}

  add(opt: { text: string; value: string }) {
    this.options.push(opt);
    if (this.options.length === 1) this.value = opt.value;
  }

  closest(_sel: string): unknown {
    return null;
  }

  getContext() {
    return activityCtx;
  }

  dispatch(type: string, props: Partial<FakeDomEvent> = {}): FakeDomEvent {
    const ev: FakeDomEvent = {
      target: this,
      ...props,
      preventDefault: vi.fn(),
    };
    for (const fn of this.listeners.get(type) ?? []) fn(ev);
    return ev;
  }

  click() {
    this.dispatch('click');
  }
}

const activityCtx = {
  fillStyle: '' as unknown,
  scale: vi.fn(),
  clearRect: vi.fn(),
  fillRect: vi.fn(),
  createLinearGradient: vi.fn(() => ({ addColorStop: vi.fn() })),
};

function buildDomGlobals(search: string) {
  const html = readFileSync(resolve(__dirname, '../web/index.html'), 'utf8');
  const els = new Map<string, FakeEl>();
  const tagRe = /<(\w+)([^>]*\bid="([^"]+)"[^>]*)>/g;
  let m: RegExpExecArray | null;
  while ((m = tagRe.exec(html)) !== null) {
    const [, , attrs, id] = m;
    const cls = /\bclass="([^"]*)"/.exec(attrs)?.[1] ?? '';
    const el = new FakeEl(id, cls);
    el.value = /\bvalue="([^"]*)"/.exec(attrs)?.[1] ?? '';
    el.min = /\bmin="([^"]*)"/.exec(attrs)?.[1] ?? '';
    el.max = /\bmax="([^"]*)"/.exec(attrs)?.[1] ?? '';
    els.set(id, el);
  }
  const selBlock = /<select id="height-mode">([\s\S]*?)<\/select>/.exec(html)?.[1] ?? '';
  const selValue = /<option value="([^"]+)"[^>]*\bselected/.exec(selBlock)?.[1];
  if (selValue) els.get('height-mode')!.value = selValue;

  const documentObj = {
    title: '',
    getElementById: (id: string) => els.get(id) ?? null,
    createElement: (tag: string) => new FakeEl(`created-${tag}`),
  };

  const winListeners = new Map<string, Handler[]>();
  const windowObj = {
    innerWidth: 800,
    innerHeight: 600,
    devicePixelRatio: 1,
    addEventListener(type: string, fn: Handler) {
      const list = winListeners.get(type) ?? [];
      list.push(fn);
      winListeners.set(type, list);
    },
  };

  const rafQueue: FrameRequestCallback[] = [];
  const rafSpy = vi.fn((cb: FrameRequestCallback) => {
    rafQueue.push(cb);
    return rafQueue.length;
  });

  const replaceState = vi.fn();
  const historyObj = { replaceState };
  const locationObj = {
    search,
    href: `http://localhost/${search}`,
  };

  return { els, documentObj, windowObj, winListeners, rafQueue, rafSpy, replaceState, historyObj, locationObj };
}

function sampleHistory(): History {
  return {
    version: 1,
    repo: 'demo-repo',
    generatedAt: '',
    authors: ['Ann', 'Bob'],
    files: ['a.ts', 'b.png'],
    commits: [
      [1700000000, 0, 'init <script>', 'abcd11112222', [[0, 12300, 0], [1, -1, -1]]],
      [1700000060, 1, 'edit a & more', '1234abcd9999', [[0, 50, 5]]],
      [1700000120, 0, 'more work', 'cafebabe7777', [[0, 5, 0]]],
      [1700000180, 1, 'last one', 'deadbeef0000', [[0, 1, 0]]],
    ],
  };
}

interface BootOpts {
  search?: string;
  data?: unknown;
  httpOk?: boolean;
  status?: number;
  failFetch?: boolean;
  fetchError?: string;
  failCity?: boolean;
}

async function bootApp(opts: BootOpts = {}) {
  vi.resetModules();
  views.cities.length = 0;
  views.treemaps.length = 0;
  views.failCityCtor = opts.failCity ?? false;
  views.failTreemapRender = false;

  const search = opts.search ?? '';
  const g = buildDomGlobals(search);
  activityCtx.scale.mockClear();
  activityCtx.clearRect.mockClear();
  activityCtx.fillRect.mockClear();
  activityCtx.createLinearGradient.mockClear();

  const payload = opts.data === undefined ? sampleHistory() : opts.data;
  const fetchMock = vi.fn(async (_src: string) => {
    if (opts.fetchError) throw new Error(opts.fetchError);
    if (opts.failFetch) throw new Error('network down');
    return {
      ok: opts.httpOk ?? true,
      status: opts.status ?? 200,
      json: async () => payload,
    };
  });

  vi.stubGlobal('document', g.documentObj);
  vi.stubGlobal('window', g.windowObj);
  vi.stubGlobal('location', g.locationObj);
  vi.stubGlobal('history', g.historyObj);
  vi.stubGlobal('Option', class {
    constructor(public text: string, public value: string) {}
  });
  vi.stubGlobal('requestAnimationFrame', g.rafSpy);
  vi.stubGlobal('fetch', fetchMock);

  await import('../web/src/main');
  await flushMicrotasks();

  const fireWindow = (type: string, props: Partial<FakeDomEvent> = {}): FakeDomEvent => {
    const ev: FakeDomEvent = {
      target: { closest: () => null },
      ...props,
      preventDefault: vi.fn(),
    };
    for (const fn of g.winListeners.get(type) ?? []) fn(ev);
    return ev;
  };

  const runFrame = (now: number) => {
    const cb = g.rafQueue.shift();
    expect(cb, 'expected a queued animation frame').toBeDefined();
    cb!(now);
  };

  const myTreemap = views.treemaps[views.treemaps.length - 1];
  const myCity = views.cities.length ? views.cities[views.cities.length - 1] : undefined;
  const model = (): CityModel => {
    const m = myTreemap.model;
    expect(m).toBeTruthy();
    return m!;
  };

  return {
    ...g,
    fetchMock,
    fireWindow,
    runFrame,
    model,
    city: () => myCity,
    treemap: () => myTreemap,
  };
}

async function flushMicrotasks(): Promise<void> {
  for (let i = 0; i < 30; i++) await Promise.resolve();
}

beforeEach(() => {
  vi.spyOn(console, 'info').mockImplementation(() => {});
  vi.spyOn(console, 'warn').mockImplementation(() => {});
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  vi.resetModules();
  views.cities.length = 0;
  views.treemaps.length = 0;
  views.failCityCtor = false;
  views.failTreemapRender = false;
});

describe('boot, deep links and validation', () => {
  it('fetches ?data source, renders baseline metadata and applies scalar deep-link params', async () => {
    const h = sampleHistory();
    h.baseline = true;
    const a = await bootApp({
      data: h,
      search: '?data=custom.json&view=2d&color=author&height=log&commit=2&file=a.ts&speed=30',
    });
    expect(a.fetchMock).toHaveBeenCalledWith('custom.json');
    expect(a.documentObj.title).toBe('demo-repo · git-cityscape');
    expect(a.els.get('repo-name')!.textContent).toBe('demo-repo (windowed)');
    expect(a.els.get('scrubber')!.min).toBe('-1');
    expect(a.els.get('scrubber')!.max).toBe('3');
    expect(a.els.get('loading')!.classes.has('hidden')).toBe(true);
    expect(a.els.get('loading')!.classes.has('error')).toBe(false);

    const m = a.model();
    expect(m.index).toBe(1);
    expect(m.selected).toBe(0);
    expect(m.colorMode).toBe('author');
    expect(m.heightMode).toBe('log');
    expect(m.glowDecay).toBe(18);
    expect(a.els.get('height-mode')!.value).toBe('log');
    expect(a.els.get('speed')!.value).toBe('30');
    expect(a.els.get('view-2d')!.classes.has('active')).toBe(true);
    expect(a.els.get('view-3d')!.classes.has('active')).toBe(false);
    expect(a.treemap()!.visible).toBe(true);
    expect(a.city()!.visible).toBe(false);
    expect(a.els.get('legend')!.innerHTML.indexOf('Authors')).toBeLessThan(a.els.get('legend')!.innerHTML.indexOf('File types'));

    a.runFrame(100000);
    expect(a.els.get('file-panel')!.classes.has('hidden')).toBe(false);
    expect(a.els.get('legend')!.classes.has('hidden')).toBe(true);
    expect(a.els.get('file-panel')!.innerHTML).not.toContain('data-action="focus"');

    a.els.get('view-3d')!.click();
    a.runFrame(100016);
    expect(a.els.get('file-panel')!.innerHTML).toContain('data-action="focus"');
    expect(a.city()!.visible).toBe(true);
    expect(a.treemap()!.visible).toBe(false);
    a.els.get('file-panel')!.dispatch('click', {
      target: { closest: (sel: string) => (sel === '[data-action="focus"]' ? {} : null) },
    });
    expect(a.city()!.focusCalls).toEqual([0]);
  });

  it('resolves commit hash prefixes before numeric positions and handles bounds of numeric commits', async () => {
    const byNum = await bootApp({ search: '?commit=2' });
    expect(byNum.model().index).toBe(1);

    const zero = await bootApp({ search: '?commit=0' });
    zero.runFrame(100000);
    expect(zero.model().index).toBe(-1);
    expect(zero.els.get('scrubber')!.value).toBe('-1');
    expect(zero.els.get('time-label')!.innerHTML).toBe('<b>—</b><br>0 / 4 commits');
    expect(zero.els.get('commit-panel')!.innerHTML).toContain('Empty lot.');

    const hashBeatsNum = await bootApp({ search: '?commit=1234' });
    expect(hashBeatsNum.model().index).toBe(1);

    const shortNumeric = await bootApp({ search: '?commit=123' });
    expect(shortNumeric.model().index).toBe(3);

    const prefixHash = await bootApp({ search: '?commit=cafe' });
    expect(prefixHash.model().index).toBe(2);

    const badCommit = await bootApp({ search: '?commit=zzzz&speed=7&color=neon&height=huge' });
    expect(badCommit.model().index).toBe(3);
    expect(badCommit.model().colorMode).toBe('ext');
    expect(badCommit.model().heightMode).toBe('sqrt');
    expect(badCommit.els.get('speed')!.value).toBe('1');
    expect(badCommit.model().glowDecay).toBe(4);
  });

  it('auto-selects speed by commit count with tie-breaking toward slower presets and honors play=1 rules', async () => {
    const tieH = sampleHistory();
    tieH.commits = Array.from({ length: 80 }, (_, i) => [1000 + i, 0, 'c', `h${i}`, [[0, 1, 0]]] as History['commits'][number]);
    tieH.files = ['a.ts'];
    const tie = await bootApp({ data: tieH });
    expect(tie.els.get('speed')!.value).toBe('1');
    expect(tie.model().glowDecay).toBe(4);

    const atEndPlay = await bootApp({ search: '?play=1&speed=10' });
    expect(atEndPlay.model().index).toBe(-1);
    expect(atEndPlay.els.get('play')!.textContent).toBe('❚❚');
    expect(atEndPlay.model().glowDecay).toBe(6);

    const midPlay = await bootApp({ search: '?commit=1&play=1&speed=10' });
    expect(midPlay.model().index).toBe(0);
    expect(midPlay.els.get('play')!.textContent).toBe('❚❚');
    expect(midPlay.els.get('scrubber')!.value).toBe('0');
  });

  it('falls back to 2D when WebGL is unavailable and ignores 3D view requests', async () => {
    const a = await bootApp({ failCity: true, search: '?view=3d&file=a.ts' });
    expect(a.city()).toBeUndefined();
    expect(a.treemap()!.visible).toBe(true);
    expect(a.els.get('view-2d')!.classes.has('active')).toBe(true);
    expect(a.els.get('view-3d')!.classes.has('active')).toBe(false);

    a.runFrame(100000);
    expect(a.els.get('file-panel')!.innerHTML).not.toContain('data-action="focus"');

    const ev = a.fireWindow('keydown', { key: 't' });
    expect(ev).toBeDefined();
    expect(a.els.get('view-2d')!.classes.has('active')).toBe(true);
    expect(a.treemap()!.visible).toBe(true);
  });

  it('shows escaped loading errors on HTTP failure, network failure and invalid history payloads', async () => {
    const httpFail = await bootApp({ search: '?data=missing.json', httpOk: false, status: 404 });
    const load = httpFail.els.get('loading')!;
    expect(load.classes.has('hidden')).toBe(false);
    expect(load.classes.has('error')).toBe(true);
    expect(load.innerHTML).toContain('HTTP 404 while fetching missing.json');
    expect(httpFail.fetchMock).toHaveBeenCalledWith('missing.json');

    const netFail = await bootApp({ failFetch: true });
    expect(netFail.els.get('loading')!.innerHTML).toContain('network down');

    const badData = await bootApp({ data: { version: 2, repo: 'x' } });
    expect(badData.els.get('loading')!.classes.has('error')).toBe(true);
    expect(badData.els.get('loading')!.innerHTML).toContain('demo.json is not a valid git-cityscape history file (unsupported version)');

    const xssMsg = await bootApp({ fetchError: 'failed <script>alert(1)</script> & more' });
    const xssHtml = xssMsg.els.get('loading')!.innerHTML;
    expect(xssHtml).toContain('failed &#60;script&#62;alert(1)&#60;/script&#62; &#38; more');
    expect(xssHtml).not.toContain('<script>alert(1)');
  });
});

describe('panels, tooltip, legend caps and activity canvas', () => {
  it('renders commit summaries with exact sums, tags, 8-item cap, escaping and stats', async () => {
    const h: History = {
      version: 1,
      repo: 'fmt',
      generatedAt: '',
      authors: ['A <one>'],
      files: Array.from({ length: 11 }, (_, i) => `f${i}.ts`),
      commits: [
        [
          1700000000,
          0,
          'msg <b> & "q" \'s\'',
          'hash000000',
          [
            [0, 12345, 0],
            [1, -1, -1],
            [2, 0, 7, -1],
            [3, 2, 1, 10],
            ...Array.from({ length: 6 }, (_, k) => [4 + k, 1, 0] as [number, number, number]),
          ],
        ],
      ],
    };
    const a = await bootApp({ data: h });
    a.runFrame(100000);

    const commitHtml = a.els.get('commit-panel')!.innerHTML;
    expect(commitHtml.split('<li data-file="').length - 1).toBe(8);
    expect(commitHtml).toContain('… 2 more');
    expect(commitHtml).toContain('msg &#60;b&#62; &#38; &#34;q&#34; &#39;s&#39;');
    expect(commitHtml).not.toContain('msg <b>');
    expect(commitHtml).toContain('<span class="del">deleted</span>');
    expect(commitHtml).toContain('<span class="muted">renamed</span>');
    expect(commitHtml).toContain('<span class="muted">bin</span>');
    expect(commitHtml).toContain('10 files · <span class="add">+12,353</span> <span class="del">−8</span>');

    const simple = await bootApp({
      data: {
        version: 1,
        repo: 'stats',
        generatedAt: '',
        authors: ['A', 'B'],
        files: ['a.ts', 'b.png'],
        commits: [
          [1, 0, 'c0', 'h0', [[0, 12300, 0], [1, -1, -1]]],
          [2, 1, 'c1', 'h1', [[0, 50, 5]]],
        ],
      },
    });
    simple.runFrame(100000);
    expect(simple.els.get('stats')!.innerHTML).toBe('<b>2</b> files · <b>12,345</b> lines · <b>2</b> authors');

    a.els.get('commit-panel')!.dispatch('click', {
      target: { closest: (sel: string) => (sel === 'li[data-file]' ? { dataset: { file: '1' } } : null) },
    });
    expect(a.model().selected).toBe(1);
    a.runFrame(100016);
    expect(a.els.get('file-panel')!.innerHTML).toContain('binary');
  });

  it('renders file statuses across unbuilt, standing and demolished states plus legend truncation', async () => {
    const files = ['src/target.ts'];
    for (let i = 1; i <= 14; i++) files.push(`dir${i}/mod${i}.ext${i}`);
    files.push('extra1.e1', 'extra2.e2', 'extra3.e3', 'extra4.e4', 'extra5.e5');
    const authors = Array.from({ length: 16 }, (_, i) => `author ${i}`);
    const commits: History['commits'] = [
      [100, 0, 'c0', 'h0', [[0, 5, 0]]],
      [200, 1, 'c1', 'h1', [[0, 5, 0]]],
      [300, 0, 'del', 'h2', [[0, 0, 10, -1]]],
      [400, 2, 'other', 'h3', [[1, 2, 0]]],
    ];
    for (let i = 0; i < 13; i++) commits.push([500 + i, 3 + (i % 13), 'bulk', `b${i}`, [[1, 1, 0]]]);
    const a = await bootApp({ data: { version: 1, repo: 'stat', generatedAt: '', authors, files, commits } });
    a.model().seek(0);
    a.model().selected = 0;
    a.runFrame(100000);
    expect(a.els.get('file-panel')!.innerHTML).toContain('standing');

    a.model().seek(-1);
    a.runFrame(100016);
    expect(a.els.get('file-panel')!.innerHTML).toContain('not built yet');
    expect(a.els.get('file-panel')!.innerHTML).toContain('none yet');

    a.model().seek(2);
    a.runFrame(100032);
    expect(a.els.get('file-panel')!.innerHTML).toContain('demolished');

    const legend = a.els.get('legend')!.innerHTML;
    expect(legend).toContain('+ 2 more');
    const authorPart = legend.slice(legend.indexOf('<h2>Authors</h2>'));
    expect(authorPart.split('<li').length - 1).toBe(15);

    const closeEv = a.els.get('file-panel')!.dispatch('click', {
      target: { closest: (sel: string) => (sel === '.close' ? {} : null) },
    });
    expect(closeEv).toBeDefined();
    expect(a.model().selected).toBe(-1);
  });

  it('formats tooltip HTML and positions with window-edge clamping', async () => {
    const h = sampleHistory();
    h.files[0] = 'a<script>.ts';
    const a = await bootApp({ data: h });
    a.model().seek(0);

    a.city()!.cb.onHover(0, 50, 40);
    const tip = a.els.get('tooltip')!;
    expect(tip.classes.has('hidden')).toBe(false);
    expect(tip.innerHTML).toContain('a&#60;script&#62;.ts');
    expect(tip.innerHTML).toContain('12,300 lines');
    expect(tip.style.left).toBe('64px');
    expect(tip.style.top).toBe('54px');

    a.city()!.cb.onHover(1, 700, 40);
    expect(tip.innerHTML).toContain('binary');
    expect(tip.style.left).toBe('500px');

    a.city()!.cb.onHover(-1, 700, 40);
    expect(tip.classes.has('hidden')).toBe(true);
  });

  it('buckets activity bars by width and handles empty commit histories without NaN', async () => {
    const h: History = {
      version: 1,
      repo: 'activity',
      generatedAt: '',
      authors: ['a'],
      files: ['x'],
      commits: Array.from({ length: 50 }, (_, i) => [1000 + i, 0, 'c', `h${i}`, [[0, 5, 1]]] as History['commits'][number]),
    };
    const a = await bootApp({ data: h });
    const c = a.els.get('activity')!;
    c.clientWidth = 90;
    c.clientHeight = 20;
    activityCtx.fillRect.mockClear();
    activityCtx.clearRect.mockClear();
    a.fireWindow('resize');
    expect(a.city()!.resizeCalls).toBeGreaterThan(0);
    expect(a.treemap()!.resizeCalls).toBeGreaterThan(0);
    expect(c.width).toBe(90);
    expect(c.height).toBe(20);
    expect(activityCtx.clearRect).toHaveBeenCalledWith(0, 0, 90, 20);
    expect(activityCtx.fillRect).toHaveBeenCalledTimes(30);
    for (const call of activityCtx.fillRect.mock.calls) {
      expect(call.every((v) => Number.isFinite(v))).toBe(true);
      expect(call[2]).toBeGreaterThanOrEqual(1);
      expect(call[3]).toBeGreaterThanOrEqual(0);
    }

    const empty = await bootApp({
      data: { version: 1, repo: 'empty', generatedAt: '', authors: [], files: [], commits: [] },
    });
    empty.els.get('activity')!.clientWidth = 90;
    empty.els.get('activity')!.clientHeight = 20;
    activityCtx.fillRect.mockClear();
    empty.fireWindow('resize');
    expect(activityCtx.fillRect).toHaveBeenCalledTimes(1);
    expect(activityCtx.fillRect.mock.calls[0][3]).toBe(0);
  });
});

describe('playback loop, keyboard, speed and error resilience', () => {
  it('advances playback deterministically and stops at the final commit', async () => {
    const h = sampleHistory();
    const a = await bootApp({ data: h, search: '?speed=1' });
    expect(a.els.get('speed')!.value).toBe('1');

    a.runFrame(100_000);
    expect(a.model().index).toBe(3);
    a.els.get('play')!.click();
    expect(a.model().index).toBe(-1);
    expect(a.els.get('play')!.textContent).toBe('❚❚');

    for (let k = 1; k <= 8; k++) a.runFrame(100_000 + k * 62.5);
    expect(a.model().index).toBe(-1);

    for (let k = 9; k <= 16; k++) a.runFrame(100_000 + k * 62.5);
    expect(a.model().index).toBe(0);
    expect(a.els.get('scrubber')!.value).toBe('0');

    for (let k = 17; k <= 63; k++) a.runFrame(100_000 + k * 62.5);
    expect(a.model().index).toBe(2);
    expect(a.els.get('play')!.textContent).toBe('❚❚');

    a.runFrame(100_000 + 64 * 62.5);
    expect(a.model().index).toBe(3);
    expect(a.els.get('play')!.textContent).toBe('▶');
    expect(a.els.get('scrubber')!.value).toBe('3');

    a.runFrame(100_000 + 65 * 62.5);
    expect(a.model().index).toBe(3);

    a.els.get('scrubber')!.value = '1';
    a.els.get('scrubber')!.dispatch('input');
    expect(a.model().index).toBe(1);
    a.els.get('play')!.click();
    expect(a.model().index).toBe(1);
    expect(a.els.get('play')!.textContent).toBe('❚❚');
  });

  it('keeps animation loop alive after render errors and logs only once', async () => {
    const a = await bootApp();
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

    views.failTreemapRender = true;
    a.runFrame(200_000);
    expect(errSpy).toHaveBeenCalledTimes(1);
    a.runFrame(200_100);
    expect(errSpy).toHaveBeenCalledTimes(1);
    expect(a.rafQueue.length).toBeGreaterThan(0);

    views.failTreemapRender = false;
    const rendersBefore = a.treemap()!.renders.length;
    a.runFrame(200_200);
    expect(a.treemap()!.renders.length).toBe(rendersBefore + 1);
    expect(errSpy).toHaveBeenCalledTimes(1);
  });

  it('handles keyboard shortcuts, shift steps and input focus guards', async () => {
    const a = await bootApp({ search: '?speed=30' });
    a.els.get('scrubber')!.value = '0';
    a.els.get('scrubber')!.dispatch('input');
    expect(a.model().index).toBe(0);

    a.fireWindow('keydown', { key: 'ArrowRight' });
    expect(a.model().index).toBe(1);
    a.fireWindow('keydown', { key: 'ArrowRight', shiftKey: true });
    expect(a.model().index).toBe(3);

    a.fireWindow('keydown', { key: 'End' });
    expect(a.model().index).toBe(3);
    a.fireWindow('keydown', { key: 'Home' });
    expect(a.model().index).toBe(-1);

    const inputTarget = { closest: (sel: string) => (sel === 'input, select, textarea' ? {} : null) };
    a.fireWindow('keydown', { key: 'ArrowRight', target: inputTarget });
    expect(a.model().index).toBe(-1);

    const spaceInInput = a.fireWindow('keydown', { key: ' ', target: inputTarget });
    expect(spaceInInput.preventDefault).toHaveBeenCalled();
    expect(a.els.get('play')!.textContent).toBe('❚❚');

    a.els.get('scrubber')!.value = '1';
    a.els.get('scrubber')!.dispatch('input');
    expect(a.model().index).toBe(1);
    a.fireWindow('keydown', { key: 'ArrowLeft' });
    expect(a.model().index).toBe(0);
    a.runFrame(100000);
    expect(a.els.get('play')!.textContent).toBe('▶');

    a.fireWindow('keydown', { key: 'c' });
    expect(a.model().colorMode).toBe('author');
    a.fireWindow('keydown', { key: 'C' });
    expect(a.model().colorMode).toBe('ext');

    a.fireWindow('keydown', { key: 'r' });
    expect(a.city()!.autoRotate).toBe(true);
    expect(a.els.get('rotate')!.classes.has('active')).toBe(true);
    a.fireWindow('keydown', { key: 'r' });
    expect(a.city()!.autoRotate).toBe(false);

    a.model().selected = 0;
    a.fireWindow('keydown', { key: 'Escape' });
    expect(a.model().selected).toBe(-1);
  });

  it('updates glowDecay within clamps on speed select changes and handles step buttons', async () => {
    const a = await bootApp();
    const speed = a.els.get('speed')!;
    for (const [v, expected] of [['1', 4], ['3', 4], ['30', 18], ['1000', 80]] as const) {
      speed.value = v;
      speed.dispatch('change');
      expect(a.model().glowDecay).toBe(expected);
    }

    a.els.get('to-end')!.click();
    expect(a.model().index).toBe(3);
    a.els.get('step-back')!.click();
    expect(a.model().index).toBe(2);
    a.els.get('step-fwd')!.click();
    expect(a.model().index).toBe(3);
    a.els.get('to-start')!.click();
    expect(a.model().index).toBe(-1);
    a.els.get('reset-view')!.click();
    expect(a.city()!.resetCalls).toBe(1);
  });
});

describe('drag and drop, file input and commit rows', () => {
  it('tracks nested dragenter depth and resets overlay cleanly on drop without files', async () => {
    const a = await bootApp();
    const drop = a.els.get('drop-overlay')!;

    a.fireWindow('dragenter');
    a.fireWindow('dragenter');
    expect(drop.classes.has('hidden')).toBe(false);
    a.fireWindow('dragleave');
    expect(drop.classes.has('hidden')).toBe(false);
    a.fireWindow('dragleave');
    expect(drop.classes.has('hidden')).toBe(true);

    a.fireWindow('dragleave');
    a.fireWindow('dragenter');
    expect(drop.classes.has('hidden')).toBe(false);
    a.fireWindow('dragleave');
    expect(drop.classes.has('hidden')).toBe(true);

    a.fireWindow('dragenter');
    const over = a.fireWindow('dragover');
    expect(over.preventDefault).toHaveBeenCalled();
    const dropped = a.fireWindow('drop', { dataTransfer: undefined });
    expect(dropped.preventDefault).toHaveBeenCalled();
    expect(drop.classes.has('hidden')).toBe(true);
    expect(a.model().history.repo).toBe('demo-repo');
  });

  it('replaces model from dropped JSON, strips data query param and escapes invalid file errors', async () => {
    const a = await bootApp({ search: '?view=2d&data=old.json&commit=2' });
    const previousTitle = a.documentObj.title;

    const replacement: History = { ...sampleHistory(), repo: 'dropped-repo' };
    a.fireWindow('drop', {
      dataTransfer: {
        files: [{ name: 'drop.json', text: async () => JSON.stringify(replacement) }],
      },
    });
    await flushMicrotasks();

    expect(a.model().history.repo).toBe('dropped-repo');
    expect(a.model().selected).toBe(-1);
    expect(a.documentObj.title).toBe('dropped-repo · git-cityscape');
    expect(a.replaceState).toHaveBeenCalledTimes(1);
    const urlArg = a.replaceState.mock.calls[0][2] as URL;
    expect(urlArg.searchParams.get('data')).toBeNull();
    expect(urlArg.searchParams.get('view')).toBe('2d');
    expect(urlArg.searchParams.get('commit')).toBe('2');
    expect(previousTitle).toBe('demo-repo · git-cityscape');

    a.fireWindow('drop', {
      dataTransfer: {
        files: [{ name: 'bad<x>.json', text: async () => JSON.stringify({ version: 9 }) }],
      },
    });
    await flushMicrotasks();

    const loading = a.els.get('loading')!;
    expect(loading.classes.has('error')).toBe(true);
    expect(loading.classes.has('hidden')).toBe(false);
    expect(loading.innerHTML).toContain('bad&#60;x&#62;.json');
    expect(loading.innerHTML).not.toContain('bad<x>.json');
    expect(a.model().history.repo).toBe('dropped-repo');
    expect(a.replaceState).toHaveBeenCalledTimes(1);

    a.fireWindow('drop', {
      dataTransfer: {
        files: [{ name: 'broken.json', text: async () => '{not-json' }],
      },
    });
    await flushMicrotasks();
    expect(a.els.get('loading')!.classes.has('error')).toBe(true);
    expect(a.model().history.repo).toBe('dropped-repo');

    a.fireWindow('drop', {
      dataTransfer: {
        files: [{ name: 'recover.json', text: async () => JSON.stringify({ ...sampleHistory(), repo: 'recovered' }) }],
      },
    });
    await flushMicrotasks();
    expect(a.els.get('loading')!.classes.has('error')).toBe(false);
    expect(a.els.get('loading')!.classes.has('hidden')).toBe(true);
    expect(a.model().history.repo).toBe('recovered');
  });

  it('loads files from the file input, clears input value and handles commit row clicks', async () => {
    const a = await bootApp();
    const input = a.els.get('file-input')!;
    input.files = [{ name: 'picked.json', text: async () => JSON.stringify({ ...sampleHistory(), repo: 'picked' }) }];
    input.value = 'C:\\fakepath\\picked.json';
    input.dispatch('change');
    expect(input.value).toBe('');
    await flushMicrotasks();
    expect(a.model().history.repo).toBe('picked');

    input.files = [];
    input.value = 'unchanged';
    input.dispatch('change');
    await flushMicrotasks();
    expect(input.value).toBe('');
    expect(a.model().history.repo).toBe('picked');

    a.els.get('commit-panel')!.dispatch('click', {
      target: { closest: () => null },
    });
    a.model().seek(3);
    a.runFrame(100000);
    a.els.get('file-panel')!.dispatch('click', {
      target: {
        closest: (sel: string) => (sel === 'li[data-commit]' ? { dataset: { commit: '1' } } : null),
      },
    });
    expect(a.model().index).toBe(1);
  });
});
