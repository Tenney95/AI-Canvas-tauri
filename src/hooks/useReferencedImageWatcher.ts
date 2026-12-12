/**
 * 监听画布节点引用的本地图像文件。
 * 监听父目录而不是单个文件，以兼容 Photoshop 等工具通过临时文件替换原文件的保存方式。
 */
import { useCallback, useEffect, useState } from 'react';
import type { Node } from '@xyflow/react';
import { useAppStore } from '../store/useAppStore';
import { getNativeProjectOwner, getProjectDataDir, watchFilePaths, type FileWatchEvent } from '../services/fileService';
import { isNativePlacedImagePath } from '../services/ai/nativeMedia/nativeMediaContentPath';
import { nativeRootImageRenamePatch, resolveRenamedNativeCanvasImages } from '../services/ai/nativeMedia/nativeMediaDisplay';
import type { BaseNodeData, StoryboardCellOverride } from '../types';

export const REFERENCED_IMAGE_CHANGED_EVENT = 'referenced-image-changed';

export interface ReferencedImageChangedDetail {
  paths: string[];
  revision: number;
}

const IS_WINDOWS = typeof navigator !== 'undefined' && /win/i.test(navigator.platform || '');

export function normalizeWatchedPath(path: string): string {
  const normalized = path.replace(/\\/g, '/').replace(/\/+$/, '');
  return IS_WINDOWS ? normalized.toLocaleLowerCase() : normalized;
}

/** 为本地资源 URL 添加仅用于预览刷新的版本参数，绕过 WebView 图片缓存。 */
export function withPreviewRevision(src: string | undefined, revision: number): string | undefined {
  if (!src || revision === 0) return src;
  try {
    const url = new URL(src);
    url.searchParams.set('_refresh', String(revision));
    return url.toString();
  } catch {
    const separator = src.includes('?') ? '&' : '?';
    return `${src}${separator}_refresh=${revision}`;
  }
}

/**
 * 消费全局文件变更事件，不创建额外系统 watcher。
 * 返回按 filePath 查询当前预览版本的方法，供一个节点同时管理多张引用图。
 */
export function useReferencedImageRevisions(
  filePaths: readonly (string | undefined)[],
): (filePath: string | undefined) => number {
  const signature = [...new Set(
    filePaths.filter((path): path is string => !!path).map(normalizeWatchedPath),
  )].sort().join('\n');
  const [revisionByPath, setRevisionByPath] = useState<Record<string, number>>({});

  useEffect(() => {
    if (!signature) return;
    const watchedPaths = new Set(signature.split('\n'));
    const onReferencedImageChanged = (event: Event) => {
      const detail = (event as CustomEvent<ReferencedImageChangedDetail>).detail;
      const affectedPaths = detail.paths
        .map(normalizeWatchedPath)
        .filter((path) => watchedPaths.has(path));
      if (affectedPaths.length === 0) return;

      setRevisionByPath((previous) => {
        const next = { ...previous };
        for (const path of affectedPaths) next[path] = detail.revision;
        return next;
      });
    };

    window.addEventListener(REFERENCED_IMAGE_CHANGED_EVENT, onReferencedImageChanged);
    return () => window.removeEventListener(REFERENCED_IMAGE_CHANGED_EVENT, onReferencedImageChanged);
  }, [signature]);

  return useCallback(
    (filePath: string | undefined) => filePath ? revisionByPath[normalizeWatchedPath(filePath)] ?? 0 : 0,
    [revisionByPath],
  );
}

function parentDirectory(path: string): string {
  const normalized = path.replace(/\\/g, '/').replace(/\/+$/, '');
  const slash = normalized.lastIndexOf('/');
  if (slash < 0) return '';
  if (slash === 2 && /^[A-Za-z]:/.test(normalized)) return normalized.slice(0, 3);
  return normalized.slice(0, slash) || '/';
}

export function collectReferencedImagePaths(nodes: readonly Node<BaseNodeData>[]): string[] {
  const paths = nodes.flatMap((node) => {
    const data = node.data;
    const nodePaths: string[] = [];
    if (data.filePath && (data.imageUrl || data.thumbnailUrl)) nodePaths.push(data.filePath);
    for (const override of data.storyboardOverrides ?? []) {
      if (override?.filePath && override.url) nodePaths.push(override.filePath);
    }
    return nodePaths;
  });
  return [...new Set(paths)].sort();
}

function effectiveMainImagePath(data: BaseNodeData): string | undefined {
  return data.imageUrl || data.thumbnailUrl ? data.filePath : undefined;
}

function effectiveOverridePath(override: StoryboardCellOverride | null | undefined): string | undefined {
  return override?.url ? override.filePath : undefined;
}

function hasNamedRootImage(data: BaseNodeData): boolean {
  return Boolean(data.nativeRootImage && isNativePlacedImagePath(data.relativePath));
}

function referencedImageFieldsEqual(current: BaseNodeData, previous: BaseNodeData): boolean {
  if (current === previous) return true;
  if (effectiveMainImagePath(current) !== effectiveMainImagePath(previous)) return false;
  if (hasNamedRootImage(current) !== hasNamedRootImage(previous)) return false;

  const currentOverrides = current.storyboardOverrides;
  const previousOverrides = previous.storyboardOverrides;
  if (currentOverrides === previousOverrides) return true;
  if (!currentOverrides?.length && !previousOverrides?.length) return true;
  if (!currentOverrides || !previousOverrides) return false;
  if (currentOverrides.length !== previousOverrides.length) return false;
  return currentOverrides.every(
    (override, index) => effectiveOverridePath(override) === effectiveOverridePath(previousOverrides[index]),
  );
}

function hasReferencedImage(data: BaseNodeData): boolean {
  if (effectiveMainImagePath(data) || hasNamedRootImage(data)) return true;
  return data.storyboardOverrides?.some((override) => !!effectiveOverridePath(override)) ?? false;
}

/**
 * 利用 React Flow 更新时保留 data 引用的特性，让位置和选中变化走零分配快速路径。
 * 节点增删或重排较少发生，只有这些场景才建立 id 索引继续比较有效图片引用。
 */
export function haveReferencedImageFieldsChanged(
  current: readonly Node<BaseNodeData>[],
  previous: readonly Node<BaseNodeData>[],
): boolean {
  if (current === previous) return false;

  if (current.length === previous.length) {
    let sameOrder = true;
    for (let index = 0; index < current.length; index++) {
      const currentNode = current[index];
      const previousNode = previous[index];
      if (currentNode === previousNode) continue;
      if (currentNode.id !== previousNode.id) {
        sameOrder = false;
        break;
      }
      if (!referencedImageFieldsEqual(currentNode.data, previousNode.data)) return true;
    }
    if (sameOrder) return false;
  }

  const previousById = new Map(previous.map((node) => [node.id, node]));
  for (const node of current) {
    const previousNode = previousById.get(node.id);
    if (!previousNode) {
      if (hasReferencedImage(node.data)) return true;
      continue;
    }
    previousById.delete(node.id);
    if (!referencedImageFieldsEqual(node.data, previousNode.data)) return true;
  }
  for (const node of previousById.values()) {
    if (hasReferencedImage(node.data)) return true;
  }
  return false;
}

function isAccessEvent(event: FileWatchEvent): boolean {
  return typeof event.type === 'object' && event.type !== null && 'access' in event.type;
}

function mayChangeFileNames({ type }: FileWatchEvent): boolean {
  if (typeof type !== 'object' || type === null) return type === 'any' || type === 'other';
  const modification = 'modify' in type ? type.modify.kind : undefined;
  return 'create' in type || 'remove' in type || modification === 'rename' || modification === 'any';
}

function isSameNamedImage(current: BaseNodeData, before: BaseNodeData): boolean {
  return current.type === before.type && current.artifactId === before.artifactId
    && current.storageRootRef === before.storageRootRef && current.relativePath === before.relativePath
    && current.nativeRootImage?.bytes === before.nativeRootImage?.bytes
    && current.nativeRootImage?.sha256 === before.nativeRootImage?.sha256
    && current.mediaVersion === before.mediaVersion && current.filePath === before.filePath
    && current.imageUrl === before.imageUrl && current.thumbnailUrl === before.thumbnailUrl
    && current.sourceUrl === before.sourceUrl && current.output === before.output;
}

export function useReferencedImageWatcher(): void {
  useEffect(() => {
    if (typeof window === 'undefined' || !('__TAURI_INTERNALS__' in window)) return;

    let disposed = false;
    let generation = 0;
    let projectChange = 0;
    let unwatch: (() => void) | undefined;
    let signature = '';
    let syncFrame: number | undefined;

    const rebuildWatcher = async (paths: string[], projectId: string | null, watchNamedRoot: boolean) => {
      const currentGeneration = ++generation;
      unwatch?.();
      unwatch = undefined;
      if (paths.length === 0 && !watchNamedRoot) return;

      try {
        // 与缩略图写入共用实际项目目录映射，原件暂不可用时也监听项目根目录。
        const projectDir = projectId ? await getProjectDataDir(projectId).catch(() => null) : null;
        if (disposed || currentGeneration !== generation) return;
        const directories = [...new Set(paths.map(parentDirectory).filter(Boolean))];
        if (watchNamedRoot && projectDir && !directories.some((path) => normalizeWatchedPath(path) === normalizeWatchedPath(projectDir))) {
          directories.push(projectDir);
        }
        if (directories.length === 0) return;
        const cacheDirectory = projectDir ? `${normalizeWatchedPath(projectDir)}/.thumbnail` : undefined;
        const namedRoot = watchNamedRoot && projectDir ? normalizeWatchedPath(projectDir) : undefined;
        let rootEventRevision = 0;
        let reconciling = false;
        const reconcile = async (canvasId: string) => {
          reconciling = true;
          const initialProjectChange = projectChange;
          const isCurrent = () => !disposed && currentGeneration === generation && projectChange === initialProjectChange
            && useAppStore.getState().currentProjectId === canvasId;
          try {
            let revision: number;
            do {
              revision = rootEventRevision;
              if (!isCurrent()) return;
              const matches = await resolveRenamedNativeCanvasImages(canvasId, useAppStore.getState().nodes).catch(() => []);
              if (!isCurrent()) return;
              // 内容摘要读取期间又有磁盘事件时，以最新磁盘状态重新核对。
              if (revision !== rootEventRevision) continue;
              for (const { id, before, media } of matches) {
                if (!isCurrent()) return;
                const state = useAppStore.getState();
                const current = state.nodes.find((node) => node.id === id)?.data;
                if (current && isSameNamedImage(current, before)) state.updateNodeDataTransient(id, nativeRootImageRenamePatch(current, media));
              }
            } while (revision !== rootEventRevision);
          } finally {
            reconciling = false;
          }
        };
        // 每代监听只建一次文件和父目录的反向索引。原子替换与目录事件可以同时到达。
        const references = new Map<string, number[]>();
        const normalizedPaths = paths.map(normalizeWatchedPath);
        paths.forEach((path, i) => {
          for (const key of [normalizedPaths[i], normalizeWatchedPath(parentDirectory(path))]) {
            const matches = references.get(key);
            if (matches) matches.push(i);
            else references.set(key, [i]);
          }
        });
        const stop = await watchFilePaths(
          directories,
          (event) => {
            if (disposed || currentGeneration !== generation || useAppStore.getState().currentProjectId !== projectId || isAccessEvent(event)) return;

            const changedPaths = new Set(
              event.paths.flatMap((eventPath) => {
                const normalized = normalizeWatchedPath(eventPath);
                // 缓存目录创建或写入不能使同目录全部原图失效；分组和外部同名目录保留。
                if (cacheDirectory && (normalized === cacheDirectory || normalized.startsWith(`${cacheDirectory}/`))) return [];
                // 文件事件只刷新该文件；原子替换会携带原图路径，不能把临时文件写入
                // 扩大为同目录全部图片失效。仅原生直接报告目录路径时按目录刷新。
                return [normalized];
              }),
            );
            if (projectId && namedRoot && [...changedPaths].some((path) => path === namedRoot || (
              path.startsWith(namedRoot + '/') && isNativePlacedImagePath(path.slice(namedRoot.length + 1))
            ))) {
              rootEventRevision++;
              if (!reconciling && (changedPaths.has(namedRoot) || mayChangeFileNames(event))) void reconcile(projectId);
            }
            const affected = new Set<number>();
            for (const path of changedPaths) {
              for (const index of references.get(path) ?? []) affected.add(index);
            }
            if (!affected.size) return;
            const ordered = [...affected].sort((a, b) => a - b).map((index) => normalizedPaths[index]);

            window.dispatchEvent(new CustomEvent<ReferencedImageChangedDetail>(
              REFERENCED_IMAGE_CHANGED_EVENT,
              { detail: { paths: ordered, revision: Date.now() } },
            ));
          },
          { recursive: false, delayMs: 350 },
        );

        if (disposed || currentGeneration !== generation) stop();
        else {
          unwatch = stop;
          // 补上监听注册前已发生的改名，避免只能等下一次磁盘事件才恢复。
          if (projectId && namedRoot && !reconciling) void reconcile(projectId);
        }
      } catch (error) {
        if (disposed || currentGeneration !== generation) return;
        signature = '';
        console.warn('[imageWatcher] 无法监听节点引用的图像文件:', error);
      }
    };

    const syncWatcher = () => {
      const state = useAppStore.getState();
      const paths = collectReferencedImagePaths(state.nodes);
      const watchNamedRoot = Boolean(state.currentProjectId && state.nodes.some((node) => hasNamedRootImage(node.data))
        && getNativeProjectOwner(state.currentProjectId));
      const nextSignature = JSON.stringify([state.currentProjectId, watchNamedRoot, paths.map(normalizeWatchedPath)]);
      if (nextSignature === signature) return;
      signature = nextSignature;
      void rebuildWatcher(paths, state.currentProjectId, watchNamedRoot);
    };

    const scheduleSync = () => {
      if (syncFrame !== undefined) return;
      syncFrame = window.requestAnimationFrame(() => {
        syncFrame = undefined;
        if (!disposed) syncWatcher();
      });
    };

    syncWatcher();
    const unsubscribe = useAppStore.subscribe((state, previousState) => {
      const changedProject = state.currentProjectId !== previousState.currentProjectId;
      if (changedProject) projectChange++;
      if (changedProject || haveReferencedImageFieldsChanged(state.nodes, previousState.nodes)) scheduleSync();
    });
    return () => {
      disposed = true;
      generation++;
      unsubscribe();
      if (syncFrame !== undefined) window.cancelAnimationFrame(syncFrame);
      unwatch?.();
    };
  }, []);
}
