/**
 * ModelDownloadDialog — 模型下载确认弹窗 + 下载中遮罩
 * 通过 createPortal 渲染到 document.body，避免被节点裁剪
 */
import { lazy, Suspense, useEffect, useRef } from 'react';
import { useDialogFocus } from '../../hooks/useDialogFocus';
import { useT } from '../../i18n';
import { motion } from 'framer-motion';
import { createPortal } from 'react-dom';
import { useAppStore } from '../../store/useAppStore';
import type { ModelDownloadProgress } from '../../services/onnxService';
import DownloadProgress from './DownloadProgress';

export const DOWNLOAD_MASCOT_EVENT = 'ai-canvas:download-mascot';
const PacmanDownloadMascot = lazy(() => import('./mascot/PacmanDownloadMascot'));

interface ModelInfo {
  title: string;
  description: string;
  loadingText: string;
}

const MODEL_MAP = {
  upscale: {
    title: '超分模型未安装',
    description:
      '首次使用超分功能需要下载 Real-ESRGAN 模型文件（约 67MB）。下载后模型会保存在本地，后续使用无需再次下载。',
    loadingText: '正在下载模型...',
  },
  matting: {
    title: '主体识别模型未安装',
    description:
      '首次使用自动识别主体功能需要下载 RMBG-1.4 模型文件（约 176MB）。下载后模型会保存在本地，后续使用无需再次下载。',
    loadingText: '正在下载模型...',
  },
  asr: {
    title: '语音识别模型未安装',
    description:
      '首次使用语音转文本需要下载 SenseVoice Small 语音识别模型（约 230MB，int8 量化）。模型保存在本地，之后无需重复下载，也不需要联网或配置 API Key。模型来自阿里 FunASR 团队，已按其开源协议保留署名。',
    loadingText: '正在下载语音识别模型...',
  },
  videoDepth: {
    title: '视频深度模型未安装',
    description:
      '首次提取需要下载适合当前视频方向的模型（约 116 MB）。下载并校验后，再点击「提取深度视频」。',
    loadingText: '正在下载视频深度模型...',
  },
  replicaDepth: {
    title: '视频复刻需要深度模型',
    description: '下载适合原视频方向的模型（约 116 MB），校验通过后再点击「创建分段节点」。如果已配置 ReShot 和深度权重，也可以直接继续复刻。',
    loadingText: '正在下载视频深度模型...',
  },
} satisfies Record<string, ModelInfo>;

export interface ModelDownloadDialogProps {
  type: keyof typeof MODEL_MAP;
  showPrompt: boolean;
  showDownloading: boolean;
  progress?: ModelDownloadProgress | null;
  downloadLabel?: string;
  onConfirm: () => void;
  onCancel: () => void;
  onUseReShot?: () => void;
  /** 嵌套在设置等模态窗口中时，下载遮罩需要高于父窗口。 */
  zIndex?: number;
}

export default function ModelDownloadDialog({
  type,
  showPrompt,
  showDownloading,
  progress,
  downloadLabel,
  onConfirm,
  onCancel,
  onUseReShot,
  zIndex = 15,
}: ModelDownloadDialogProps) {
  const t = useT();
  const info = MODEL_MAP[type];
  const mascotVisible = useAppStore((s) => s.config.mascotVisible);
  const promptRef = useRef<HTMLDivElement>(null);
  const progressRef = useRef<HTMLDivElement>(null);
  useDialogFocus(type === 'replicaDepth' && showPrompt, promptRef, onCancel, { zIndex });
  useDialogFocus(type === 'replicaDepth' && showDownloading, progressRef, onCancel, { zIndex });

  useEffect(() => {
    window.dispatchEvent(
      new CustomEvent(DOWNLOAD_MASCOT_EVENT, { detail: { active: showDownloading } }),
    );
    return () => {
      window.dispatchEvent(
        new CustomEvent(DOWNLOAD_MASCOT_EVENT, { detail: { active: false } }),
      );
    };
  }, [showDownloading]);

  return createPortal(
    <>
      {/* ── 下载确认弹窗 ── */}
      {showPrompt && (
        <div data-tauri-drag-region className="fullscreen-overlay fixed inset-0 flex items-center justify-center bg-black/60" style={{ zIndex }} onClick={onCancel}>
          <div
            ref={promptRef}
            role="dialog"
            aria-label={t(info.title)}
            aria-modal="true"
            className="bg-canvas-card border border-canvas-border rounded-xl p-3 max-w-sm mx-4 shadow-2xl"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-start gap-3 mb-4">
              <div className="flex-shrink-0 w-10 h-10 rounded-full bg-amber-500/15 flex items-center justify-center mt-0.5">
                <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" className="text-amber-400">
                  <circle cx="12" cy="12" r="10" />
                  <line x1="12" y1="8" x2="12" y2="12" />
                  <line x1="12" y1="16" x2="12.01" y2="16" />
                </svg>
              </div>
              <div className="flex-1 min-w-0">
                <h3 className="text-sm font-semibold text-canvas-text mb-1">{t(info.title)}</h3>
                <p className="text-xs text-canvas-text-secondary leading-relaxed">{t(info.description)}</p>
              </div>
            </div>
            <div className="flex flex-wrap justify-end gap-2">
              <button
                className="px-3 py-2 text-xs rounded-lg bg-canvas-hover text-canvas-text-secondary hover:bg-canvas-border transition-colors"
                onClick={onCancel}
              >
                {t('取消')}
              </button>
              {type === 'replicaDepth' && onUseReShot && (
                <button
                  className="px-3 py-2 text-xs rounded-lg bg-canvas-hover text-canvas-text-secondary hover:bg-canvas-border transition-colors"
                  onClick={onUseReShot}
                >
                  {t('使用已配置的 ReShot')}
                </button>
              )}
              <button
                className="px-3 py-2 text-xs rounded-lg bg-indigo-600 hover:bg-indigo-500 text-white transition-colors font-medium"
                onClick={onConfirm}
              >
                {t('下载模型')}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* ── 下载中遮罩 ── */}
      {showDownloading && (
        <motion.div
          data-tauri-drag-region
          className="fullscreen-overlay fixed inset-0 flex items-center justify-center bg-black/60 rounded-xl"
          initial={{ opacity: 0 }}
          animate={{ opacity: 1 }}
          transition={{ duration: 0.25, ease: 'easeOut' }}
          style={{ zIndex }}
        >
          <div ref={progressRef} role="dialog" aria-modal="true" aria-label={t(info.loadingText)}
            className="bg-canvas-card border border-canvas-border rounded-xl px-4 py-3 w-80 max-w-sm mx-4 shadow-2xl text-center">
            {/* Pacman 吃豆人 — 延迟入场，与右下角吉祥物收放衔接 */}
            <motion.div
              initial={{ opacity: 0, scale: 0.3 }}
              animate={{ opacity: 1, scale: 1 }}
              transition={{ duration: 0.42, delay: mascotVisible ? 0.35 : 0.1, ease: [0.16, 1, 0.3, 1] }}
              className="mx-auto mb-3 h-36 w-64 max-w-full"
            >
              <Suspense fallback={<div className="spinner large mx-auto mt-12" />}>
                <PacmanDownloadMascot />
              </Suspense>
            </motion.div>
            <DownloadProgress
              downloadedBytes={progress?.transferredBytes ?? 0}
              totalBytes={progress?.totalBytes ?? undefined}
              label={downloadLabel ?? t(info.loadingText)}
              className="text-left"
            />
            <button
              className="mt-4 px-3 py-2 text-xs rounded-lg bg-canvas-hover text-canvas-text-secondary hover:bg-canvas-border transition-colors"
              onClick={onCancel}
            >
              {t('取消下载')}
            </button>
          </div>
        </motion.div>
      )}
    </>,
    document.body,
  );
}
