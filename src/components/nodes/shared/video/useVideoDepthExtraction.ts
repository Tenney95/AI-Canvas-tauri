import { useCallback, useEffect, useRef, useState } from 'react';
import { generateId, useAppStore, type AppState } from '../../../../store/useAppStore';
import { collectKeepPaths } from '../../../../store/store.nodes';
import { derivedNodePlacement } from '../../../../store/store.utils';
import { useT } from '../../../../i18n';
import { useModelDownload } from '../../../../hooks/useModelDownload';
import { localMediaUrlToPath } from '../../../../utils/mediaUrl';
import {
  cancelCanvasDerivation, completeCanvasDerivation, isCanvasDerivationFresh, registerCanvasDerivation,
} from '../../../../services/canvasDerivationGuard';
import {
  buildNodeFileName, isTauriEnv, moveToUndoTrash, saveBinaryToProjectData,
} from '../../../../services/fileService';
import { getNativeProjectOwner } from '../../../../services/fs/core';
import { ProjectFileStaging } from '../../../../services/fs/projectFileStaging';
import { usesTrashPath } from '../../../../services/fs/undoTrashJournal';
import { mediaFileAllocationKey } from '../../../../services/indexedDb/mediaRelocations';
import { isNodeMediaCopySource } from '../../../../services/nodeMediaCopy';

interface DepthExtractionStatus {
  nodeId: string;
  source: string;
  filePath?: string;
  projectId: string;
  controller: AbortController;
  progress: number;
}

export function useVideoDepthExtraction(nodeId: string, source?: string, filePath?: string) {
  const t = useT();
  const projectId = useAppStore((state) => state.currentProjectId);
  const pending = useRef<AbortController | null>(null);
  const [active, setActive] = useState<DepthExtractionStatus | null>(null);
  const [showModelPrompt, setShowModelPrompt] = useState(false);
  const modelDecision = useRef<((confirmed: boolean) => void) | null>(null);
  const { download, cancel: cancelDownload, isDownloading, progress: modelProgress } = useModelDownload();

  useEffect(() => () => {
    pending.current?.abort();
    pending.current = null;
  }, [nodeId, source, filePath, projectId]);

  const prepareModel = useCallback(async (modelName: string, signal: AbortSignal) => {
    signal.throwIfAborted();
    const abort = () => {
      modelDecision.current?.(false);
      cancelDownload();
    };
    signal.addEventListener('abort', abort, { once: true });
    try {
      const confirmed = await new Promise<boolean>((resolve) => {
        modelDecision.current = resolve;
        setShowModelPrompt(true);
      });
      modelDecision.current = null;
      setShowModelPrompt(false);
      return confirmed && !signal.aborted && await download([modelName]);
    } finally {
      signal.removeEventListener('abort', abort);
    }
  }, [cancelDownload, download]);

  const handleExtractDepth = useCallback(async () => {
    if (pending.current) {
      pending.current.abort();
      return;
    }
    if (!isTauriEnv()) return;
    const initial = useAppStore.getState();
    const sourcePath = localMediaUrlToPath(source);
    if (!source || !sourcePath
      || filePath && mediaFileAllocationKey(filePath) !== mediaFileAllocationKey(sourcePath)) {
      initial.showToast(t('请先将视频导入当前项目，再提取深度视频'), 'error');
      return;
    }
    const controller = new AbortController();
    const { signal } = controller;
    const guard = registerCanvasDerivation(initial, nodeId, { onCancel: () => controller.abort() });
    if (!guard) return;
    const currentSource = (state: AppState) => {
      if (!isCanvasDerivationFresh(guard, state)) return undefined;
      const node = state.nodes.find((item) => item.id === nodeId);
      return node && node.data.videoUrl === source && node.data.filePath === filePath ? node : undefined;
    };
    const assertCurrent = () => {
      if (!currentSource(useAppStore.getState())) controller.abort();
      signal.throwIfAborted();
    };
    const owner = getNativeProjectOwner(guard.projectId);
    const staging = new ProjectFileStaging(async (path) => {
      if (getNativeProjectOwner(guard.projectId) !== owner) return;
      const references = owner
        ? await import('../../../../services/fs/nativeNodeTrash')
          .then(({ createNativeNodeTrashGuard }) => createNativeNodeTrashGuard(guard.projectId, []))
        : undefined;
      if (references && usesTrashPath(path, references.references)) return;
      await moveToUndoTrash(path, guard.projectId, async () => {
        if (getNativeProjectOwner(guard.projectId) !== owner || references && !await references.isCurrent()) return false;
        const live = useAppStore.getState();
        return !isNodeMediaCopySource(path) && !usesTrashPath(path, collectKeepPaths(live.nodes, new Set(), live.messages));
      });
    });
    const unsubscribe = useAppStore.subscribe((state) => {
      if (!signal.aborted && !currentSource(state)) controller.abort();
    });
    pending.current = controller;
    setActive({ nodeId, source, filePath, projectId: guard.projectId, controller, progress: 0 });

    try {
      assertCurrent();
      const { extractVideoDepth, VideoDepthModelRequiredError } = await import('../../../../services/videoDepthService');
      assertCurrent();
      const blob = await extractVideoDepth({
        url: source, sourcePath, projectId: guard.projectId, signal,
        onProgress: (fraction) => {
          if (signal.aborted || !Number.isFinite(fraction)) return;
          const progress = Math.min(99, Math.max(0, Math.floor(fraction * 100)));
          setActive((current) => current?.controller === controller && progress > current.progress
            ? { ...current, progress } : current);
        },
      }).catch(async (error: unknown) => {
        if (!(error instanceof VideoDepthModelRequiredError)) throw error;
        assertCurrent();
        try {
          if (await prepareModel(error.modelName, signal)) {
            assertCurrent();
            useAppStore.getState().showToast(t('视频深度模型已就绪，请再次点击「提取深度视频」'), 'success');
          }
        } catch {
          if (!signal.aborted && currentSource(useAppStore.getState())) {
            useAppStore.getState().showToast(t('视频深度模型下载失败，请检查网络和模型存储空间后重试'), 'error');
          }
        }
        return null;
      });
      if (!blob) return;
      assertCurrent();
      const bytes = new Uint8Array(await blob.arrayBuffer());
      assertCurrent();
      const label = t('深度视频');
      const name = t('{name} 深度视频', {
        name: currentSource(useAppStore.getState())?.data.label?.trim() || t('视频'),
      });
      const fileName = buildNodeFileName(name, 'mp4', `video-depth-${Date.now()}`);
      const saved = await saveBinaryToProjectData(bytes, guard.projectId, fileName, {
        assertCurrent, staging, throwOnError: true,
      }).catch((error: unknown) => {
        signal.throwIfAborted();
        throw new Error(t('深度视频保存失败'), { cause: error });
      });
      assertCurrent();
      if (!saved?.assetUrl) throw new Error(t('深度视频保存失败'));
      const state = useAppStore.getState();
      const node = currentSource(state);
      if (!node) return;
      unsubscribe();
      state.addNode({
        id: `node-${generateId()}`,
        type: 'source-video',
        ...derivedNodePlacement(node),
        data: {
          label, type: 'source-video', role: 'source', status: 'success',
          videoUrl: saved.assetUrl, fileName, filePath: saved.filePath,
          nodeWidth: node.data.nodeWidth, nodeHeight: node.data.nodeHeight,
        },
      });
      staging.commit();
      completeCanvasDerivation(guard);
      state.showToast(t('已提取深度视频'), 'success');
    } catch (error) {
      if (!signal.aborted && currentSource(useAppStore.getState())) {
        const message = error instanceof Error ? error.message : t('未知错误');
        useAppStore.getState().showToast(t('提取深度视频失败：{message}', { message }), 'error');
      }
    } finally {
      unsubscribe();
      cancelCanvasDerivation(guard);
      await staging.discard();
      if (pending.current === controller) {
        pending.current = null;
        setActive(null);
      }
    }
  }, [nodeId, source, filePath, prepareModel, t]);

  const depthProgress = active && active.nodeId === nodeId && active.source === source && active.filePath === filePath
    && active.projectId === projectId && !active.controller.signal.aborted && !showModelPrompt && !isDownloading
    ? active.progress : undefined;
  return {
    depthProgress,
    handleExtractDepth,
    depthModelDialog: {
      showPrompt: showModelPrompt,
      showDownloading: isDownloading,
      progress: modelProgress,
      onConfirm: () => modelDecision.current?.(true),
      onCancel: () => pending.current?.abort(),
    },
  };
}
