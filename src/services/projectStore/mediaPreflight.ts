/** 媒体生成只需要一张画布的身份和本次指纹依赖。旧工程仍由原选择器读库。 */
import type { Edge, Node } from '@xyflow/react';
import type { AppState } from '../../store/useAppStore';
import type { BaseNodeData } from '../../types';
import type { CanvasContext, ProjectContent } from '../../types/project';
import type { NativeMediaTaskRecord } from '../indexedDb/nativeMediaTaskRepository';
import { readNativeProjectView } from '../nativeProjectNavigation';
import { projectStoreRead } from './client';
import type { FolderProjectOverview } from './folderProjectRepository';
import { ensureFolderRegistryLoaded, isFolderStoreEnabled, isRegisteredFolderProject } from './registryCache';
import type { ProjectMetaSnapshot } from './types';

export async function readFolderMediaSelection(owner: string, canvasId: string) {
  if (!isFolderStoreEnabled()) return;
  await ensureFolderRegistryLoaded();
  if (!isRegisteredFolderProject(owner)) return;
  const { project, meta, canvases, episodes } = await projectStoreRead<FolderProjectOverview>(owner, { op: 'projectOverview' });
  const canvas = canvases.find(row => row.id === canvasId);
  const episode = episodes.find(row => row.canvasId === canvasId) ?? null;
  if (!project || !Number.isSafeInteger(meta.changeRevision) || meta.changeRevision < 0
    || project.id !== owner || meta.projectId !== owner || !canvas || canvas.projectId !== owner
    || !Number.isSafeInteger(canvas.revision) || canvas.revision < 0
    || (project.kind === 'standalone' ? canvas.episodeId !== null || !!episode
      : project.kind !== 'series' || !episode || episode.id !== canvas.episodeId || episode.projectId !== owner)) {
    throw new Error('原媒体画布归属不可用');
  }
  return { project, canvas, episode, changeRevision: meta.changeRevision };
}

export async function readMediaPreflightSelection(owner: string, canvasId: string) {
  return await readFolderMediaSelection(owner, canvasId) ?? (await readNativeProjectView(owner, canvasId))?.selection;
}

type InputRows = { nodes: unknown[]; edges: unknown[]; revision: number; epoch: number };

const readAgain = Symbol('project-revision-advanced');

export async function readMediaInputBaseline(context: CanvasContext, node: Node<BaseNodeData>, state: AppState,
  scheme: NativeMediaTaskRecord['fingerprintScheme'], assertCurrent: () => void, expectedRevision?: number) {
  // 并发任务登记回执也会推进项目版本。只在持有原画布保存基线时重新读完整依赖，不重试写入和生成。
  for (let attempt = 0; attempt < 3; attempt++) {
    assertCurrent();
    const snapshot = await readMediaInputSnapshot(context, node, state, scheme, assertCurrent, expectedRevision);
    if (snapshot !== readAgain) return snapshot;
  }
  throw new Error('保存的画布身份已变化，未提交请求');
}

async function readMediaInputSnapshot(context: CanvasContext, node: Node<BaseNodeData>, state: AppState,
  scheme: NativeMediaTaskRecord['fingerprintScheme'], assertCurrent: () => void, expectedRevision?: number) {
  const { projectId: owner, canvasId } = context;
  const selection = await readFolderMediaSelection(owner, canvasId);
  if (!selection) return readNativeProjectView(owner, canvasId);
  assertCurrent();
  const { project, canvas, changeRevision } = selection;
  const changed = () => new Error('保存的画布身份已变化，未提交请求');
  if (project.epoch !== context.projectEpoch || canvas.epoch !== context.canvasEpoch
    || canvas.episodeId !== context.episodeId || expectedRevision !== undefined && canvas.revision !== expectedRevision) throw changed();

  const { nativeMediaInputNodeIds } = await import('../ai/nativeMedia/nativeMediaInput');
  const nodes = new Map<string, Node<BaseNodeData>>();
  const requested = new Set([node.id]);
  let edges: Edge[] = [];
  // 第一批按当前输入预取。随后从持久记录重新枚举，不能让旧提示词中的引用被当成缺失。
  const readBatch = async (ids: Set<string>, first: boolean) => {
    const pending = [...ids].filter(id => !requested.has(id));
    for (let start = 0; first || start < pending.length; start += 512) {
      const nodeIds = pending.slice(start, start + 512);
      for (const id of nodeIds) requested.add(id);
      assertCurrent();
      const part = await projectStoreRead<InputRows | null>(owner, { op: 'mediaCanvasInputs', canvasId, nodeId: node.id,
        nodeIds, includeIncoming: first && scheme !== 'media-input-v2' });
      assertCurrent();
      if (!part || part.revision !== canvas.revision || part.epoch !== canvas.epoch
        || !Array.isArray(part.nodes) || !Array.isArray(part.edges)) throw changed();
      if (first) {
        edges = part.edges as Edge[];
        if (edges.some(edge => edge?.target !== node.id || typeof edge.source !== 'string')) throw changed();
        for (const edge of edges) requested.add(edge.source);
      }
      for (const row of part.nodes as Node<BaseNodeData>[]) {
        if (!row || !requested.has(row.id) || !row.data) throw changed();
        nodes.set(row.id, row);
      }
      first = false;
    }
    return pending.length;
  };
  await readBatch(nativeMediaInputNodeIds(node, state, scheme), true);
  const saved = nodes.get(node.id);
  if (!saved) throw new Error('保存的节点或参考素材与当前输入不一致，未提交请求');
  while (await readBatch(nativeMediaInputNodeIds(saved, { ...state, nodes: [...nodes.values()], edges }, scheme), false)) {
    // 仅脚本插图、分镜行等间接引用需要继续补读，查过而不存在的 ID 不会再次请求。
  }
  const inputs = [...nodes.values()];
  assertCurrent();
  const content = inputs.some(item => item.data.videoReferences?.length)
    ? await projectStoreRead<ProjectContent | null>(owner, { op: 'projectContent' }) : { projectId: owner, dramaAssets: undefined };
  assertCurrent();
  const latest = await projectStoreRead<ProjectMetaSnapshot>(owner, { op: 'meta' });
  if (!content || content.projectId !== owner || latest.projectId !== owner || latest.epoch !== context.projectEpoch) throw changed();
  if (latest.changeRevision !== changeRevision) {
    if (expectedRevision !== undefined && Number.isSafeInteger(latest.changeRevision) && latest.changeRevision > changeRevision) return readAgain;
    throw changed();
  }
  return { selection: { ...selection, canvas: { ...canvas, nodes: inputs, edges, groups: [] } }, content };
}
