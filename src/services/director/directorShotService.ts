/** Shared host, asset contract and canvas write boundary for main-window shot editors. */
import type { BaseNodeData, DirectorProjectFileReference } from '../../types';
import { projectArchiveAssetSuffix } from '../../utils/projectArchivePaths';
import { generateId, useAppStore } from '../../store/useAppStore';
import { derivedNodePlacement } from '../../store/store.utils';
import { assertProjectFileReference, readVerifiedProjectFile, sha256Hex, writeImmutableProjectFile } from '../fs/projectFiles';
import type { MediaReference } from '../../types/aiTypes';
import { generateText } from '../ai/generateText';
import { isCodexTextRef } from '../ai/codexTextModel';
import { TextVideoInputError } from '../ai/textVideoInput';
import { buildNodeFileName, getAssetUrlFromPath, isTauriEnv, saveDataUrlToProjectData } from '../fileService';
import { registerCanvasDerivation, isCanvasDerivationFresh, completeCanvasDerivation } from '../canvasDerivationGuard';

type Runtime = 'ai-threejs' | 'ai-cinema';
const formats = {
  'ai-threejs': { folder: 'previs', title: '镜头预演', field: 'directorPrevisScene', asset: '预演场景' },
  'ai-cinema': { folder: 'cinema', title: '电影动画', field: 'directorCinemaScene', asset: '电影工程' },
} as const;

function editorHost(label: string) {
  const listeners = new Map<string, () => void>();
  return {
    subscribe(instanceId: string, onOpen: () => void): () => void {
      listeners.set(instanceId, onOpen);
      return () => { if (listeners.get(instanceId) === onOpen) listeners.delete(instanceId); };
    },
    openIfMounted(instanceId: string) {
      listeners.get(instanceId)?.();
    },
    open(instanceId: string) {
      const onOpen = listeners.get(instanceId);
      if (!onOpen) throw new Error(`请从主窗口的导演节点打开 AI ${label}`);
      onOpen();
    },
  };
}

export const cinemaHost = editorHost('电影动画');
export const previsHost = editorHost('镜头预演');

export function shotFiles(runtime: Runtime, maxBytes: number) {
  const { asset, folder } = formats[runtime];
  const path = (hash: string) => `director/${folder}/${hash}.json`;
  function reference(value: unknown): DirectorProjectFileReference {
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error(`${asset}引用无效`);
    const raw = value as Record<string, unknown>;
    if (raw.kind !== 'project-file' || Object.keys(raw).some((key) => !['kind', 'relativePath', 'sha256', 'bytes'].includes(key))) {
      throw new Error(`${asset}引用无效`);
    }
    const ref = assertProjectFileReference({ relativePath: raw.relativePath, sha256: raw.sha256, bytes: raw.bytes }, maxBytes);
    // Legacy exchanges restore <operation>/<fileId>/<name>, current archives retain the full path.
    const imported = runtime === 'ai-cinema' ? projectArchiveAssetSuffix(ref.relativePath)?.split('/') : undefined;
    const archived = imported && (imported.slice(1).join('/') === path(ref.sha256)
      || (imported.length === 3 && imported[2] === `${ref.sha256}.json`));
    if (ref.relativePath !== path(ref.sha256) && !archived) throw new Error(`${asset}引用与摘要不匹配`);
    return { kind: 'project-file', ...ref };
  }
  return {
    reference,
    async read(projectId: string, value: unknown) {
      const { kind: _kind, ...file } = reference(value);
      const bytes = await readVerifiedProjectFile({ projectId, reference: file, maxBytes });
      return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    },
    async write(projectId: string, scene: object): Promise<DirectorProjectFileReference> {
      const bytes = new TextEncoder().encode(JSON.stringify(scene));
      if (bytes.byteLength > maxBytes) throw new Error(`${asset}超过大小上限`);
      const sha256 = await sha256Hex(bytes);
      const file = { relativePath: path(sha256), sha256, bytes: bytes.byteLength };
      await writeImmutableProjectFile({ projectId, reference: file, data: bytes, maxBytes });
      return { kind: 'project-file', ...file };
    },
  };
}

export interface ShotContext {
  nodeId: string;
  projectId: string;
  data: BaseNodeData;
  signal: AbortSignal;
  assertFresh: () => void;
}

function abort(): never { throw new DOMException('操作已取消或场景发生变化', 'AbortError'); }

export async function withDirectorShot<T>(runtime: Runtime, nodeId: string, signal: AbortSignal | undefined,
  operation: (context: ShotContext) => Promise<T>): Promise<T> {
  const { field } = formats[runtime];
  signal?.throwIfAborted();
  const state = useAppStore.getState();
  const node = state.nodes.find((item) => item.id === nodeId && item.type === 'ai-director');
  if (!node || node.data.directorRuntimeKind !== runtime) abort();
  const controller = new AbortController();
  const guard = registerCanvasDerivation(state, nodeId, { onCancel: () => controller.abort() });
  if (!guard) abort();
  const cancel = () => controller.abort();
  signal?.addEventListener('abort', cancel, { once: true });
  const assertFresh = () => {
    controller.signal.throwIfAborted();
    const live = useAppStore.getState();
    const current = live.nodes.find((item) => item.id === nodeId && item.type === 'ai-director');
    if (!isCanvasDerivationFresh(guard, live) || !current
      || current.data.directorRuntimeKind !== runtime
      || current.data.directorInstanceId !== node.data.directorInstanceId
      || JSON.stringify(current.data[field]) !== JSON.stringify(node.data[field])) abort();
  };
  try {
    assertFresh();
    return await operation({ nodeId, projectId: guard.projectId, data: node.data, signal: controller.signal, assertFresh });
  } finally {
    signal?.removeEventListener('abort', cancel);
    completeCanvasDerivation(guard);
  }
}

export interface ShotTextInput {
  nodeId: string;
  description: string;
  model: string;
  provider: string;
  signal?: AbortSignal;
}

/** Capture only explicit references. The editor can check them again when a proposal is accepted. */
export function captureShotInputs(runtime: Runtime, options: ShotTextInput) {
  const initial = useAppStore.getState();
  const original = initial.nodes.find((node) => node.id === options.nodeId && node.type === 'ai-director');
  if (!original || original.data.directorRuntimeKind !== runtime) abort();
  const data = original.data, projectId = initial.currentProjectId, revision = initial.getCurrentRevision();
  const defaultModel = initial.projects.find((p) => p.id === projectId)?.settings?.defaultModels?.text;
  const drama = initial.dramaAssets;
  const { globalCharacters, globalProps, globalScenes } = initial;
  const mentionedIds = Array.from(options.description.matchAll(/@\{([^:}]+):[^}]*\}/g), (match) => match[1]);
  const sourceIds = new Set(mentionedIds.map((id) => id.split('/cell/')[0]));
  const videos = initial.nodes.filter((node) => mentionedIds.includes(node.id)
    && (node.type === 'source-video' || node.type === 'ai-video'));
  if (videos.length > 1) throw new TextVideoInputError(runtime === 'ai-cinema'
    ? '每次电影动画只支持引用一个视频节点' : '每次镜头预演只支持引用一个视频节点');
  const video = videos[0];
  const videoPath = typeof video?.data.filePath === 'string' ? video.data.filePath.trim() : undefined;
  const videoUrl = (typeof video?.data.videoUrl === 'string' ? video.data.videoUrl.trim() : '') || videoPath;
  if (video && !videoUrl) throw new TextVideoInputError('引用的视频节点没有可播放的视频');
  const videoReference: MediaReference | undefined = video && videoUrl ? {
    kind: 'video', url: videoUrl, filePath: videoPath, sourceUrl: video.data.sourceUrl,
    sourceNodeId: video.id, origin: 'prompt', role: 'reference',
  } : undefined;
  for (const id of [...sourceIds]) {
    const source = initial.nodes.find((node) => node.id === id);
    for (const row of source?.data.shotlistRows ?? []) if (row.frame) sourceIds.add(row.frame.nodeId);
  }
  const usesOwnOutput = sourceIds.delete(options.nodeId);
  const sources = [...sourceIds].map((id) => ({ id, data: initial.nodes.find((node) => node.id === id)?.data }));
  const usesDrama = options.description.includes('@drama{');
  const usesGlobal = options.description.includes('@drama{global/');
  const keys = runtime === 'ai-cinema'
    ? ['directorCinemaPrompt', 'directorCinemaModel', 'directorCinemaProvider'] as const
    : ['prompt', 'model', 'provider', 'directorPrevisPrompt', 'directorPrevisModel', 'directorPrevisProvider'] as const;

  const assertCurrent = () => {
    const live = useAppStore.getState();
    const current = live.nodes.find((node) => node.id === options.nodeId && node.type === 'ai-director')?.data;
    if (!current || live.currentProjectId !== projectId || current.directorRuntimeKind !== runtime
      || current.directorInstanceId !== data.directorInstanceId || keys.some((key) => current[key] !== data[key])) abort();
    if (runtime === 'ai-cinema' && (revision !== live.getCurrentRevision()
      || current.directorCinemaScene?.sha256 !== data.directorCinemaScene?.sha256
      || live.projects.find((p) => p.id === projectId)?.settings?.defaultModels?.text !== defaultModel)) abort();
    if (usesOwnOutput) {
      for (const key of ['imageUrl', 'thumbnailUrl', 'sourceUrl', 'filePath', 'videoUrl'] as const) {
        if (current[key] !== data[key]) abort();
      }
    }
    if (sources.some((source) => live.nodes.find((node) => node.id === source.id)?.data !== source.data)
      || (usesDrama && live.dramaAssets !== drama)
      || (usesGlobal && (live.globalCharacters !== globalCharacters || live.globalProps !== globalProps
        || live.globalScenes !== globalScenes))) abort();
  };
  const description = videoReference ? options.description.replace(/@\{([^:}]+):[^}]*\}/g,
    (mention: string, id: string) => id === videoReference.sourceNodeId ? '参考视频1' : mention) : options.description;
  async function requestText(prompt: string, { signal, assertFresh }: ShotContext) {
    const checkInputs = () => { assertFresh(); assertCurrent(); };
    checkInputs();
    // 导演台只发送显式选中的素材。Codex 借节点续聊，不能把未引用的连线媒体附在请求中。
    const request = { prompt, model: options.model, provider: options.provider, signal,
      ...(isCodexTextRef(options.model)
        ? { codexScope: { projectId, nodeId: options.nodeId } }
        : { nodeId: options.nodeId }) };
    const reply = videoReference ? await generateText(request, {
      reference: videoReference,
      assertCurrent: checkInputs,
      async prepareFrameFallback(mediaSignal) {
        const [{ prepareDirectorPrevisVideoFrames }, { prepareDirectorPrevisVideoAudio }] = await Promise.all([
          import('./directorPrevisVideoFrames'), import('./directorPrevisVideoAudio'),
        ]);
        const url = videoReference.filePath && isTauriEnv()
          ? await getAssetUrlFromPath(videoReference.filePath) : videoReference.url;
        checkInputs();
        const frames = await prepareDirectorPrevisVideoFrames(url, mediaSignal).catch((error: unknown) => {
          mediaSignal.throwIfAborted();
          throw new TextVideoInputError(runtime === 'ai-cinema' ? '无法读取参考视频画面，请重新选择可播放的视频节点'
          : '无法读取预演视频画面，请重新选择可播放的视频节点', { cause: error });
        });
        checkInputs();
        const audio = await prepareDirectorPrevisVideoAudio(url, frames.duration, mediaSignal);
        return { imageUrl: frames.imageUrl, context: `${frames.context}\n${audio}` };
      },
    }) : await generateText(request);
    checkInputs();
    return reply;
  }
  return { description, hasVideo: !!videoReference, assertCurrent, requestText };
}

export function saveShotOutput(runtime: Runtime, nodeId: string, kind: 'image' | 'video',
  render: (signal: AbortSignal) => Promise<string>, signal?: AbortSignal, expected?: DirectorProjectFileReference) {
  const { asset, folder, title, field } = formats[runtime];
  return withDirectorShot(runtime, nodeId, signal, async ({ projectId, data, signal: operationSignal, assertFresh }) => {
    if (!data[field]) throw new Error(`请先保存${asset}，再同步输出`);
    if (expected && expected.sha256 !== data[field]?.sha256) abort();
    const url = await render(operationSignal);
    assertFresh();
    if (!url.startsWith(kind === 'image' ? 'data:image/png;base64,' : 'data:video/mp4;base64,')) throw new Error(`${asset}输出格式无效`);
    const fileName = buildNodeFileName(data.label || title, kind === 'image' ? 'png' : 'mp4', folder);
    const saved = await saveDataUrlToProjectData(url, projectId, fileName, { throwOnError: true });
    assertFresh();
    if (!saved?.assetUrl || !saved.filePath) throw new Error(`${asset}输出未能保存，请检查项目存储`);
    const state = useAppStore.getState();
    const patch: Partial<BaseNodeData> = kind === 'image' ? {
      imageUrl: saved.assetUrl, thumbnailUrl: saved.assetUrl, filePath: saved.filePath,
      directorCaptureUrls: [...(data.directorCaptureUrls || []), saved.assetUrl].slice(-12),
      directorCaptureFilePaths: [...(data.directorCaptureFilePaths || []), saved.filePath].slice(-12),
    } : { videoUrl: saved.assetUrl, filePath: saved.filePath };
    state.updateNodeData(nodeId, { ...patch, status: 'success', directorStatus: 'ready', error: undefined });
    if (kind === 'video') {
      const node = state.nodes.find((item) => item.id === nodeId)!;
      // 导演节点的回填已经记录历史，新增视频共用这一次撤销。
      state.addNodeTransient({
        id: `node-${generateId()}`, type: 'ai-video',
        ...derivedNodePlacement({ ...node, data: { ...node.data, nodeWidth: node.data.nodeWidth || 320 } }),
        data: {
          label: `${node.data.label || title} ${runtime === 'ai-cinema' ? '电影成片' : '运镜参考视频'}`, type: 'ai-video', role: 'source', status: 'success',
          videoUrl: saved.assetUrl, filePath: saved.filePath, fileName, nodeWidth: 280, nodeHeight: 160,
        },
      });
    }
    state.incrementRevision();
  });
}
