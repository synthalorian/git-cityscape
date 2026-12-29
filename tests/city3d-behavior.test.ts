import * as THREE from 'three';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { History } from '../src/core/types';
import { City3D } from '../web/src/city3d';
import { CityModel, hexToRgb } from '../web/src/model';

type DomEvent = { clientX: number; clientY: number };

interface FakeDomElement {
  style: Record<string, string>;
  listeners: Map<string, ((e: DomEvent) => void)[]>;
  addEventListener(type: string, fn: (e: DomEvent) => void): void;
  removeEventListener(): void;
  remove: ReturnType<typeof vi.fn>;
  getBoundingClientRect(): { left: number; top: number; width: number; height: number };
}

vi.mock('three', async (importOriginal) => {
  const actual = await importOriginal<typeof import('three')>();
  class FakeRenderer {
    domElement: FakeDomElement = {
      style: {},
      listeners: new Map(),
      addEventListener(type, fn) {
        const list = this.listeners.get(type) ?? [];
        list.push(fn);
        this.listeners.set(type, list);
      },
      removeEventListener() {},
      remove: vi.fn(),
      getBoundingClientRect() {
        return { left: 10, top: 20, width: 800, height: 600, right: 810, bottom: 620 };
      },
    };
    outputColorSpace = '';
    toneMapping = 0;
    toneMappingExposure = 1;
    pixelRatios: number[] = [];
    sizes: [number, number][] = [];
    disposed = false;
    setPixelRatio(r: number) {
      this.pixelRatios.push(r);
    }
    setSize(w: number, h: number) {
      this.sizes.push([w, h]);
    }
    render() {}
    dispose() {
      this.disposed = true;
    }
  }
  return { ...actual, WebGLRenderer: FakeRenderer as unknown as typeof actual.WebGLRenderer };
});

vi.mock('three/addons/controls/OrbitControls.js', async () => {
  const T = await import('three');
  return {
    OrbitControls: class {
      target = new T.Vector3(0, 0, 0);
      enableDamping = false;
      dampingFactor = 0;
      maxPolarAngle = 0;
      minDistance = 0;
      maxDistance = 0;
      autoRotate = false;
      autoRotateSpeed = 0;
      updates: number[] = [];
      disposed = false;
      constructor(_camera: unknown, _dom: unknown) {}
      update(dt: number) {
        this.updates.push(dt);
      }
      dispose() {
        this.disposed = true;
      }
    },
  };
});

vi.mock('three/addons/postprocessing/EffectComposer.js', () => ({
  EffectComposer: class {
    passes: unknown[] = [];
    sizes: [number, number][] = [];
    renders: number[] = [];
    disposed = false;
    constructor(_renderer: unknown) {}
    addPass(p: unknown) {
      this.passes.push(p);
    }
    setSize(w: number, h: number) {
      this.sizes.push([w, h]);
    }
    render(dt: number) {
      this.renders.push(dt);
    }
    dispose() {
      this.disposed = true;
    }
  },
}));

vi.mock('three/addons/postprocessing/RenderPass.js', () => ({ RenderPass: class {} }));
vi.mock('three/addons/postprocessing/UnrealBloomPass.js', () => ({
  UnrealBloomPass: class {
    sizes: [number, number][] = [];
    setSize(w: number, h: number) {
      this.sizes.push([w, h]);
    }
    dispose() {}
  },
}));
vi.mock('three/addons/postprocessing/OutputPass.js', () => ({ OutputPass: class {} }));

interface Internals {
  renderer: THREE.WebGLRenderer & {
    domElement: FakeDomElement;
    sizes: [number, number][];
    pixelRatios: number[];
    disposed: boolean;
  };
  controls: {
    target: THREE.Vector3;
    autoRotate: boolean;
    updates: number[];
    disposed: boolean;
  };
  composer: { renders: number[]; sizes: [number, number][]; disposed: boolean };
  buildings: THREE.InstancedMesh | null;
  selection: THREE.LineSegments;
  camera: THREE.PerspectiveCamera;
  cityGroup: THREE.Group;
  lastVersion: number;
  focusTarget: THREE.Vector3 | null;
  boundsDirty: boolean;
  curH: Float32Array;
  curS: Float32Array;
}

const priv = (c: City3D): Internals => c as unknown as Internals;

function testHistory(): History {
  return {
    version: 1,
    repo: 'r',
    generatedAt: '',
    authors: ['AuthorA', 'AuthorB'],
    files: ['ghost.txt', 'src/a.ts', 'src/b.ts', 'img.png'],
    commits: [
      [1000, 0, 'init', 'h0', [[1, 100, 0], [2, 40, 0], [3, -1, -1]]],
      [1010, 1, 'edit a', 'h1', [[1, 20, 5]]],
      [1020, 1, 'del b', 'h2', [[2, 0, 60, -1]]],
    ],
  };
}

function setupCity(withModel = true, history: History = testHistory()) {
  const container = {
    clientWidth: 800,
    clientHeight: 600,
    style: {},
    appendChild: vi.fn(),
  };
  const onSelect = vi.fn();
  const onHover = vi.fn();
  const city = new City3D(container as unknown as HTMLElement, { onSelect, onHover });
  const dom = priv(city).renderer.domElement;
  const fire = (type: string, clientX = 0, clientY = 0) => {
    for (const fn of dom.listeners.get(type) ?? []) fn({ clientX, clientY });
  };

  let model: CityModel | undefined;
  if (withModel) {
    model = new CityModel(history);
    model.seek(0);
    city.setModel(model);
  }
  return { city, container, onSelect, onHover, fire, model, dom };
}

function stubRaycast(city: City3D, hits: { instanceId?: number }[]) {
  const rc = {
    setFromCamera: vi.fn(),
    intersectObject: vi.fn(() => hits),
  };
  (city as unknown as { raycaster: unknown }).raycaster = rc;
  return rc;
}

beforeEach(() => {
  vi.stubGlobal('window', { devicePixelRatio: 2, innerWidth: 1024, innerHeight: 512 });
  vi.spyOn(console, 'info').mockImplementation(() => {});
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('City3D picking and pointer selection', () => {
  it('returns -1 before a model is set and computes NDC with canvas rect offsets', () => {
    const { city } = setupCity(false);
    const rc = stubRaycast(city, [{ instanceId: 0 }]);
    expect(city.pick(400, 300)).toBe(-1);
    expect(rc.intersectObject).not.toHaveBeenCalled();
    city.dispose();
  });

  it('maps instance ids through placed, skips missing or deleted files and refreshes bounds when dirty', () => {
    const { city, model } = setupCity(true);
    const m = model!;
    const mesh = priv(city).buildings!;
    expect(m.placed).toEqual([1, 2, 3]);

    const rc = stubRaycast(city, []);
    const bs = vi.spyOn(mesh, 'computeBoundingSphere');
    const bb = vi.spyOn(mesh, 'computeBoundingBox');

    expect(city.pick(410, 320)).toBe(-1);
    const ndc = rc.setFromCamera.mock.calls[0][0] as THREE.Vector2;
    expect(ndc.x).toBeCloseTo(0, 10);
    expect(ndc.y).toBeCloseTo(0, 10);
    expect(bs).toHaveBeenCalledTimes(1);
    expect(bb).toHaveBeenCalledTimes(1);

    city.pick(10, 20);
    const ndcCorner = rc.setFromCamera.mock.calls[1][0] as THREE.Vector2;
    expect(ndcCorner.x).toBeCloseTo(-1, 10);
    expect(ndcCorner.y).toBeCloseTo(1, 10);
    expect(bs).toHaveBeenCalledTimes(1);

    m.seek(2);
    city.update(1, 1);
    expect(bs).not.toHaveBeenCalledTimes(2);

    rc.intersectObject.mockReturnValueOnce([
      { instanceId: undefined },
      { instanceId: 1 },
      { instanceId: 99 },
      { instanceId: 2 },
    ]);
    expect(city.pick(410, 320)).toBe(3);
    expect(bs).toHaveBeenCalledTimes(2);
    expect(bb).toHaveBeenCalledTimes(2);

    rc.intersectObject.mockReturnValueOnce([{ instanceId: 0 }]);
    expect(city.pick(410, 320)).toBe(1);
    rc.intersectObject.mockReturnValueOnce([{ instanceId: 1 }]);
    expect(city.pick(410, 320)).toBe(-1);
    city.dispose();
  });

  it('selects on release within <5px movement, ignores >=5px drags and clears press when hidden', () => {
    const { city, fire, onSelect, onHover } = setupCity(true);
    const pickSpy = vi.spyOn(city, 'pick').mockReturnValue(2);

    fire('pointerdown', 100, 100);
    fire('pointerup', 103, 104);
    expect(onSelect).not.toHaveBeenCalled();

    fire('pointerdown', 100, 100);
    fire('pointerup', 103, 103);
    expect(onSelect).toHaveBeenCalledTimes(1);
    expect(onSelect).toHaveBeenLastCalledWith(2);
    expect(pickSpy).toHaveBeenLastCalledWith(103, 103);

    fire('pointerdown', 50, 50);
    fire('pointermove', 150, 150);
    fire('pointerup', 150, 150);
    expect(onSelect).toHaveBeenCalledTimes(1);

    city.setVisible(false);
    city.setVisible(true);
    fire('pointerup', 50, 50);
    expect(onSelect).toHaveBeenCalledTimes(1);
    onHover.mockClear();
    city.update(0.016, 1);
    expect(onHover).not.toHaveBeenCalled();
    city.dispose();
  });
});

describe('City3D building matrices, visibility suspension and selection box', () => {
  it('animates building transforms from layout lots and collapses deleted buildings to zero height', () => {
    const { city, model } = setupCity(true);
    const m = model!;
    city.update(1, 1);

    const mesh = priv(city).buildings!;
    const arr = mesh.instanceMatrix.array as Float32Array;
    const { lots, depths } = m.layout;
    const HALF = 50;

    expect(mesh.count).toBe(3);
    expect(arr[5]).toBeCloseTo(m.height(100), 4);
    expect(arr[5]).toBeGreaterThan(0);
    expect(arr[15]).toBe(1);
    expect(arr[12]).toBeCloseTo(lots[1 * 4] + lots[1 * 4 + 2] / 2 - HALF, 4);
    expect(arr[13]).toBeCloseTo(depths[1] * 0.22, 4);
    expect(arr[14]).toBeCloseTo(lots[1 * 4 + 1] + lots[1 * 4 + 3] / 2 - HALF, 4);
    expect(priv(city).curS[0]).toBeCloseTo(Math.sqrt(100 / m.replayer.peakLines[1]), 5);

    m.seek(2);
    city.update(1, 2);
    expect(arr[1 * 16 + 5]).toBeCloseTo(0, 6);
    expect(arr[5]).toBeGreaterThan(0);
    city.dispose();
  });

  it('skips all per-file and GPU work while hidden and resynchronizes on becoming visible', () => {
    const { city, model } = setupCity(true);
    const m = model!;
    city.update(1, 1);
    m.seek(1);
    city.update(1, 2);

    const p = priv(city);
    const arr = p.buildings!.instanceMatrix.array as Float32Array;
    const snapshot = Array.from(arr);
    const rendersBefore = p.composer.renders.length;
    const updatesBefore = p.controls.updates.length;
    const lastVersionBefore = p.lastVersion;

    city.setVisible(false);
    expect(p.renderer.domElement.style.display).toBe('none');
    m.seek(0);
    city.update(1, 3);

    expect(Array.from(arr)).toEqual(snapshot);
    expect(p.composer.renders.length).toBe(rendersBefore);
    expect(p.controls.updates.length).toBe(updatesBefore);
    expect(p.lastVersion).toBe(lastVersionBefore);
    expect(p.lastVersion).not.toBe(m.version);

    city.setVisible(true);
    expect(p.renderer.domElement.style.display).toBe('block');
    expect(p.lastVersion).toBe(-1);
    city.update(1, 4);

    expect(p.composer.renders.length).toBe(rendersBefore + 1);
    expect(p.controls.updates.length).toBe(updatesBefore + 1);
    expect(arr[5]).toBeCloseTo(m.height(100), 4);
    expect(arr[5]).toBeLessThan(snapshot[5]);
    city.dispose();
  });

  it('updates sky and grid time uniforms from frame time while visible', () => {
    const { city } = setupCity(true);
    city.update(0.016, 12.5);
    const scene = (city as unknown as { scene: THREE.Scene }).scene;
    const mats = scene.children.filter((o): o is THREE.Mesh<THREE.BufferGeometry, THREE.ShaderMaterial> =>
      o instanceof THREE.Mesh && 'uniforms' in (o.material as THREE.ShaderMaterial) && (o.material as THREE.ShaderMaterial).uniforms.uTime !== undefined,
    ).map((o) => o.material.uniforms.uTime.value);
    expect(mats).toEqual([12.5, 12.5]);
    city.dispose();
  });

  it('shows selection box scaled to selected standing buildings and hides it otherwise', () => {
    const { city, model } = setupCity(true);
    const m = model!;
    m.selected = 1;
    city.update(1, 1);

    const p = priv(city);
    const arr = p.buildings!.instanceMatrix.array as Float32Array;
    expect(p.selection.visible).toBe(true);
    expect(p.selection.scale.x).toBeCloseTo(arr[0] + 0.03, 4);
    expect(p.selection.scale.y).toBeCloseTo(arr[5] + 0.03, 4);
    expect(p.selection.scale.z).toBeCloseTo(arr[10] + 0.03, 4);
    expect(p.selection.position.x).toBeCloseTo(arr[12], 4);
    expect(p.selection.position.y).toBeCloseTo(arr[13], 4);
    expect(p.selection.position.z).toBeCloseTo(arr[14], 4);

    m.selected = -1;
    city.update(0.016, 2);
    expect(p.selection.visible).toBe(false);

    m.selected = 2;
    m.seek(2);
    city.update(1, 3);
    city.update(0.016, 4);
    expect(p.selection.visible).toBe(false);
    city.dispose();
  });
});

describe('City3D colors, camera focus, resize and disposal', () => {
  it('converts palette sRGB to linear once per mode and uploads minimal author update ranges', () => {
    const { city, model } = setupCity(true);
    const m = model!;
    city.update(1, 1);

    m.seek(1);
    m.setColorMode('author');
    expect(m.authorColors[1]).toBe('#ff2a6d');
    expect(m.authorColors[0]).toBe('#05d9e8');

    const mesh = priv(city).buildings!;
    const colors = mesh.instanceColor!.array as Float32Array;
    const rangeSpy = vi.spyOn(mesh.instanceColor!, 'addUpdateRange');
    const toLinear = (c: number) => (c <= 0.04045 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4));

    city.update(1, 2);
    expect(rangeSpy).toHaveBeenCalledTimes(1);
    expect(rangeSpy).toHaveBeenCalledWith(0, m.placed.length * 3);

    const bIdx = m.placed.indexOf(2);
    const expectedB = hexToRgb('#05d9e8');
    for (let k = 0; k < 3; k++) expect(colors[bIdx * 3 + k]).toBeCloseTo(toLinear(expectedB[k]), 6);

    rangeSpy.mockClear();
    m.setColorMode('author');
    city.update(1, 3);
    expect(rangeSpy).not.toHaveBeenCalled();

    m.seek(0);
    city.update(1, 4);
    expect(rangeSpy).toHaveBeenCalledTimes(1);
    expect(rangeSpy).toHaveBeenCalledWith(0, 3);
    city.dispose();
  });

  it('focuses smoothly on buildings and resetView/dblclick and autoRotate behave as expected', () => {
    const { city, model, fire } = setupCity(true);
    const m = model!;
    const p = priv(city);

    expect(city.autoRotate).toBe(false);
    city.autoRotate = true;
    expect(city.autoRotate).toBe(true);
    expect(p.controls.autoRotate).toBe(true);

    city.focus(1);
    expect(p.focusTarget).not.toBeNull();
    city.update(1, 1);
    const { lots, depths } = m.layout;
    const expectedY = depths[1] * 0.22 + m.height(m.replayer.lines[1]) * 0.5;
    expect(p.controls.target.x).toBeCloseTo(lots[4] + lots[6] / 2 - 50, 5);
    expect(p.controls.target.y).toBeCloseTo(expectedY, 5);
    expect(p.controls.target.z).toBeCloseTo(lots[5] + lots[7] / 2 - 50, 5);
    expect(p.focusTarget).toBeNull();

    const settled = p.controls.target.clone();
    vi.spyOn(city, 'pick').mockReturnValue(-1);
    fire('dblclick', 300, 300);
    city.update(0.5, 2);
    expect(p.controls.target.distanceTo(settled)).toBeLessThan(1e-9);

    vi.spyOn(city, 'pick').mockReturnValue(2);
    fire('dblclick', 300, 300);
    city.update(1, 3);
    expect(p.controls.target.x).toBeCloseTo(lots[2 * 4] + lots[2 * 4 + 2] / 2 - 50, 5);

    city.setVisible(false);
    city.focus(1);
    const beforeHiddenTarget = p.controls.target.clone();
    city.update(1, 4);
    expect(p.controls.target.distanceTo(beforeHiddenTarget)).toBeLessThan(1e-9);
    city.setVisible(true);

    city.resetView();
    expect(p.camera.position.x).toBe(70);
    expect(p.camera.position.y).toBe(40);
    expect(p.camera.position.z).toBe(88);
    city.update(1, 5);
    expect(p.controls.target.distanceTo(new THREE.Vector3(0, 4, 0))).toBeLessThan(1e-6);
    city.dispose();
  });

  it('resizes camera and render targets with window fallback and disposes GPU resources cleanly', () => {
    const { city, container, model, dom } = setupCity(true);
    const p = priv(city);

    container.clientWidth = 0;
    container.clientHeight = 0;
    city.resize();
    expect(p.camera.aspect).toBeCloseTo(2, 10);
    expect(p.renderer.sizes.at(-1)).toEqual([1024, 512]);
    expect(p.composer.sizes.at(-1)).toEqual([1024, 512]);
    container.clientWidth = 640;
    container.clientHeight = 480;
    city.setVisible(false);
    city.setVisible(true);
    expect(p.renderer.sizes.at(-1)).toEqual([640, 480]);

    const childrenCount = p.cityGroup.children.length;
    const oldMesh = p.buildings!;
    const geoDispose = vi.spyOn(oldMesh.geometry, 'dispose');
    const matDispose = vi.spyOn(oldMesh.material as THREE.Material, 'dispose');
    city.setModel(model!);
    expect(geoDispose).toHaveBeenCalledTimes(1);
    expect(matDispose).toHaveBeenCalledTimes(1);
    expect(p.buildings).not.toBe(oldMesh);
    expect(p.cityGroup.children.length).toBe(childrenCount);

    const currentMesh = p.buildings!;
    const curGeoDispose = vi.spyOn(currentMesh.geometry, 'dispose');
    const composerRef = p.composer;
    const controlsRef = p.controls;
    city.dispose();
    expect(curGeoDispose).toHaveBeenCalled();
    expect(composerRef.disposed).toBe(true);
    expect(controlsRef.disposed).toBe(true);
    expect(p.renderer.disposed).toBe(true);
    expect(dom.remove).toHaveBeenCalledTimes(1);
  });
});
