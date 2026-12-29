import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { History } from '../src/core/types';
import { CityModel } from '../web/src/model';
import { City3D } from '../web/src/city3d';

type Handler = (e: { clientX: number; clientY: number }) => void;

vi.mock('three', async (importOriginal) => {
  const actual = await importOriginal<typeof import('three')>();
  class FakeRenderer {
    domElement = {
      style: {} as Record<string, string>,
      listeners: new Map<string, Handler[]>(),
      addEventListener(type: string, fn: Handler) {
        const list = this.listeners.get(type) ?? [];
        list.push(fn);
        this.listeners.set(type, list);
      },
      removeEventListener() {},
      remove() {},
      getBoundingClientRect() {
        return { left: 0, top: 0, width: 800, height: 600, right: 800, bottom: 600 };
      },
    };
    outputColorSpace = '';
    toneMapping = 0;
    toneMappingExposure = 1;
    setPixelRatio() {}
    setSize() {}
    render() {}
    dispose() {}
  }
  return { ...actual, WebGLRenderer: FakeRenderer as unknown as typeof actual.WebGLRenderer };
});

vi.mock('three/addons/controls/OrbitControls.js', () => ({
  OrbitControls: class {
    target = { set: () => {}, lerp: () => {}, distanceTo: () => 0 };
    autoRotate = false;
    update() {}
    dispose() {}
  },
}));

vi.mock('three/addons/postprocessing/EffectComposer.js', () => ({
  EffectComposer: class {
    addPass() {}
    render() {}
    setSize() {}
    dispose() {}
  },
}));

vi.mock('three/addons/postprocessing/RenderPass.js', () => ({ RenderPass: class {} }));
vi.mock('three/addons/postprocessing/UnrealBloomPass.js', () => ({
  UnrealBloomPass: class {
    setSize() {}
    dispose() {}
  },
}));
vi.mock('three/addons/postprocessing/OutputPass.js', () => ({ OutputPass: class {} }));

function makeCity() {
  const el = {
    listeners: {} as Record<string, ((e: { clientX: number; clientY: number }) => void)[]>,
  };
  const container = {
    clientWidth: 800,
    clientHeight: 600,
    appendChild: () => {},
    style: {},
  } as unknown as HTMLElement;
  const onSelect = vi.fn();
  const onHover = vi.fn();
  const city = new City3D(container, { onSelect, onHover });
  const dom = city.renderer.domElement as unknown as {
    listeners: Map<string, Handler[]>;
  };
  const fire = (type: string, clientX = 0, clientY = 0) => {
    for (const fn of dom.listeners.get(type) ?? []) fn({ clientX, clientY });
  };
  const history: History = {
    version: 1,
    repo: 'r',
    generatedAt: '',
    authors: ['a'],
    files: ['src/a.ts'],
    commits: [[1000, 0, 'init', 'h0', [[0, 50, 0]]]],
  };
  const model = new CityModel(history);
  model.seek(0);
  city.setModel(model);
  return { city, fire, onHover, model, el };
}

beforeEach(() => {
  vi.stubGlobal('window', { devicePixelRatio: 1, innerWidth: 800, innerHeight: 600 });
  vi.spyOn(console, 'info').mockImplementation(() => {});
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('City3D hover scheduling', () => {
  it('drops queued hover on pointerleave instead of re-showing a stuck tooltip', () => {
    const { city, fire, onHover } = makeCity();
    const pickSpy = vi.spyOn(city, 'pick').mockReturnValue(0);
    fire('pointermove', 120, 130);
    fire('pointerleave', 900, 300);
    onHover.mockClear();
    city.update(0.016, 1);
    expect(pickSpy).not.toHaveBeenCalled();
    expect(onHover).not.toHaveBeenCalled();
    city.dispose();
  });

  it('does not emit queued hover while hidden or after becoming visible again', () => {
    const { city, fire, onHover } = makeCity();
    const pickSpy = vi.spyOn(city, 'pick').mockReturnValue(0);
    fire('pointermove', 120, 130);
    city.setVisible(false);
    city.update(0.016, 1);
    expect(pickSpy).not.toHaveBeenCalled();
    expect(onHover).not.toHaveBeenCalled();

    fire('pointermove', 140, 150);
    city.setVisible(false);
    city.setVisible(true);
    city.update(0.016, 2);
    expect(pickSpy).not.toHaveBeenCalled();
    expect(onHover).not.toHaveBeenCalled();
    city.dispose();
  });

  it('still delivers hover for visible pointermove on the next update', () => {
    const { city, fire, onHover } = makeCity();
    const pickSpy = vi.spyOn(city, 'pick').mockReturnValue(0);
    fire('pointermove', 150, 160);
    expect(onHover).not.toHaveBeenCalled();
    city.update(0.016, 1);
    expect(pickSpy).toHaveBeenCalledWith(150, 160);
    expect(onHover).toHaveBeenCalledOnce();
    expect(onHover).toHaveBeenCalledWith(0, 150, 160);
    city.dispose();
  });
});
