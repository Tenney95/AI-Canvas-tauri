/**
 * CanvasToolbar 画布工具栏 — 画布右下角浮动工具条，控制网格显隐、连线样式、缩放比例
 */
import { memo } from 'react';
import { useT } from '../../i18n';
import type { CanvasEdgeDisplayMode } from '../../types/canvasEdges';
import CanvasZoomControl, { type CanvasZoomControlProps } from './CanvasZoomControl';

interface CanvasToolbarProps extends CanvasZoomControlProps {
  gridState: 'visible' | 'hidden' | 'disabled';
  edgeDisplayMode: CanvasEdgeDisplayMode;
  onToggleGrid: () => void;
  onToggleLine: () => void;
}

function CanvasToolbar({
  gridState,
  edgeDisplayMode,
  onToggleGrid,
  onToggleLine,
  ...zoomProps
}: CanvasToolbarProps) {
  const t = useT();
  const showGrid = gridState === 'visible';
  const gridLabel = gridState === 'disabled'
    ? `${t('外观设置')} → ${t('画布背景')} → ${t('显示网格')}`
    : showGrid ? t('隐藏背景网格') : t('显示背景网格');
  const lineActionLabel = edgeDisplayMode === 'orthogonal' ? t('切换为曲线连线')
    : edgeDisplayMode === 'curved' ? t('隐藏连线') : t('切换为直角连线');
  const lineTooltip = edgeDisplayMode === 'orthogonal' ? t('连线类型：直角 → 切换为曲线')
    : edgeDisplayMode === 'curved' ? t('连线类型：曲线 → 隐藏连线') : t('连线类型：隐藏 → 切换为直角');
  return (
    <div className="footer-toolbar canvas-viewport-toolbar relative flex items-center gap-1 rounded-xl border border-canvas-border">
      <button
        type="button"
        disabled={gridState === 'disabled'}
        aria-label={gridLabel}
        aria-pressed={showGrid}
        className={`ui-icon-btn ui-icon-btn--sm ui-icon-btn--ghost${showGrid ? ' is-active' : ''}`}
        onClick={onToggleGrid}
        data-tooltip={gridLabel}
      >
        <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden="true">
          <circle cx="5" cy="5" r="1.5" /><circle cx="12" cy="5" r="1.5" /><circle cx="19" cy="5" r="1.5" />
          <circle cx="5" cy="12" r="1.5" /><circle cx="12" cy="12" r="1.5" /><circle cx="19" cy="12" r="1.5" />
          <circle cx="5" cy="19" r="1.5" /><circle cx="12" cy="19" r="1.5" /><circle cx="19" cy="19" r="1.5" />
        </svg>
      </button>
      <button
        type="button"
        aria-label={lineActionLabel}
        className="ui-icon-btn ui-icon-btn--sm ui-icon-btn--ghost"
        onClick={onToggleLine}
        data-tooltip={lineTooltip}
      >
        {edgeDisplayMode === 'orthogonal' ? (
          <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
            <path d="M4 18h8V6h8" />
          </svg>
        ) : edgeDisplayMode === 'curved' ? (
          <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" aria-hidden="true">
            <path d="M4 20 Q12 8 20 4" />
          </svg>
        ) : (
          <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
            <path d="m3 3 18 18M10.6 10.6a2 2 0 0 0 2.8 2.8M9.9 5.2A11 11 0 0 1 12 5c7 0 10 7 10 7a16 16 0 0 1-3 3.9M6.6 6.6A17 17 0 0 0 2 12s3 7 10 7a11 11 0 0 0 5.4-1.4" />
          </svg>
        )}
      </button>
      <div className="w-px h-4 bg-[var(--separator-color)] mx-0.5" />
      <CanvasZoomControl {...zoomProps} />
    </div>
  );
}

export default memo(CanvasToolbar);
