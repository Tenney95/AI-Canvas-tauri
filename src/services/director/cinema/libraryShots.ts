import { useAppStore } from '../../../store/useAppStore';
import type { CinemaReference, CinemaScene } from '../../../types/directorCinema';
import type { CinemaBinding } from '../../../types/cinemaLibrary';
import { shotFiles, withDirectorShot } from '../directorShotService';
import { assertCinemaRevision, loadCinemaScene } from './service';
import { CINEMA_MAX_BYTES } from './schema';
import { libraryVersion, switchActorModel } from './library';
import { loadModelShape } from './libraryFiles';

export interface LinkedShot {
  nodeId: string;
  instanceId?: string;
  reference: CinemaReference;
  title: string;
  actors: { id: string; name: string; pin: CinemaBinding }[];
}

function stale(): never {
  throw new DOMException('镜头或版本已改变，请重新选择', 'AbortError');
}

function linkedActors(scene: CinemaScene, desired: CinemaBinding) {
  return scene.actors.flatMap(({ id, name, model }) => model && model.modelId === desired.modelId
    && model.revision !== desired.revision ? [{ id, name, pin: model }] : []);
}

export function findLinkedShots(nodeId: string, binding: CinemaBinding, signal: AbortSignal) {
  return withDirectorShot('ai-cinema', nodeId, signal, async (source) => {
    const links: LinkedShot[] = [];
    let unavailable = 0;
    for (const { id, data } of useAppStore.getState().nodes) {
      const reference = data.directorCinemaScene;
      if (id === nodeId || data.type !== 'ai-director' || data.directorRuntimeKind !== 'ai-cinema' || !reference) continue;
      source.assertFresh();
      try {
        const scene = await loadCinemaScene(source.projectId, reference);
        const actors = linkedActors(scene, binding);
        if (actors.length) links.push({ nodeId: id, instanceId: data.directorInstanceId, reference, title: scene.title, actors });
      } catch { unavailable++; }
    }
    source.assertFresh();
    return { links, unavailable };
  });
}

/** Only pins listed on the confirmation screen may change. Every file is staged before a single canvas mutation. */
export function syncLinkedShots(nodeId: string, expected: CinemaReference | undefined, desired: CinemaBinding,
  selected: LinkedShot[], signal: AbortSignal) {
  return withDirectorShot('ai-cinema', nodeId, signal, async (source) => {
    assertCinemaRevision(source, expected);
    if (!selected.length || selected.some((s) => s.nodeId === nodeId || !s.actors.length)
      || new Set(selected.map((s) => s.nodeId)).size !== selected.length) throw new Error('请选择需要同步的镜头');
    const catalog = useAppStore.getState().dramaAssets.cinemaModels;
    const { version } = libraryVersion(catalog ?? [], desired);
    function assertCurrent() {
      source.assertFresh();
      const live = useAppStore.getState();
      if (live.projectLoadStatus !== 'ready' || catalog !== live.dramaAssets.cinemaModels) stale();
      for (const shot of selected) {
        const target = live.nodes.find((node) => node.id === shot.nodeId && node.type === 'ai-director')?.data;
        if (!target || target.directorRuntimeKind !== 'ai-cinema' || target.directorInstanceId !== shot.instanceId
          || target.status === 'loading' || target.directorCinemaScene?.sha256 !== shot.reference.sha256
          || target.directorCinemaScene?.relativePath !== shot.reference.relativePath) stale();
      }
    }
    assertCurrent();
    const changes = new Map<string, CinemaReference>();
    const parts = version.kind === 'shape' ? await loadModelShape(source.projectId, version) : undefined;
    const { buildCinemaActors } = await import('./geometry');
    const { viewportCyclesSnapshot } = await import('./cyclesSnapshot');
    const files = shotFiles('ai-cinema', CINEMA_MAX_BYTES);
    for (const shot of selected) {
      assertCurrent();
      let scene = await loadCinemaScene(source.projectId, shot.reference);
      const links = linkedActors(scene, desired);
      for (const choice of shot.actors) {
        const item = links.find((actor) => actor.id === choice.id);
        if (!item || item.pin.revision !== choice.pin.revision) stale();
        if (item.pin.group && desired.kind !== 'glb') throw new Error('该版本没有对应的模型部件');
        const binding: CinemaBinding = desired.kind === 'glb'
          ? { ...item.pin, kind: desired.kind, revision: desired.revision }
          : { modelId: desired.modelId, revision: desired.revision, kind: desired.kind };
        scene = switchActorModel(scene, item.id, { binding, parts });
      }
      assertCurrent();
      // A valid model by itself can still exceed the budget alongside the other actors.
      const model = await buildCinemaActors(scene, source.signal);
      try {
        assertCurrent();
        await viewportCyclesSnapshot(scene, model, source.signal);
      } finally { model.dispose(); }
      assertCurrent();
      changes.set(shot.nodeId, await files.write(source.projectId, scene));
    }
    assertCurrent();
    const state = useAppStore.getState();
    const nodes = state.nodes.map((node) => {
      const ref = changes.get(node.id);
      return ref ? { ...node, data: { ...node.data, directorCinemaScene: ref } } : node;
    });
    state.commitToHistory();
    state.setNodes(nodes);
    state.incrementRevision();
    return changes.size;
  });
}
