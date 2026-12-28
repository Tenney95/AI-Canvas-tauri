/**
 * 协调导演台运行时检测、下载、取消和打开窗口，并维护下载对话框阶段状态。
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import { open as openDialog } from '@tauri-apps/plugin-dialog';
import { t } from '../../i18n';
import { useAppStore } from '../../store/useAppStore';
import { resolveAppearanceMode } from '../../services/appearance/appearanceRuntime';
import { captureLegacyCanvasContext, isProjectExpectedContextCurrent } from '../../services/projectExecutionContext';
import {
  cancelDirectorDeskInstall,
  getDirectorDeskRuntimeStatus,
  installDirectorDeskRuntime,
  isDirectorDeskRuntimeAvailable,
  subscribeDirectorDeskInstallProgress,
  type DirectorDeskInstallProgress,
} from '../../services/director/directorDeskRuntimeService';
import {
  openDirectorRuntime,
  resolveDirectorRuntime,
} from '../../services/director/directorRuntimeRegistry';
import DirectorDeskDownloadDialog, {
  type DirectorDeskDialogPhase,
} from './DirectorDeskDownloadDialog';

const DEFAULT_VERSION = '0.3.1';

function progressLabel(progress: DirectorDeskInstallProgress) {
  if (progress.stage === 'downloading') {
    return '正在下载运行资源...';
  }
  if (progress.stage === 'verifying') {
    return '正在校验安装包...';
  }
  if (progress.stage === 'extracting') {
    return '正在安装本地资源...';
  }
  return '安装完成';
}

export default function DirectorDeskRuntimeManager() {
  const request = useAppStore((state) => state.directorDeskRuntimeRequest);

  if (!request) return null;

  return (
    <DirectorDeskRuntimeRequestController
      key={request.instanceId}
      request={request}
    />
  );
}

function DirectorDeskRuntimeRequestController({
  request,
}: {
  request: { instanceId: string; openAfterInstall: boolean };
}) {
  const clearRequest = useAppStore((state) => state.clearDirectorDeskRuntimeRequest);
  const showToast = useAppStore((state) => state.showToast);
  const runtimeAvailable = isDirectorDeskRuntimeAvailable();
  const [requestedContext] = useState(() => captureLegacyCanvasContext(useAppStore.getState()));
  const [phase, setPhase] = useState<DirectorDeskDialogPhase | 'checking'>(
    runtimeAvailable ? 'checking' : 'error',
  );
  const [version, setVersion] = useState(DEFAULT_VERSION);
  const [progress, setProgress] = useState<DirectorDeskInstallProgress | null>(null);
  const [stageText, setStageText] = useState('正在准备下载...');
  const [error, setError] = useState<string | null>(
    runtimeAvailable ? null : '3D 导演台运行资源仅支持 Tauri 桌面端下载',
  );
  const [cancelling, setCancelling] = useState(false);
  const cancelRequestedRef = useRef(false);
  const installStartedRef = useRef(false);
  const mountedRef = useRef(true);
  const progressUnlistenRef = useRef<(() => void) | undefined>(undefined);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      progressUnlistenRef.current?.();
      progressUnlistenRef.current = undefined;
      if (installStartedRef.current) {
        cancelRequestedRef.current = true;
        void cancelDirectorDeskInstall().catch(() => {});
      }
    };
  }, []);

  useEffect(() => {
    if (!runtimeAvailable) return;
    let active = true;
    void getDirectorDeskRuntimeStatus()
      .then((status) => {
        if (!active) return;
        setVersion(status.version);
        if (status.installed) {
          clearRequest();
          return;
        }
        setPhase('prompt');
      })
      .catch((reason) => {
        if (!active) return;
        setError(reason instanceof Error ? reason.message : String(reason));
        setPhase('error');
      });
    return () => { active = false; };
  }, [clearRequest, runtimeAvailable]);

  const startInstall = useCallback(async (archivePath?: string) => {
    if (!mountedRef.current || installStartedRef.current) return;
    installStartedRef.current = true;
    setPhase('downloading');
    setError(null);
    setProgress(null);
    setStageText(archivePath ? '正在读取本地安装包...' : '正在连接下载服务...');
    setCancelling(false);
    cancelRequestedRef.current = false;

    let unlisten: (() => void) | undefined;
    try {
      unlisten = await subscribeDirectorDeskInstallProgress((event) => {
        if (!mountedRef.current) return;
        setProgress(event);
        setStageText(progressLabel(event));
      });
      if (!mountedRef.current) {
        unlisten();
        return;
      }
      progressUnlistenRef.current = unlisten;
      if (cancelRequestedRef.current) {
        clearRequest();
        return;
      }
      const status = await installDirectorDeskRuntime(archivePath);
      installStartedRef.current = false;
      if (!mountedRef.current) return;
      if (cancelRequestedRef.current) {
        clearRequest();
        return;
      }
      setVersion(status.version);
      clearRequest();
      const matchingNode = useAppStore.getState().nodes.find((node) => {
        if (node.type !== 'ai-director') return false;
        const nodeInstanceId = typeof node.data.directorInstanceId === 'string'
          ? node.data.directorInstanceId
          : node.id;
        return nodeInstanceId === request.instanceId;
      });
      const runtimeResolution = matchingNode
        ? resolveDirectorRuntime(matchingNode.data.directorRuntimeKind)
        : null;
      if (
        request.openAfterInstall
        && requestedContext && isProjectExpectedContextCurrent(requestedContext, useAppStore.getState(), { checkCanvasRevision: false })
        && matchingNode
        && runtimeResolution?.supported
        && runtimeResolution.kind === 'lightweight-web'
      ) {
        const { config } = useAppStore.getState();
        await openDirectorRuntime(matchingNode.data.directorRuntimeKind, {
          instanceId: request.instanceId,
          theme: resolveAppearanceMode(config.appearance?.mode ?? config.theme),
          expectedContext: requestedContext,
        });
      }
    } catch (reason) {
      if (!mountedRef.current) return;
      if (cancelRequestedRef.current) {
        clearRequest();
        return;
      }
      setError(reason instanceof Error ? reason.message : String(reason));
      setPhase('error');
    } finally {
      if (progressUnlistenRef.current === unlisten) {
        unlisten?.();
        progressUnlistenRef.current = undefined;
      }
      installStartedRef.current = false;
      if (mountedRef.current) setCancelling(false);
    }
  }, [clearRequest, request, requestedContext]);

  const handleSelectArchive = useCallback(async () => {
    try {
      const selected = await openDialog({
        multiple: false,
        directory: false,
        title: t('选择 director-desk-v{version}.tar.gz', { version }),
        filters: [{ name: t('3D 导演台安装包（.tar.gz）'), extensions: ['gz'] }],
      });
      if (typeof selected === 'string') {
        await startInstall(selected);
      }
    } catch (reason) {
      const message = reason instanceof Error ? reason.message : String(reason);
      setError(message);
      setPhase('error');
    }
  }, [startInstall, version]);

  const handleCancel = useCallback(() => {
    if (phase !== 'downloading') {
      clearRequest();
      return;
    }
    cancelRequestedRef.current = true;
    setCancelling(true);
    void cancelDirectorDeskInstall().catch((reason) => {
      if (!mountedRef.current) return;
      cancelRequestedRef.current = false;
      setCancelling(false);
      const message = reason instanceof Error ? reason.message : String(reason);
      setError(message);
      setPhase('error');
      showToast(message, 'error');
    });
  }, [clearRequest, phase, showToast]);

  if (phase === 'checking') return null;

  return (
    <DirectorDeskDownloadDialog
      phase={phase}
      version={version}
      progress={progress}
      stageText={stageText}
      error={error}
      cancelling={cancelling}
      onConfirm={() => { void startInstall(); }}
      onSelectArchive={() => { void handleSelectArchive(); }}
      onCancel={handleCancel}
      onRetry={() => { void startInstall(); }}
    />
  );
}
