/** Immutable movie projects share the director asset store, never the Blender or previz reference. */
import { useAppStore } from '../../../store/useAppStore';
import type { CinemaReference, CinemaScene } from '../../../types/directorCinema';
import { saveShotOutput, shotFiles, withDirectorShot, type ShotContext } from '../directorShotService';
import { CINEMA_MAX_BYTES, normalizeStoredCinemaScene, readCinemaJson } from './schema';

const files = shotFiles('ai-cinema', CINEMA_MAX_BYTES);

export async function loadCinemaScene(projectId: string, reference: CinemaReference): Promise<CinemaScene> {
  return normalizeStoredCinemaScene(readCinemaJson(await files.read(projectId, reference)));
}

export function assertCinemaRevision(context: ShotContext, expected: CinemaReference | undefined) {
  context.assertFresh();
  const actual = context.data.directorCinemaScene;
  if ((actual && files.reference(actual).sha256) !== expected?.sha256) {
    throw new DOMException('电影工程已更新，请重新打开', 'AbortError');
  }
}

/** Only text choices are persisted. The validation callback belongs to the live proposal. */
export interface CinemaCommit {
  model: string;
  provider: string;
  description?: string;
  assertCurrent: () => void;
}

export async function commitCinemaScene(context: ShotContext, input: CinemaScene, source?: CinemaCommit) {
  const scene = normalizeStoredCinemaScene(input);
  context.assertFresh();
  source?.assertCurrent();
  const reference = await files.write(context.projectId, scene);
  context.assertFresh();
  source?.assertCurrent();
  const state = useAppStore.getState();
  state.updateNodeData(context.nodeId, {
    directorCinemaScene: reference, directorStatus: 'ready', status: 'success', error: undefined,
    ...(source && { directorCinemaModel: source.model, directorCinemaProvider: source.provider }),
    ...(source?.description !== undefined && { directorCinemaPrompt: source.description }),
  });
  state.incrementRevision();
  return { scene, reference };
}

export function saveCinemaScene(nodeId: string, scene: CinemaScene, expected: CinemaReference | undefined,
  signal?: AbortSignal, source?: CinemaCommit) {
  return withDirectorShot('ai-cinema', nodeId, signal, async (context) => {
    assertCinemaRevision(context, expected);
    return commitCinemaScene(context, scene, source);
  });
}

export function saveCinemaFrame(nodeId: string, expected: CinemaReference, capture: (signal: AbortSignal) => Promise<string>,
  signal?: AbortSignal) {
  return saveShotOutput('ai-cinema', nodeId, 'image', capture, signal, files.reference(expected));
}

export function saveCinemaVideo(nodeId: string, expected: CinemaReference, render: (signal: AbortSignal) => Promise<string>,
  signal?: AbortSignal) {
  return saveShotOutput('ai-cinema', nodeId, 'video', render, signal, files.reference(expected));
}
