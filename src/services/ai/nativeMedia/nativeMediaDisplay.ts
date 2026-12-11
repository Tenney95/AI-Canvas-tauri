/** 只把原项目内经 SHA 核验的不可变媒体文件投影为本机展示地址，不取得写入或生成权限。 */
import { invoke } from '@tauri-apps/api/core';
import { exists, lstat, readDir } from '@tauri-apps/plugin-fs';
import type { Node } from '@xyflow/react';
import type { BaseNodeData } from '../../../types';
import type { ProjectRecord } from '../../../types/project';
import { getAssetUrlFromPath, getNativeProjectOwner, getProjectDataDir, joinPath, stripVerbatimPrefix } from '../../fs/core';
import { isNativeMediaContentPath, isNativeNamedImagePath, isNativeNamedMediaResult, isNativePlacedImagePath, readNativeRootMediaProof } from './nativeMediaContentPath';
import type { NativeMediaLocalResult } from '../../../types/media';
import { isNativeClipboardImageArtifact, listNamedImagePlacements } from '../../indexedDb/mediaRelocations';
import { isArchiveChatMediaPath } from '../../projectTransfer/projectArchiveChatMedia';
import { isTauriAssetUrl, localMediaUrlToPath } from '../../../utils/mediaUrl';

export { nativeMediaContentDigest } from './nativeMediaContentPath';

type DisplayProject = Pick<ProjectRecord, 'id' | 'storageRootRef' | 'storageBindings'>;
export interface NativeMediaDisplayFile { relativePath: string; sha256: string; artifactId?: string; bytes?: number; storage?: NativeMediaLocalResult['storage'] }
export interface NativeMediaDisplay { relativePath: string; filePath: string; url: string }
type SizedMediaFile = NativeMediaDisplayFile & { bytes: number };
type InspectedMediaFile = Pick<SizedMediaFile, 'bytes' | 'sha256'> & { path: string };
export type NativeMediaDisplayResolver = ((rootRef: string, file: NativeMediaDisplayFile) => Promise<NativeMediaDisplay>)
  & {
    directory: (rootRef: string) => Promise<string>;
    archive: (rootRef: string, file: SizedMediaFile) => Promise<NativeMediaDisplay>;
    rootImage: (rootRef: string, file: SizedMediaFile) => Promise<NativeMediaDisplay>;
  };
const rootId = /^r2-[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
export const isNativeMediaResultArtifact = (value: unknown): boolean => typeof value === 'string'
  && /^native-media-[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}(?:-[1-9][0-9]{0,2})?$/.test(value);

function samePath(left: string, right: string): boolean {
  const normalize = (value: string) => {
    const path = stripVerbatimPrefix(value).replace(/\\/g, '/').replace(/\/+$/, '');
    return /^(?:[a-z]:\/|\/\/)/i.test(path) ? path.toLowerCase() : path;
  };
  return normalize(left) === normalize(right);
}

export function isNativePlacedImageArtifact(value: unknown): value is string {
  return isNativeClipboardImageArtifact(value) || isNativeMediaResultArtifact(value);
}

export function inspectFiles(directory: string, paths: string[]): Promise<InspectedMediaFile[]> {
  return invoke('inspect_project_archive_assets', { assetsDir: directory, selectedPaths: paths });
}

function matchesMediaFile(actual: InspectedMediaFile, expected: NativeMediaDisplayFile): boolean {
  return actual.sha256 === expected.sha256 && Number.isSafeInteger(actual.bytes) && actual.bytes > 0
    && (expected.bytes === undefined || actual.bytes === expected.bytes);
}

async function displayFile(directory: string, relativePath: string): Promise<NativeMediaDisplay> {
  const filePath = joinPath(directory, relativePath), url = await getAssetUrlFromPath(filePath);
  const decoded = localMediaUrlToPath(url);
  if (!isTauriAssetUrl(url) || !decoded || !samePath(decoded, filePath)) throw new Error('原媒体本机展示地址不可用');
  return { relativePath, filePath, url };
}

/** 缓存只存活于一次加载/交付；不同作品、根或下一次操作必须重新读取字节证据。 */
export function createNativeMediaDisplayResolver(project: DisplayProject): NativeMediaDisplayResolver {
  const roots = new Map<string, Promise<string>>(), files = new Map<string, Promise<NativeMediaDisplay>>();
  const root = (rootRef: string) => {
    if (!rootId.test(rootRef) || !project.storageBindings.some((binding) => binding.rootRef === rootRef)) throw new Error('原媒体展示根不属于该项目');
    let pending = roots.get(rootRef);
    if (!pending) {
      pending = (async () => {
        const directory = rootRef === project.storageRootRef ? await getProjectDataDir(project.id)
          : await invoke<string>('resolve_native_project_media_subroot', { projectId: project.id, rootRef, create: false });
        if (typeof directory !== 'string' || !directory) throw new Error('原媒体展示根不可用');
        return directory;
      })();
      roots.set(rootRef, pending);
    }
    return pending;
  };
  const verified = (rootRef: string, file: NativeMediaDisplayFile): Promise<NativeMediaDisplay> => {
    if (file.bytes !== undefined && (!Number.isSafeInteger(file.bytes) || file.bytes <= 0)) return Promise.reject(new Error('原媒体展示缺少受控内容身份'));
    const key = JSON.stringify([rootRef, file.relativePath, file.sha256, file.bytes]);
    let pending = files.get(key);
    if (!pending) {
      pending = (async () => {
        const directory = await root(rootRef);
        const rows = await inspectFiles(directory, [file.relativePath]);
        if (rows.length !== 1 || rows[0].path !== file.relativePath || !matchesMediaFile(rows[0], file)) {
          throw new Error('原媒体展示文件缺失或摘要已变化');
        }
        return displayFile(directory, file.relativePath);
      })();
      files.set(key, pending);
    }
    return pending;
  };
  const invalid = () => Promise.reject<NativeMediaDisplay>(new Error('原媒体展示缺少受控内容身份'));
  const resolve = (rootRef: string, file: NativeMediaDisplayFile) => file.storage === 'project-root-image-v1' && file.bytes !== undefined
    ? rootImage(rootRef, { ...file, bytes: file.bytes })
    : file.storage !== undefined
      ? rootRef === project.storageRootRef && isNativeNamedMediaResult(file) ? verified(rootRef, file) : invalid()
      : isNativeMediaContentPath(file.relativePath, file.sha256) ? verified(rootRef, file) : invalid();
  let rootImageNames: Promise<Set<string>> | undefined;
  let rootImageSizes: Promise<Array<{ path: string; bytes: number }>> | undefined;
  const renamedImages = new Map<string, Promise<NativeMediaDisplay>>();
  const rootImage = (rootRef: string, file: SizedMediaFile): Promise<NativeMediaDisplay> => {
    if (rootRef !== project.storageRootRef || !isNativePlacedImagePath(file.relativePath)
      || !/^[a-f0-9]{64}$/.test(file.sha256) || !Number.isSafeInteger(file.bytes) || file.bytes <= 0) return invalid();
    const key = JSON.stringify([file.relativePath, file.bytes, file.sha256, file.artifactId]);
    let pending = renamedImages.get(key);
    if (!pending) {
      pending = resolveRootImage(rootRef, file);
      renamedImages.set(key, pending);
    }
    return pending;
  };
  const resolveRootImage = async (rootRef: string, file: SizedMediaFile): Promise<NativeMediaDisplay> => {
    const directory = await root(rootRef);
    if (/^(?:[a-z]:\/|\/\/)/i.test(stripVerbatimPrefix(directory).replace(/\\/g, '/'))) {
      const key = (path: string) => path.normalize('NFC').toLowerCase();
      const entries = (await listNamedImagePlacements(project.id)).filter((row) =>
        (file.artifactId ? row.artifactId === file.artifactId : !isNativeClipboardImageArtifact(row.artifactId)) && row.rootRef === rootRef
        && row.sha256 === file.sha256 && row.bytes === file.bytes
        && row.paths.some((candidate) => key(candidate) === key(file.relativePath)));
      if (entries.length) {
        if (entries.length !== 1) throw new Error('Generated image has ambiguous locations');
        const candidates = entries[0].paths;
        const placements = await inspectFiles(directory, candidates);
        const matches = placements.filter((row) => candidates.includes(row.path) && matchesMediaFile(row, file));
        if (matches.length !== 1) throw new Error('Generated image placement is inconsistent');
        return displayFile(directory, matches[0].path);
      }
    }
    // An imported archive has no local placement journal. It can display
    // the exact relocated archive bytes, but cannot move under this ID until
    // there is actual local clipboard provenance (never adopt from labels).
    if (isNativeClipboardImageArtifact(file.artifactId)) return verified(rootRef, file);
    if (!isNativeNamedImagePath(file.relativePath)) return verified(rootRef, file);
    const imageNames = () => rootImageNames ??= readDir(directory).then((entries) => new Set(entries
      .filter((entry) => entry.isFile && !entry.isSymlink && isNativeNamedImagePath(entry.name)).map((entry) => entry.name)));
    const rows = await inspectFiles(directory, [file.relativePath]);
    if (rows.length) {
      if (rows.length !== 1 || rows[0].path !== file.relativePath || !matchesMediaFile(rows[0], file)) {
        throw new Error('项目根目录原图摘要已变化');
      }
      // Windows 按旧大小写仍能打开文件。使用目录项的真实拼写同步文件名。
      if (/^(?:[a-z]:\/|\/\/)/i.test(stripVerbatimPrefix(directory).replace(/\\/g, '/'))) {
        const names = await imageNames().catch(() => undefined);
        if (names && !names.has(file.relativePath)) {
          const sameName = [...names].filter((name) => name.toLowerCase() === file.relativePath.toLowerCase());
          if (sameName.length === 1) return verified(rootRef, { ...file, relativePath: sameName[0] });
        }
      }
      return displayFile(directory, file.relativePath);
    }
    rootImageSizes ??= (async () => {
      const names = [...await imageNames()];
      const candidates: Array<{ path: string; bytes: number }> = [];
      for (let offset = 0; offset < names.length; offset += 24) {
        const batch = await Promise.all(names.slice(offset, offset + 24).map(async (path) => {
          const info = await lstat(joinPath(directory, path));
          return info.isFile && !info.isSymlink ? { path, bytes: info.size } : undefined;
        }));
        for (const candidate of batch) if (candidate) candidates.push(candidate);
      }
      return candidates;
    })();
    const paths = new Set((await rootImageSizes).filter((item) => item.bytes === file.bytes).map((item) => item.path));
    const matches = paths.size ? (await inspectFiles(directory, [...paths])).filter((row) =>
      paths.has(row.path) && matchesMediaFile(row, file)) : [];
    if (matches.length !== 1 || await exists(joinPath(directory, file.relativePath))) {
      throw new Error('项目根目录原图缺失或无法唯一确认改名');
    }
    return displayFile(directory, matches[0].path);
  };
  return Object.assign(resolve, { directory: root,
    rootImage,
    archive: (rootRef: string, file: SizedMediaFile) => /^[a-f0-9]{64}$/.test(file.sha256)
      && isArchiveChatMediaPath(file.relativePath, file.sha256) ? verified(rootRef, file) : invalid() });
}

export function nativeRootImageRenamePatch(data: BaseNodeData, media: NativeMediaDisplay): Partial<BaseNodeData> {
  const { relativePath, filePath, url } = media;
  // 显式保留已核验的证明，Store 替换普通媒体时会自动清除上一次产物的证明。
  const patch: Partial<BaseNodeData> = { relativePath, filePath, imageUrl: url, output: url, sourceUrl: url, thumbnailUrl: url,
    nativeRootImage: data.nativeRootImage, __nativeUnavailableMediaFields: undefined };
  const oldName = data.relativePath;
  if (!oldName || oldName === relativePath) return patch;
  const withoutExtension = (name: string) => name.replace(/\.[^.]+$/, '');
  const basename = (path: string) => path.split('/').at(-1)!;
  const before = basename(oldName), after = basename(relativePath);
  const renamedLabel = (label: string) => label === before || label === oldName ? after
    : label === withoutExtension(before) || label === withoutExtension(oldName) ? withoutExtension(after) : label;
  return { ...patch, fileName: after, label: renamedLabel(data.label),
    ...(data.displayLabel ? { displayLabel: renamedLabel(data.displayLabel) } : {}) };
}

export async function resolveRenamedNativeCanvasImages(canvasId: string, nodes: readonly Node<BaseNodeData>[]):
  Promise<Array<{ id: string; before: BaseNodeData; media: NativeMediaDisplay }>> {
  const owner = getNativeProjectOwner(canvasId);
  if (!owner) return [];
  const { readNativeProjectSelection } = await import('../../indexedDb/nativeProjectRepository');
  const selection = await readNativeProjectSelection(owner, canvasId);
  if (!selection?.canvas || selection.canvas.id !== canvasId || selection.project.id !== owner) return [];
  const display = createNativeMediaDisplayResolver(selection.project);
  const directory = await display.directory(selection.project.storageRootRef);
  const currentNames = new Set((await readDir(directory)).map((entry) => entry.name));
  const changes: Array<{ id: string; before: BaseNodeData; media: NativeMediaDisplay }> = [];
  for (const { id, data: before } of nodes) {
    const relativePath = before.relativePath;
    if (!isNativePlacedImagePath(relativePath) || before.filePath && before.imageUrl && currentNames.has(relativePath)) continue;
    const proof = readNativeRootMediaProof(before.nativeRootImage);
    if (!proof || !isNativePlacedImageArtifact(before.artifactId)) continue;
    const rootRef = typeof before.storageRootRef === 'string' ? before.storageRootRef : selection.canvas.storageRootRef;
    const media = await display.rootImage(rootRef, { relativePath, artifactId: before.artifactId, ...proof }).catch(() => undefined);
    if (media && (media.relativePath !== relativePath || !before.filePath || !before.imageUrl)) changes.push({ id, before, media });
  }
  return changes;
}
