/** 独立剪辑窗口只请求当前工程的快照、保存与会话检查。项目库始终由主窗口访问。 */
import type { VideoEditorProjectImageSource, VideoEditorProjectRecord } from '../types/videoEditor';
import { prepareNativeVideoEditorRecord, restoreNativeVideoEditorRecord } from './nativeVideoEditorMedia';
import { validateNativeVideoEditorRecord } from './videoEditorRecordValidation';
import {
  isVideoEditorWindowBindingCurrent, readVideoEditorWindowBinding, requestVideoEditorProject,
  type VideoEditorWindowBinding,
} from './videoEditorWindowService';

function collectProjectImages(nodes: unknown): VideoEditorProjectImageSource[] {
  if (!Array.isArray(nodes)) return [];
  const images: VideoEditorProjectImageSource[] = [];
  for (const candidate of nodes) {
    if (!candidate || typeof candidate !== 'object') continue;
    const node = candidate as Record<string, unknown>;
    const data = node.data;
    if (!data || typeof data !== 'object') continue;
    const nodeData = data as Record<string, unknown>;
    if (nodeData.type !== 'ai-image') continue;
    const sourceUrl = [nodeData.imageUrl, nodeData.thumbnailUrl, nodeData.output]
      .find((value): value is string => typeof value === 'string' && value.trim().length > 0);
    if (!sourceUrl) continue;
    images.push({
      nodeId: typeof node.id === 'string' ? node.id : `image-${images.length + 1}`,
      label: typeof nodeData.label === 'string' && nodeData.label.trim()
        ? nodeData.label.trim()
        : `图片 ${images.length + 1}`,
      sourceUrl,
      filePath: typeof nodeData.filePath === 'string' ? nodeData.filePath : undefined,
      assetId: typeof nodeData.assetId === 'string' ? nodeData.assetId : undefined,
    });
  }
  return images;
}

interface EditorSnapshot {
  record: VideoEditorProjectRecord;
  version: string;
  subroots: string[];
}

// 键是主窗口自己签发的对象。请求不能指定原始快照、项目根或用于比较的版本正文。
const originals = new WeakMap<VideoEditorWindowBinding, EditorSnapshot>();

export async function serveVideoEditorProject(instanceId: string, binding: VideoEditorWindowBinding,
  payload: Record<string, unknown>): Promise<Record<string, unknown>> {
  const { expectedContext: context, sessionId } = binding;
  const check = () => {
    if (context.modelGeneration !== 1 || !isVideoEditorWindowBindingCurrent(instanceId, binding)) {
      throw new Error('剪辑窗口原会话已撤销');
    }
  };
  check();
  const { assertNativeVideoEditorContext, readNativeVideoEditorProject, writeNativeVideoEditorProject } =
    await import('./indexedDb/nativeVideoEditorRepository');
  check();
  if (payload.op === 'assert') {
    await assertNativeVideoEditorContext(context, {}, sessionId);
    check();
    return {};
  }
  if (payload.op === 'load') {
    const record = await readNativeVideoEditorProject(instanceId, context, {}, sessionId);
    check();
    if (!record || record.id !== instanceId) throw new Error('未找到该节点的剪辑工程');
    const { readNativeOutputHistoryTarget } = await import('./indexedDb/nativeProjectRepository');
    const target = await readNativeOutputHistoryTarget(context.canvasId);
    check();
    if (!target || target.project.id !== context.projectId || target.project.epoch !== context.projectEpoch
      || target.canvas.id !== context.canvasId || target.canvas.epoch !== context.canvasEpoch
      || target.canvas.episodeId !== context.episodeId) throw new Error('剪辑原画布身份已变化');
    const subroots = target.project.storageBindings.map((item) => item.rootRef)
      .filter((ref) => ref !== target.project.storageRootRef);
    const restored = await restoreNativeVideoEditorRecord(record, async () => { check(); });
    const { useAppStore } = await import('../store/useAppStore');
    await assertNativeVideoEditorContext(context, {}, sessionId);
    check();
    const version = crypto.randomUUID();
    originals.set(binding, { record, version, subroots });
    return { record: restored, version, subroots, images: collectProjectImages(useAppStore.getState().nodes) };
  }
  const original = originals.get(binding);
  if (payload.op !== 'save' || !original || payload.version !== original.version) throw new Error('剪辑工程已变化');
  const next = payload.record as VideoEditorProjectRecord;
  validateNativeVideoEditorRecord(next, context.canvasId);
  if (next.id !== instanceId || next.nodeId !== original.record.nodeId
    || next.automationRevision !== original.record.automationRevision
    || next.tracks.some((track) => track.clips.some((clip) => clip.storageRootRef && !original.subroots.includes(clip.storageRootRef)))) {
    throw new Error('剪辑工程归属已变化');
  }
  // 子窗口已在其受限素材目录中完成文件处理。主窗只提交轨道数据，绝不按消息里的路径读取或复制文件。
  const record = { ...original.record, tracks: next.tracks, updatedAt: next.updatedAt };
  check();
  await writeNativeVideoEditorProject(record, context, { expected: original.record }, {}, sessionId);
  check();
  const version = crypto.randomUUID();
  originals.set(binding, { ...original, record, version });
  return { version };
}

function windowInstance(canvasId: string) {
  const binding = readVideoEditorWindowBinding();
  const instanceId = new URLSearchParams(window.location.search).get('instanceId');
  if (binding?.expectedContext.modelGeneration !== 1 || binding.expectedContext.canvasId !== canvasId
    || !instanceId?.startsWith(canvasId + '::')) throw new Error('剪辑窗口上下文无效');
  return instanceId;
}

export async function assertWindowProjectCurrent(canvasId: string): Promise<void> {
  await requestVideoEditorProject(windowInstance(canvasId), { op: 'assert' });
}

let loaded: { instanceId: string; version: string; subroots: string[]; saveTail: Promise<void> } | undefined;

export async function loadWindowProject(canvasId: string) {
  const instanceId = windowInstance(canvasId);
  const reply = await requestVideoEditorProject(instanceId, { op: 'load' });
  const record = reply.record as VideoEditorProjectRecord;
  if (record?.id !== instanceId || record.projectId !== canvasId || typeof reply.version !== 'string'
    || !Array.isArray(reply.images) || !Array.isArray(reply.subroots)) throw new Error('剪辑工程回执无效');
  loaded = { instanceId, version: reply.version, subroots: reply.subroots, saveTail: Promise.resolve() };
  return { record, images: reply.images as VideoEditorProjectImageSource[] };
}

export async function persistWindowProject(record: VideoEditorProjectRecord): Promise<void> {
  const session = loaded;
  if (!session) throw new Error('剪辑工程归属已变化');
  let captured: VideoEditorProjectRecord | undefined;
  let captureError: unknown;
  try {
    if (record.id !== session.instanceId || record.id !== windowInstance(record.projectId)) throw new Error('剪辑工程归属已变化');
    captured = structuredClone(record);
  } catch (reason) { captureError = reason; }
  // 新快照可以接替失败的一笔。保留尾项本身的结果，关窗时必须区分成功与失败。
  const work = session.saveTail.catch(() => undefined).then(async () => {
    const fixed = captured;
    if (!fixed) throw captureError;
    // 同一批同步启动的片段共享一个检查，跨过异步边界后的素材操作仍重新验证租约。
    let checking: Promise<void> | undefined;
    const guard = async () => {
      if (session !== loaded) throw new Error('剪辑窗口原会话已撤销');
      if (!checking) {
        checking = assertWindowProjectCurrent(fixed.projectId);
        queueMicrotask(() => { checking = undefined; });
      }
      await checking;
    };
    const prepared = await prepareNativeVideoEditorRecord(fixed, guard, session.subroots);
    validateNativeVideoEditorRecord(prepared, fixed.projectId);
    const reply = await requestVideoEditorProject(fixed.id, { op: 'save', record: prepared, version: session.version });
    if (typeof reply.version !== 'string') throw new Error('剪辑工程回执无效');
    session.version = reply.version;
  });
  session.saveTail = work;
  await work;
}

/** 只允许本次载入的工程关闭。等待期间若又有编辑，先检查更新后的最后一份完整快照。 */
export function createWindowProjectCloser(destroy: () => Promise<void>) {
  const session = loaded;
  let closing = false;
  let closed = false;
  let warned: Promise<void> | undefined;
  return async () => {
    if (!session || session !== loaded || closing || closed) return;
    closing = true;
    try {
      while (session === loaded) {
        const last = session.saveTail;
        try { await last; }
        catch (cause) {
          if (session.saveTail !== last || session !== loaded) continue;
          if (warned !== last) {
            warned = last;
            throw new Error('剪辑工程保存失败，修改已保留在当前窗口。再次关闭可选择放弃未保存的修改。', { cause });
          }
          if (!await window.confirm('剪辑工程保存失败。确定放弃未保存的修改并关闭窗口吗？')) return;
        }
        if (session.saveTail !== last || session !== loaded) continue;
        await destroy();
        closed = true;
        return;
      }
    } finally { closing = false; }
  };
}
