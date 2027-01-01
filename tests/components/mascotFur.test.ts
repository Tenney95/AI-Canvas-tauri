import { describe, expect, it, vi } from 'vitest';
import { Color, Object3D, Vector4 } from 'three';
import {
  EYE_LID_HALF_THICKNESS,
  applyEyeShape,
  createEyeUniforms,
  updateEyeSocket,
} from '../../src/components/shared/mascot/mascotEyeShader';
import { createMascotFur } from '../../src/components/shared/mascot/mascotFur';

describe('createMascotFur', () => {
  it('小尺寸也覆盖整个球面，不能只取高密度毛发的前一段', () => {
    const fur = createMascotFur(0, 1, 100, 2);
    const { geometry } = fur.mesh;
    expect(geometry.instanceCount).toBe(6500);
    for (const name of ['root', 'lock']) {
      const attribute = geometry.getAttribute(name);
      expect(attribute.itemSize).toBe(4);
      expect(attribute.count).toBe(geometry.instanceCount);
      expect(attribute.array.every(Number.isFinite)).toBe(true);
    }

    const roots = geometry.getAttribute('root');
    const octants = new Set<number>();
    for (let i = 0; i < geometry.instanceCount; i += 1) {
      const x = roots.getX(i) > 0 ? 1 : 0;
      const y = roots.getY(i) > 0 ? 2 : 0;
      const z = roots.getZ(i) > 0 ? 4 : 0;
      octants.add(x + y + z);
    }
    expect(octants.size).toBe(8);
    fur.dispose();
  });

  it('同档复用几何体，跨档释放旧资源，切回后毛发位置和方向不变', () => {
    const fur = createMascotFur(0, 1, 100, 2);
    const compact = fur.mesh.geometry;
    const roots = compact.getAttribute('root').array.slice();
    const locks = compact.getAttribute('lock').array.slice();
    const onDispose = vi.fn();
    compact.addEventListener('dispose', onDispose);
    fur.resize(132);
    expect(fur.mesh.geometry).toBe(compact);
    expect(onDispose).not.toHaveBeenCalled();

    fur.resize(133);
    expect(onDispose).toHaveBeenCalledOnce();
    expect(fur.mesh.geometry.instanceCount).toBe(14000);
    fur.resize(240);
    expect(fur.mesh.geometry.instanceCount).toBe(26000);
    fur.resize(100);
    expect(fur.mesh.geometry).not.toBe(compact);
    expect(fur.mesh.geometry.getAttribute('root').array).toEqual(roots);
    expect(fur.mesh.geometry.getAttribute('lock').array).toEqual(locks);
    fur.dispose();
  });

  it('预览按实际像素选档，释放一个实例不会影响另一个实例', () => {
    const first = createMascotFur(0, 1, 240, 1);
    const second = createMascotFur(0, 1, 240, 1);
    const { geometry, material } = second.mesh;
    const onDispose = vi.fn();
    geometry.addEventListener('dispose', onDispose);
    material.addEventListener('dispose', onDispose);
    first.resize(366);
    first.dispose();
    expect(onDispose).not.toHaveBeenCalled();
    expect(second.mesh.geometry).toBe(geometry);
    expect(geometry.instanceCount).toBe(14000);
    second.resize(365);
    expect(second.mesh.geometry).toBe(geometry);
    second.resize(366);
    expect(second.mesh.geometry.instanceCount).toBe(26000);
    expect(onDispose).toHaveBeenCalledOnce();
    second.dispose();
    expect(onDispose).toHaveBeenCalledTimes(2);
  });
});

describe('updateEyeSocket', () => {
  it('眼窝跟着眼睛移动，闭眼时收窄，笑起来时随弯月眼上移', () => {
    const eye = new Object3D();
    eye.scale.setScalar(0.88);
    eye.position.set(-0.23, 0.02, 1.14);
    const uniforms = createEyeUniforms(new Color());
    const socket = new Vector4();
    updateEyeSocket(socket, eye, uniforms);
    const openHeight = socket.w;
    expect(socket.x).toBe(eye.position.x);
    expect(socket.y).toBe(eye.position.y);

    eye.position.x += 0.02;
    const closed = { open: 0, curve: 0, slant: 0, width: 1, height: 1 };
    applyEyeShape(uniforms, closed);
    updateEyeSocket(socket, eye, uniforms);
    expect(socket.x).toBe(eye.position.x);
    expect(socket.w).toBeCloseTo(EYE_LID_HALF_THICKNESS * eye.scale.y);
    expect(socket.w).toBeLessThan(openHeight);

    applyEyeShape(uniforms, { ...closed, curve: 0.55 });
    updateEyeSocket(socket, eye, uniforms);
    expect(socket.y).toBeGreaterThan(eye.position.y);
    expect(socket.y - socket.w).toBeLessThan(eye.position.y);
  });
});
