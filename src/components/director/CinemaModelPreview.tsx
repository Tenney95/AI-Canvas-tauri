import { useEffect, useRef, useState } from 'react';
import { Icon } from '@iconify/react';
import * as THREE from 'three';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';
import { useT } from '../../i18n';
import { cinemaExample } from '../../services/director/cinema/blueprints';
import { buildCinemaActors } from '../../services/director/cinema/geometry';
import { loadModelBytes, loadModelShape } from '../../services/director/cinema/libraryFiles';
import { decodeLibraryMesh } from '../../services/director/cinema/libraryMesh';
import type { CinemaModelVersion } from '../../types/cinemaLibrary';
import Select from '../shared/Select';

async function previewResource(projectId: string, version: CinemaModelVersion, signal: AbortSignal) {
  if (version.kind === 'glb') {
    const resource = await decodeLibraryMesh(await loadModelBytes(projectId, version.file, 'glb'), signal);
    return { root: resource.scene, groups: resource.groups, dispose: resource.dispose };
  }
  const scene = cinemaExample();
  scene.actors[0].parts = await loadModelShape(projectId, version);
  signal.throwIfAborted();
  const model = await buildCinemaActors(scene, signal);
  const materials = model.objects.map((mesh) => {
    const shading = mesh.material as THREE.ShaderMaterial;
    const converted = new THREE.MeshStandardMaterial({ color: shading.uniforms.paint.value,
      metalness: shading.name === 'alloy' ? 0.76 : 0.2, roughness: 0.45 });
    mesh.material = converted;
    return converted;
  });
  return { root: model.group, groups: new Map<string, THREE.Object3D>(),
    dispose() { materials.forEach((m) => m.dispose()); model.dispose(); } };
}

/** Only the selected version owns a WebGL context. Nothing animates while the user is idle. */
export default function CinemaModelPreview({ projectId, version, group, setGroup, locked, expanded = false }: {
  expanded?: boolean;
  projectId: string; version: CinemaModelVersion; group: string; setGroup: (s: string) => void; locked: boolean;
}) {
  const t = useT();
  const host = useRef<HTMLDivElement>(null);
  const view = useRef<(name: string) => void>(undefined);
  const [groups, setGroups] = useState<string[]>();
  const [error, setError] = useState(false);
  useEffect(() => {
    const element = host.current!;
    const controller = new AbortController();
    let release: (() => void) | undefined;
    void previewResource(projectId, version, controller.signal).then((resource) => {
      if (controller.signal.aborted) return resource.dispose();
      release = resource.dispose;
      const renderer = new THREE.WebGLRenderer({ antialias: true, alpha: true });
      renderer.setPixelRatio(Math.min(2, devicePixelRatio || 1));
      renderer.domElement.setAttribute('aria-hidden', 'true');
      element.append(renderer.domElement);
      const scene = new THREE.Scene();
      const camera = new THREE.PerspectiveCamera(34, 1, 0.01, 10000);
      const controls = new OrbitControls(camera, renderer.domElement);
      controls.enablePan = expanded;
      controls.enableZoom = expanded;
      const key = new THREE.DirectionalLight(0xfff4de, 3.2);
      key.position.set(2, 5, -3);
      const rim = new THREE.DirectionalLight(0xb8dcff, 3);
      rim.position.set(-4, 2, 1);
      scene.add(new THREE.HemisphereLight(0xffffff, 0x9da4aa, 1.65), key, rim, resource.root);
      const draw = () => renderer.render(scene, camera);
      const bounds = new THREE.Box3();
      let size = 1;
      function resize(reset = false) {
        const w = element.clientWidth, h = element.clientHeight;
        if (!w || !h) return;
        renderer.setSize(w, h, false);
        camera.aspect = w / h;
        camera.near = size * 0.001;
        camera.far = size * 80;
        camera.updateProjectionMatrix();
        const direction = camera.position.clone().sub(controls.target).normalize();
        const width = camera.aspect;
        if (!expanded || reset) camera.position.copy(controls.target).addScaledVector(direction, size * 1.82 / Math.min(1.28, width));
        controls.update();
        draw();
      }
      view.current = (name) => {
        const focus = resource.groups.get(name);
        for (const item of resource.groups.values()) item.visible = !focus || focus === item;
        resource.root.updateMatrixWorld(true);
        bounds.setFromObject(focus ?? resource.root);
        size = Math.max(...bounds.getSize(new THREE.Vector3()).toArray(), 0.0001);
        bounds.getCenter(controls.target);
        camera.position.copy(controls.target).add(new THREE.Vector3(1.6, 0.68, -1.1));
        controls.minDistance = size * 0.02;
        controls.maxDistance = size * 30;
        resize(true);
      };
      const observer = new ResizeObserver(() => resize());
      observer.observe(element);
      controls.addEventListener('change', draw);
      const lost = () => { if (!controller.signal.aborted) { setError(true); release?.(); } };
      renderer.domElement.addEventListener('webglcontextlost', lost);
      release = () => {
        release = undefined;
        view.current = undefined;
        renderer.domElement.removeEventListener('webglcontextlost', lost);
        observer.disconnect();
        controls.removeEventListener('change', draw);
        controls.dispose();
        resource.dispose();
        renderer.dispose();
        renderer.forceContextLoss();
        renderer.domElement.remove();
      };
      setGroups([...resource.groups.keys()]);
    }).catch(() => { release?.(); if (!controller.signal.aborted) setError(true); });
    return () => { controller.abort(); view.current = undefined; release?.(); };
  }, [projectId, version, expanded]);
  useEffect(() => { if (groups) view.current?.(group); }, [group, groups]);
  return <>
    <div className="cinema-model-preview" ref={host} aria-label={t('三维模型预览')}>
      {error ? <span role="alert">{t('无法读取三维资产，请检查项目文件')}</span>
        : !groups ? <span className="ui-spinner" />
        : <small><Icon icon="lucide:rotate-3d" width={13} />{expanded ? t('拖动旋转 · 右键平移 · 滚轮缩放') : t('拖动旋转')}</small>}
    </div>
    {expanded && groups && !error && <button type="button" className="ui-btn ui-btn--secondary ui-btn--sm"
      onClick={() => view.current?.(group)}>{t('重置视角')}</button>}
    {groups && (groups.length > 0 || group) && <Select size="sm" value={group} onChange={setGroup}
      aria-label={t('模型部件')} disabled={locked}
      options={[{ value: '', label: t('完整模型') }, ...groups.map((name) => ({ value: name, label: name }))]} />}
  </>;
}
