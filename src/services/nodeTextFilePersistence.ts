/**
 * nodeTextFilePersistence — 为尚未落盘的节点文本补齐项目文件。
 */
import type { AppState } from '../store/useAppStore';
import type { BaseNodeData } from '../types';
import { buildNodeFileName, copyFileToProjectData, readBinaryFile, saveBinaryToProjectData } from './fileService';
import type { ProjectFileStaging } from './fs/projectFileStaging';
import { getNativeProjectOwner, isTauriEnv, joinPath } from './fs/core';
import { getRelativeAssetPath } from './fs/assetIndex';
import { trashPathKey } from './fs/undoTrashJournal';

const TEXT_DOCUMENT_TYPES = new Set(['ai-text', 'source-text', 'ai-markdown']);
const deferredTextFiles = new WeakMap<BaseNodeData, string>();

/** 仅推迟指定节点的这一版正文。手工编辑产生新数据后，仍按正常流程保存。 */
export function deferMissingNodeTextFile(nodeId: string, data: BaseNodeData): (() => void) | undefined {
  if (!isTauriEnv() || data.filePath || !data.output) return;
  deferredTextFiles.set(data, nodeId);
  return () => {
    if (deferredTextFiles.get(data) === nodeId) deferredTextFiles.delete(data);
  };
}

/** 文件型文本先按原字节绑定，再解码给节点。UTF-8 解码会去掉 BOM，不能拿正文重建原件。 */
export async function stageNativeTextSource(projectId: string, source: string | File, staging: ProjectFileStaging,
  assertCurrent: () => void) {
  assertCurrent();
  const options = { staging, assertCurrent, throwOnError: true, reuseExistingProjectFile: true, deduplicateByContent: true };
  const saved = typeof source === 'string'
    ? await copyFileToProjectData(source, projectId, options)
    : await saveBinaryToProjectData(new Uint8Array(await source.arrayBuffer()), projectId, source.name, options);
  if (!saved) throw new Error('无法读取文件');
  assertCurrent();
  const filePath = saved.filePath;
  const fileName = filePath.split(/[\\/]/).at(-1)!;
  const output = new TextDecoder().decode(await readBinaryFile(filePath));
  assertCurrent();
  return { filePath, fileName, output };
}

/** 只在当前作品有权写入的根内判定独占。跨集不得仅凭相同的节点 ID 排除引用。 */
export async function nativeTextFileShared(canvasId: string, nodeId: string, filePath: string,
  getState: () => Pick<AppState, 'currentProjectId' | 'nodes' | 'history' | 'clipboard'>, signal?: AbortSignal): Promise<boolean> {
  const owner = getNativeProjectOwner(canvasId);
  if (!owner) return false;
  const [{ readNativeProject }, { createNativeMediaDisplayResolver }] = await Promise.all([
    import('./indexedDb/nativeProjectRepository'), import('./ai/nativeMedia/nativeMediaDisplay'),
  ]);
  const project = await readNativeProject(owner, { signal });
  const canvas = project?.canvases.find((item) => item.id === canvasId && item.projectId === owner);
  const target = getState().nodes.find((item) => item.id === nodeId);
  if (!project || !canvas || !target || project.project.id !== owner) throw new Error('无法确认文档所属画布');
  const declared = target.data.storageRootRef ?? project.project.storageRootRef;
  if (typeof declared !== 'string') throw new Error('无法确认文档所属目录');
  const display = createNativeMediaDisplayResolver(project.project);
  let rootRef = declared;
  let directory = await display.directory(rootRef);
  let relative = getRelativeAssetPath(filePath, directory);
  // 首次项目保存前只有本机路径，须先解析已登记子根，才能识别其他分集的相对引用。
  if (rootRef === project.project.storageRootRef && relative && /^roots\//i.test(relative)) {
    rootRef = relative.split('/')[1].toLowerCase();
    directory = await display.directory(rootRef);
    relative = getRelativeAssetPath(filePath, directory);
  }
  const live = getState();
  signal?.throwIfAborted();
  if (!relative || relative.split('/').some((part) => !part || part === '..' || part === '.')
    || live.currentProjectId !== canvasId || getNativeProjectOwner(canvasId) !== owner
    || live.nodes.find((item) => item.id === nodeId)?.data.filePath !== target.data.filePath) {
    throw new Error('无法确认文档所属目录');
  }
  const key = trashPathKey(filePath);
  const references = (value: unknown, currentCanvas: boolean, defaultRoot: string) => {
    const node = value as { id?: string; data?: { filePath?: string; relativePath?: string; storageRootRef?: string; assetId?: string } };
    if (!node?.data || currentCanvas && node.id === nodeId) return false;
    const data = node.data;
    if (data.filePath && trashPathKey(data.filePath) === key) return true;
    if ((data.storageRootRef ?? defaultRoot) !== rootRef) return false;
    return !!(target.data.assetId && target.data.assetId === data.assetId
      || data.relativePath && trashPathKey(joinPath(directory, data.relativePath)) === key);
  };
  return live.nodes.some((node) => references(node, true, canvas.storageRootRef))
    || live.history?.some((entry) => entry.nodes.some((node) => references(node, true, canvas.storageRootRef)))
    || !!(live.clipboard?.projectId && getNativeProjectOwner(live.clipboard.projectId) === owner
      && live.clipboard.nodes.some((node) => references(node, false, canvas.storageRootRef)))
    || project.canvases.some((other) => other.nodes.some((node) => references(node, other.id === canvasId, other.storageRootRef)));
}

/** 补齐历史或外部创建的纯正文节点；已有文件不覆盖，MCP 更新另走摘要校验。 */
export async function persistMissingNodeTextFiles(
  getState: () => Pick<AppState, 'currentProjectId' | 'nodes' | 'updateNodeDataTransient'>,
  isCurrent: () => boolean,
): Promise<boolean> {
  if (!isTauriEnv()) return true;
  const initial = getState();
  const projectId = initial.currentProjectId;
  if (!projectId || !isCurrent()) return false;
  for (const source of initial.nodes) {
    const data = source.data;
    if (!TEXT_DOCUMENT_TYPES.has(data.type) || data.filePath || data.status === 'loading' || deferredTextFiles.get(data) === source.id
      || typeof data.output !== 'string' || !data.output.length) continue;
    const content = data.output;
    const fresh = () => {
      const state = getState();
      const node = state.nodes.find((candidate) => candidate.id === source.id);
      return isCurrent() && state.currentProjectId === projectId && node?.data.type === data.type
        && !node.data.filePath && node.data.output === content && node.data.status !== 'loading'
        && deferredTextFiles.get(node.data) !== source.id;
    };
    if (!fresh()) return false;
    const extension = data.type === 'ai-markdown' ? '.md' : '.txt';
    const fileName = buildNodeFileName(data.fileName || data.label, extension, `text-${source.id}`);
    const saved = await saveBinaryToProjectData(new TextEncoder().encode(content), projectId, fileName,
      { throwOnError: true, deduplicateByContent: !!getNativeProjectOwner(projectId) });
    if (!saved) throw new Error('文本文件保存失败，节点正文已保留');
    if (!fresh()) return false;
    getState().updateNodeDataTransient(source.id, {
      filePath: saved.filePath,
      fileName: saved.filePath.split(/[/\\]/).pop() || fileName,
      assetId: undefined,
      relativePath: undefined,
    });
  }
  return isCurrent() && getState().currentProjectId === projectId;
}
