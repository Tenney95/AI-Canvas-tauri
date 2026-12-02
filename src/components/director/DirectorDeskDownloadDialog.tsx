/**
 * 展示导演台运行时的安装确认、下载进度、错误重试和取消状态。
 */
import { Icon } from '@iconify/react';
import { createPortal } from 'react-dom';
import ModalOverlay from '../shared/ModalOverlay';
import DownloadProgress from '../shared/DownloadProgress';
import type { DirectorDeskInstallProgress } from '../../services/director/directorDeskRuntimeService';
import { useT } from '../../i18n';

export type DirectorDeskDialogPhase = 'prompt' | 'downloading' | 'error';

interface DirectorDeskDownloadDialogProps {
  phase: DirectorDeskDialogPhase;
  version: string;
  progress: DirectorDeskInstallProgress | null;
  stageText: string;
  error: string | null;
  cancelling: boolean;
  onConfirm: () => void;
  onSelectArchive: () => void;
  onCancel: () => void;
  onRetry: () => void;
}

export default function DirectorDeskDownloadDialog({
  phase,
  version,
  progress,
  stageText,
  error,
  cancelling,
  onConfirm,
  onSelectArchive,
  onCancel,
  onRetry,
}: DirectorDeskDownloadDialogProps) {
  const t = useT();
  const isDownloading = phase === 'downloading';

  return createPortal(
    <ModalOverlay
      isOpen
      onClose={isDownloading ? () => {} : onCancel}
      ariaLabel={t('下载 3D 导演台')}
      className="w-[min(420px,calc(100vw-32px))]"
      closeOnBackdrop={!isDownloading}
      motionPreset="quick"
    >
      <div className="p-5">
        <div className="mb-4 flex items-start gap-3">
          <div className="grid h-10 w-10 shrink-0 place-items-center rounded-lg bg-violet-500/15 text-violet-400">
            <Icon icon="mdi:video-3d" width="22" height="22" />
          </div>
          <div className="min-w-0 flex-1">
            <h2 className="text-sm font-semibold text-canvas-text">
              {phase === 'error' ? t('3D 导演台安装失败') : t('下载 3D 导演台')}
            </h2>
            <p className="mt-1 text-xs leading-5 text-canvas-text-secondary">
              {phase === 'prompt'
                ? t('首次使用需要下载 v{version} 运行资源，下载约 54 MB，安装后约占 82 MB。', { version })
                : phase === 'error'
                  ? t(error ?? '')
                  : t(stageText)}
            </p>
          </div>
        </div>

        {isDownloading && (
          <DownloadProgress
            className="mb-4"
            downloadedBytes={progress?.transferredBytes ?? 0}
            totalBytes={progress?.totalBytes}
            label={t(stageText)}
          />
        )}

        <div className="flex justify-end gap-2">
          <button
            type="button"
            className="rounded-lg bg-canvas-hover px-3 py-2 text-xs text-canvas-text-secondary transition-colors hover:bg-canvas-border disabled:cursor-not-allowed disabled:opacity-50"
            onClick={onCancel}
            disabled={cancelling}
          >
            {isDownloading ? (cancelling ? t('正在取消...') : t('取消安装')) : t('取消')}
          </button>
          {(phase === 'prompt' || phase === 'error') && (
            <button
              type="button"
              className="inline-flex items-center gap-1.5 rounded-lg bg-canvas-hover px-3 py-2 text-xs text-canvas-text-secondary transition-colors hover:bg-canvas-border"
              onClick={onSelectArchive}
            >
              <Icon icon="lucide:folder-open" width="14" height="14" />
              {t('选择安装包')}
            </button>
          )}
          {phase === 'prompt' && (
            <button
              type="button"
              className="inline-flex items-center gap-1.5 rounded-lg bg-violet-600 px-3 py-2 text-xs font-medium text-white transition-colors hover:bg-violet-500"
              onClick={onConfirm}
            >
              <Icon icon="lucide:download" width="14" height="14" />
              {t('下载并打开')}
            </button>
          )}
          {phase === 'error' && (
            <button
              type="button"
              className="inline-flex items-center gap-1.5 rounded-lg bg-violet-600 px-3 py-2 text-xs font-medium text-white transition-colors hover:bg-violet-500"
              onClick={onRetry}
            >
              <Icon icon="lucide:rotate-cw" width="14" height="14" />
              {t('重试')}
            </button>
          )}
        </div>
      </div>
    </ModalOverlay>,
    document.body,
  );
}
