import { describe, expect, it, vi } from 'vitest';
import * as THREE from 'three';
import type { OrbitControls } from 'three/addons/controls/OrbitControls.js';
import { createModelBrush } from '../../src/services/director/cinema/modelBrush';
import { decodeLibraryMesh } from '../../src/services/director/cinema/libraryMesh';
import { brushGeometry, markCells, selectedFaces, verifyClosedMesh } from '../../src/services/director/cinema/modelTopology';
import { closedFixture, fixture } from './model3dFixture';

const signal = new AbortController().signal;

describe('triangle selection for external geometry editing', () => {
  it('tracks the brush radius, applies only visible IDs, restores orbit and detaches all resources on close', () => {
    const mesh = new THREE.Mesh(new THREE.BoxGeometry(), new THREE.MeshBasicMaterial());
    const cursor = { hidden: false, classList: { toggle: vi.fn() }, style: { width: '', height: '' },
      setAttribute: vi.fn(), remove: vi.fn() };
    const canvas = Object.assign(new EventTarget(), {
      ownerDocument: { createElement: () => cursor }, after: vi.fn(), classList: { toggle: vi.fn() },
      offsetLeft: 12, offsetTop: 0, setPointerCapture: vi.fn(),
      getBoundingClientRect: () => ({ left: 12, top: 0, width: 80, height: 80 }),
    });
    const controls = Object.assign(new EventTarget(), { enabled: true });
    let target: THREE.WebGLRenderTarget | null = null;
    const release = vi.fn();
    const renderer = {
      domElement: canvas, getRenderTarget: () => target,
      setRenderTarget: (value: THREE.WebGLRenderTarget | null) => {
        target = value;
        value?.addEventListener('dispose', release);
      },
      render: vi.fn(), readRenderTargetPixels: vi.fn((_t, _x, _y, w: number, h: number, data: Uint8Array) => {
        data[4 * Math.floor(w * h / 2)] = 4;
      }),
    };
    const notify = vi.fn();
    const pointer = (type: string) => canvas.dispatchEvent(Object.assign(new Event(type),
      { pointerId: 1, clientX: 32, clientY: 20, isPrimary: true, button: 0, pointerType: 'mouse' }));
    const cancel = vi.fn();
    vi.stubGlobal('requestAnimationFrame', vi.fn(() => 8));
    vi.stubGlobal('cancelAnimationFrame', cancel);
    try {
      const brush = createModelBrush(mesh, new THREE.PerspectiveCamera(), renderer as unknown as THREE.WebGLRenderer,
        controls as unknown as OrbitControls, vi.fn(), notify);
      brush.configure('paint', 12);
      pointer('pointermove');
      expect(cursor).toMatchObject({ hidden: false, style: { width: '24px', height: '24px' } });
      expect(renderer.render).not.toHaveBeenCalled();
      pointer('pointerdown');
      pointer('pointermove');
      pointer('pointerup');
      expect(cancel).toHaveBeenCalledWith(8);
      expect(brush.faces()).toEqual([3]);
      expect(renderer.render).toHaveBeenCalledTimes(1);
      expect(target).toBeNull();
      expect(controls.enabled).toBe(false);
      brush.configure('erase', 6);
      pointer('pointerdown');
      pointer('pointerup');
      expect(brush.faces()).toEqual([]);
      expect(notify).toHaveBeenLastCalledWith({ selected: 0, total: 12, area: 0 });
      brush.configure('paint', 4);
      pointer('pointerdown');
      release.mockClear();
      brush.dispose();
      brush.dispose();
      expect(release).toHaveBeenCalledTimes(1);
      expect(controls.enabled).toBe(true);
      expect(cursor.remove).toHaveBeenCalledOnce();
      expect(mesh.children).toHaveLength(0);
      expect(brush.faces()).toEqual([]);
      pointer('pointerdown');
      expect(canvas.setPointerCapture).toHaveBeenCalledTimes(3);
      expect(notify).toHaveBeenCalledTimes(2);
    } finally { vi.unstubAllGlobals(); mesh.geometry.dispose(); mesh.material.dispose(); }
  });
  it('validates a closed mesh while preserving file order and leaving the original unchanged', async () => {
    const bytes = closedFixture();
    const original = bytes.slice();
    const model = await decodeLibraryMesh(bytes, signal, 'viewer');
    try {
      const { mesh, triangles } = verifyClosedMesh(model.editable);
      expect(triangles).toBe(4);
      const { positions, cells } = brushGeometry(mesh, triangles);
      expect([...positions.slice(0, 9)]).toEqual([0, 0, 0, 0, 1, 0, 1, 0, 0]);
      expect([...positions.slice(27, 36)]).toEqual([1, 0, 0, 0, 1, 0, 0, 0, 1]);
      expect(new Set(cells).size).toBe(4);
      expect([...mesh.geometry.index!.array]).toEqual([0, 2, 1, 0, 1, 3, 0, 3, 2, 1, 2, 3]);
      expect(bytes).toEqual(original);
    } finally { model.dispose(); }
  });
  it('matches seams by position without changing duplicate vertices', () => {
    const box = new THREE.BoxGeometry().toNonIndexed();
    const mesh = new THREE.Mesh(box);
    expect(verifyClosedMesh(mesh).triangles).toBe(12);
    expect(mesh.geometry.getAttribute('position').count).toBe(36);
    expect(mesh.geometry.index).toBeNull();
  });
  it('rejects holes, inconsistent winding and detached or instanced file meshes', async () => {
    const reversed = closedFixture();
    new Uint16Array(reversed.buffer, reversed.length - 24, 3).set([0, 1, 2]);
    for (const bytes of [
      reversed, fixture(), closedFixture({ nodes: [{ mesh: 0 }, { mesh: 0 }] }),
      closedFixture({ nodes: [{ children: [1, 2] }, { mesh: 0 }, { mesh: 0 }] }),
    ]) {
      const model = await decodeLibraryMesh(bytes, signal, 'viewer');
      try { expect(() => verifyClosedMesh(model.editable)).toThrow('封闭'); }
      finally { model.dispose(); }
    }
  });
  it('preserves named leaf parts returned by a segmentation provider', async () => {
    const resource = await decodeLibraryMesh(closedFixture({
      nodes: [{ children: [1, 2] }, { name: '车身', mesh: 0 }, { name: '车顶', mesh: 0, translation: [0, 1, 0] }],
    }), signal);
    try {
      expect([...resource.groups.keys()]).toEqual(['车身', '车顶']);
      expect(resource.groups.get('车顶')?.position.y).toBe(1);
    } finally { resource.dispose(); }
  });
  it('recovers 24-bit visible face IDs within the circular brush without selecting background or invalid IDs', () => {
    const pixels = new Uint8Array(36);
    [1, 2, 0, 70001, 70001, 0, 2, 500001, 0].forEach((id, index) =>
      pixels.set([id & 255, id >> 8 & 255, id >> 16 & 255, 255], index * 4));
    expect([...selectedFaces(pixels, 3, 1, 1, 1, 500000)]).toEqual([1, 70000]);
  });
  it('marks nearby cells separately from the indices sent to the provider and clears the overlay', () => {
    const flags = new Uint8Array(12), cells = Uint16Array.of(16, 20, 16, 4095);
    const selection = new Set([0]);
    expect(markCells(cells, selection, flags)).toBe(2);
    expect([...selection]).toEqual([0]);
    expect([...flags]).toEqual([2, 2, 2, 0, 0, 0, 1, 1, 1, 0, 0, 0]);
    expect(markCells(cells, new Set(), flags)).toBe(0);
    expect(flags.every((f) => f === 0)).toBe(true);
  });
});
