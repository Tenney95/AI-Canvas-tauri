/**
 * VideoNodeToolbar 视频节点浮动工具栏 + 编辑态支持
 */
import { useT } from '../../../i18n';
import { memo, useCallback } from 'react';
import { Icon } from '@iconify/react';
import AnimatedButton from '../../shared/AnimatedButton';
import { isTauriEnv } from '../../../services/fileService';
import NodeToolbarLayout, { type RenderedToolbarButton } from './toolbar/NodeToolbarLayout';
import { VIDEO_DEPTH_TOOLBAR_KEY } from './toolbar/toolbarRegistry';
import { useToolbarMenu } from './toolbar/useToolbarViewport';

/** 截帧位置：首帧 / 播放头当前帧 / 尾帧 */
export type CaptureFramePosition = 'first' | 'current' | 'last';

const CAPTURE_FRAME_OPTIONS: { position: CaptureFramePosition; label: string; icon: string }[] = [
  { position: 'first', label: '导出首帧', icon: 'mdi:page-first' },
  { position: 'current', label: '导出当前帧', icon: 'mdi:camera-outline' },
  { position: 'last', label: '导出尾帧', icon: 'mdi:page-last' },
];

interface VideoNodeToolbarProps {
  nodeId: string;
  onCaptureFrame: (position: CaptureFramePosition) => void;
  onExtractAudio: () => void;
  isExtractingAudio?: boolean;
  onExtractDepth: () => void;
  depthProgress?: number;
  onFullscreen: () => void;
  onCopyFile: () => void;
  onReversePrompt: () => void;
  onShowPrompt: () => void;
  isReversingPrompt?: boolean;
}

function VideoNodeToolbar({
  nodeId, onCaptureFrame, onExtractAudio, isExtractingAudio, onExtractDepth, depthProgress,
  onFullscreen, onCopyFile, onReversePrompt, onShowPrompt, isReversingPrompt,
}: VideoNodeToolbarProps) {
  const t = useT();
  // ── 截帧子菜单：与图像节点的宫格菜单同一套结构与样式 ──
  const { open: frameMenuOpen, setOpen: setFrameMenuOpen, wrapper: frameWrapRef, menu: frameMenuRef } = useToolbarMenu();

  const toggleFrameMenu = useCallback((e: React.MouseEvent) => {
    e.stopPropagation();
    setFrameMenuOpen((open) => !open);
  }, [setFrameMenuOpen]);

  const pickFrame = useCallback((position: CaptureFramePosition) => (e: React.MouseEvent) => {
    e.stopPropagation();
    setFrameMenuOpen(false);
    onCaptureFrame(position);
  }, [onCaptureFrame, setFrameMenuOpen]);

  const actionMap: Record<string, (e: React.MouseEvent) => void> = {
    copyFile: (e) => { e.stopPropagation(); onCopyFile(); },
    captureFrame: toggleFrameMenu,
    extractAudio: (e) => { e.stopPropagation(); if (!isExtractingAudio) onExtractAudio(); },
    [VIDEO_DEPTH_TOOLBAR_KEY]: (e) => { e.stopPropagation(); onExtractDepth(); },
    showPrompt: (e) => { e.stopPropagation(); onShowPrompt(); },
    reversePrompt: (e) => { e.stopPropagation(); if (!isReversingPrompt) onReversePrompt(); },
    fullscreen: (e) => { e.stopPropagation(); onFullscreen(); },
  };
  const renderActionButton = ({ key, label, icon, isPreset, onClick }: RenderedToolbarButton) => {
    if (key === 'captureFrame') {
      return (
        <div key={key} className="multigrid-wrap" ref={frameWrapRef}>
          <AnimatedButton
            className="ftb-btn icon-only act-captureFrame"
            data-tooltip={label}
            aria-label={label}
            aria-expanded={frameMenuOpen}
            onClick={onClick}
          >
            <Icon icon={icon} width={14} height={14} />
          </AnimatedButton>
          {frameMenuOpen && (
            <div
              ref={frameMenuRef}
              className="multigrid-menu nodrag"
              onClick={(e) => e.stopPropagation()}
            >
              <div className="multigrid-menu-title">{t('截取哪一帧')}</div>
              {CAPTURE_FRAME_OPTIONS.map((option) => (
                <button
                  key={option.position}
                  type="button"
                  className="multigrid-menu-item"
                  onClick={pickFrame(option.position)}
                >
                  <Icon icon={option.icon} width={15} height={15} />
                  <span>{t(option.label)}</span>
                </button>
              ))}
            </div>
          )}
        </div>
      );
    }

    const isReversing = key === 'reversePrompt' && isReversingPrompt;
    const isExtracting = key === 'extractAudio' && isExtractingAudio;
    const isExtractingDepth = key === VIDEO_DEPTH_TOOLBAR_KEY && depthProgress !== undefined;
    const tooltip = isExtractingDepth
      ? t('正在提取深度视频 {progress}% · 点击取消', { progress: depthProgress })
      : isExtracting ? t('正在提取音频...') : isReversing ? t('反推中...') : label;
    return (
      <AnimatedButton
        key={key}
        className={`ftb-btn icon-only ${isPreset ? 'act-preset' : `act-${key}`}`}
        data-tooltip={tooltip}
        aria-label={tooltip}
        disabled={isReversing || isExtracting}
        onClick={onClick}
      >
        <Icon icon={isExtracting || isExtractingDepth ? 'mdi:loading' : icon}
          className={isExtracting || isExtractingDepth ? 'motion-safe:animate-spin' : undefined} width={14} height={14} />
      </AnimatedButton>
    );
  };

  return <NodeToolbarLayout nodeId={nodeId} nodeType="ai-video" actions={actionMap} renderButton={renderActionButton}
    isButtonVisible={(key) => key !== VIDEO_DEPTH_TOOLBAR_KEY || isTauriEnv()} />;
}

export default memo(VideoNodeToolbar);
