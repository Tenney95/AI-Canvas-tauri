import { useAppStore } from '../../../store/useAppStore';
import { MODEL_LIMITS, type CinemaModelVersion } from '../../../types/cinemaLibrary';
import type { CinemaActor, CinemaPart } from '../../../types/directorCinema';
import { generateText } from '../../ai/generateText';
import { completeCanvasDerivation, isCanvasDerivationFresh, registerCanvasDerivation, registerCanvasImport } from '../../canvasDerivationGuard';
import { isTauriEnv } from '../../fileService';
import { cinemaExample, compileCinemaPatch } from './blueprints';
import { buildCinemaPrompt, hasCinemaModel } from './generation';
import { readLibraryShape } from './library';
import { normalizeCinemaScene, readCinemaJson } from './schema';

export function modelActor(parts: CinemaPart[], name: string): CinemaActor {
  // A temporary container for the shared geometry compiler. Only its parts are stored.
  const scene = cinemaExample();
  scene.actors[0] = { ...scene.actors[0], id: 'model',
    name: name.replace(/[`<>/\\{}:\p{Cc}]/gu, ' ').trim().slice(0, 32) || '模型', parts };
  return normalizeCinemaScene(scene).actors[0];
}

export async function readShapeFile(file: File) {
  if (!/\.json$/i.test(file.name) || !file.size || file.size > MODEL_LIMITS.shape) throw new Error('程序造型文件无效');
  const parts = readLibraryShape(new TextDecoder('utf-8', { fatal: true }).decode(await file.arrayBuffer()));
  return modelActor(parts, file.name).parts;
}

type Redesign = {
  projectId: string; nodeId?: string; version?: CinemaModelVersion;
  parts: CinemaPart[]; partId?: string; name: string; instruction: string;
  model: string; provider: string; signal: AbortSignal;
};

export async function redesignModel({ projectId, nodeId, version, parts, partId, name, instruction,
  provider, model, signal }: Redesign) {
  if (!isTauriEnv() || !hasCinemaModel(model, provider) || !instruction.trim() || instruction.length > 2000
    || (version && version.kind !== 'shape')) throw new Error('造型修改参数无效');
  const scene = cinemaExample();
  scene.actors = [modelActor(parts, name)];
  const target = { actorId: scene.actors[0].id, ...(partId && { partId }) };
  // Literal text only. Neither a connected image nor an @ reference may be silently attached.
  const prompt = buildCinemaPrompt(instruction, { scene, target }).replaceAll('@', '＠');
  const original = useAppStore.getState();
  const node = nodeId && original.nodes.find((entry) => entry.id === nodeId && entry.data.type === 'ai-3d');
  const cancel = new AbortController();
  const onCancel = () => cancel.abort();
  const guard = nodeId ? registerCanvasDerivation(original, nodeId, { onCancel }) : registerCanvasImport(original, onCancel);
  function check() {
    const live = useAppStore.getState();
    signal.throwIfAborted();
    if (!guard || !isCanvasDerivationFresh(guard, live) || live.currentProjectId !== projectId || live.projectLoadStatus !== 'ready'
      || (nodeId && (!node || !live.nodes.some((n) => n.id === node.id && n.data === node.data)))
      || (version && !live.dramaAssets.cinemaModels?.some((m) => m.versions.includes(version)))) {
      throw new DOMException('画布已有变化，本次结果未写入', 'AbortError');
    }
  }
  try {
    check();
    const reply = await generateText({ prompt, model, provider, codexScope: { projectId },
      signal: AbortSignal.any([signal, cancel.signal]) });
    check();
    return compileCinemaPatch(scene, target, readCinemaJson(reply)).actors[0].parts;
  } finally { if (guard) completeCanvasDerivation(guard); }
}
