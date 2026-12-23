import { useEffect, useLayoutEffect, useRef, useState, type CSSProperties, type ReactNode, type RefObject } from 'react';
import { Icon } from '@iconify/react';
import { useT } from '../../i18n';

export function timeLabel(seconds: number): string {
  const value = Number.isFinite(seconds) && seconds > 0 ? Math.floor(seconds) : 0;
  return `${Math.floor(value / 60)}:${String(value % 60).padStart(2, '0')}`;
}

interface VideoPlayerControls {
  stageRef: RefObject<HTMLElement | null>;
  active: boolean;
  canPlay: boolean;
  mediaReady: boolean;
  playing: boolean;
  rate: number;
  muted: boolean;
  volume: number;
  time: number;
  duration: number;
  onTogglePlay: () => void;
  onRateChange: (rate: number) => void;
  onAudioChange: (volume: number, muted: boolean) => void;
  onFullscreen?: () => void;
  onEscape?: () => void;
  endContent?: ReactNode;
}

/** Both media and live previews own their playback clocks, timeline and fullscreen stage. */
export function useVideoPlayerControls({
  stageRef, active, canPlay, mediaReady, playing, rate, muted, volume, time, duration,
  onTogglePlay, onRateChange, onAudioChange: changeAudio, onFullscreen, onEscape, endContent,
}: VideoPlayerControls) {
  const t = useT();
  const claimedEscape = useRef(false);
  const controlsRef = useRef<HTMLDivElement | null>(null);
  const popupRef = useRef<HTMLDivElement | null>(null);
  const [menu, setMenu] = useState<'speed' | 'time' | null>(null);
  const [remainingTime, setRemainingTime] = useState(false);
  const [fullscreenError, setFullscreenError] = useState(false);
  const silent = muted || volume === 0;

  const fullscreen = () => {
    setFullscreenError(false);
    if (onFullscreen && !document.fullscreenElement) { onFullscreen(); return; }
    const operation = document.fullscreenElement ? document.exitFullscreen?.() : stageRef.current?.requestFullscreen?.();
    if (operation) void operation.catch(() => setFullscreenError(true));
    else setFullscreenError(true);
  };

  // 子播放器先登记释放键处理，避免蒙层把收起菜单或退出原生全屏的 Esc 当成关闭预览。
  useLayoutEffect(() => {
    if (!active) return;
    const release = (event: KeyboardEvent) => {
      if (document.querySelector('.reference-content-preview') && !stageRef.current?.closest('.reference-content-preview')) {
        claimedEscape.current = false;
        return;
      }
      if (event.key === 'Escape' && claimedEscape.current) {
        claimedEscape.current = false;
        event.stopImmediatePropagation();
      }
    };
    window.addEventListener('keyup', release, true);
    return () => window.removeEventListener('keyup', release, true);
  }, [active, stageRef]);

  useEffect(() => {
    if (!active) return;
    const keyboard = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.isComposing) return;
      // 顶层引用预览独占键盘；背景资源库播放器不能因监听顺序抢先关闭。
      if (document.querySelector('.reference-content-preview') && !stageRef.current?.closest('.reference-content-preview')) return;
      // 仅处理自己的全屏或菜单；嵌入页面时不抢占其他组件的 Esc。
      const fullscreenElement = document.fullscreenElement;
      if (fullscreenElement) {
        if (fullscreenElement === stageRef.current || stageRef.current?.contains(fullscreenElement)) {
          claimedEscape.current = true;
          event.stopImmediatePropagation();
        }
        return;
      }
      if (!onEscape && !stageRef.current?.contains(event.target as Node)) return;
      if (!menu && !onEscape) return;
      event.preventDefault(); event.stopImmediatePropagation();
      claimedEscape.current = true;
      if (menu) { setMenu(null); controlsRef.current?.querySelector<HTMLButtonElement>(`[data-video-${menu}-trigger]`)?.focus(); }
      else onEscape?.();
    };
    window.addEventListener('keydown', keyboard, true);
    return () => window.removeEventListener('keydown', keyboard, true);
  }, [onEscape, menu, active, stageRef]);

  useEffect(() => {
    if (!menu) return;
    popupRef.current?.querySelector<HTMLElement>(menu === 'speed' ? 'input' : '[aria-checked="true"]')?.focus();
    const outside = (event: PointerEvent) => {
      // 按钮等交互目标先完成自己的点击；例如关闭预览不应被收起菜单打断。
      if (event.target instanceof Element && event.target.closest('button, a, input, select, textarea')) return;
      if (!controlsRef.current?.contains(event.target as Node)) setMenu(null);
    };
    window.addEventListener('pointerdown', outside, true);
    return () => window.removeEventListener('pointerdown', outside, true);
  }, [menu]);

  const controlRow = (
    <>
      <div className="ui-video-player__control-row">
        <div className="ui-video-player__control-left">
          <button type="button" className="ui-btn ui-btn--ghost ui-video-player__control" aria-label={playing ? t('暂停视频') : t('播放视频')} disabled={!canPlay}
            onClick={onTogglePlay}><Icon icon={playing ? 'lucide:pause' : 'lucide:play'} className="ui-video-player__play-icon" aria-hidden="true" /></button>
          <div className="ui-video-player__control-anchor">
            <button type="button" className="ui-btn ui-btn--ghost ui-video-player__control ui-video-player__speed-trigger" data-video-speed-trigger
              aria-label={t('播放速度')} aria-haspopup="dialog" aria-expanded={menu === 'speed'} disabled={!mediaReady || !active} onClick={() => setMenu(menu === 'speed' ? null : 'speed')}>{rate}×</button>
            {menu === 'speed' && <div ref={popupRef} className="ui-menu ui-menu--up ui-video-player__speed-popover p-3" role="dialog" aria-label={t('播放速度设置')}>
              <h2 className="pb-3 text-sm font-semibold text-canvas-text">{t('播放速度')}</h2>
              <div className="ui-video-player__speed-options">{[0.25, 0.5, 0.75, 1, 1.25, 1.5, 1.75, 2].map((value) => <button type="button" key={value}
                className={`ui-btn ui-btn--ghost ui-video-player__speed-option${rate === value ? ' is-selected' : ''}`} aria-label={t('{rate} 倍速', { rate: value })} aria-pressed={rate === value}
                onClick={() => onRateChange(value)}>{value}</button>)}</div>
              <div className="ui-video-player__value-track" style={{ '--video-value': `${(rate - 0.25) / 1.75 * 100}%` } as CSSProperties}><span aria-hidden="true" className="ui-video-player__value-fill" /><span aria-hidden="true" className="ui-video-player__value-marker" />
                <input className="ui-video-player__range-hit" type="range" data-native-range min={0.25} max={2} step={0.25} value={rate} aria-label={t('调整播放速度')}
                  onChange={(event) => onRateChange(Number(event.currentTarget.value))} />
              </div>
            </div>}
          </div>
          <div className="ui-video-player__volume">
            <button type="button" className="ui-btn ui-btn--ghost ui-video-player__control" aria-label={silent ? t('取消静音') : t('静音视频')} disabled={!mediaReady}
              onClick={() => changeAudio(silent && !volume ? 1 : volume, !silent)}><Icon icon={silent ? 'lucide:volume-x' : 'lucide:volume-2'} aria-hidden="true" /></button>
            <input className="ui-slider ui-video-player__volume-track" type="range" min={0} max={1} step={0.01} value={silent ? 0 : volume} aria-label={t('视频音量')} disabled={!mediaReady}
              style={{ '--range-progress': `${silent ? 0 : volume * 100}%` } as CSSProperties}
              onChange={(event) => { const nextVolume = Number(event.currentTarget.value); changeAudio(nextVolume, nextVolume === 0); }} />
          </div>
        </div>
        <div className="ui-video-player__time-format ui-video-player__control-anchor">
          <time className="text-sm font-medium tabular-nums text-canvas-text">{remainingTime ? `-${timeLabel(duration - time)}` : timeLabel(time)} / {timeLabel(duration)}</time>
          <button type="button" className="ui-btn ui-btn--ghost ui-video-player__control ui-video-player__time-trigger" data-video-time-trigger aria-label={t('时间显示格式')} aria-haspopup="menu" aria-expanded={menu === 'time'} onClick={() => setMenu(menu === 'time' ? null : 'time')}><Icon icon="lucide:chevron-down" aria-hidden="true" /></button>
          {menu === 'time' && <div ref={popupRef} className="ui-menu ui-menu--up ui-video-player__time-popover" role="menu" aria-label={t('时间显示格式选项')}
            onKeyDown={(event) => {
              if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) return;
              const options = Array.from(event.currentTarget.querySelectorAll<HTMLButtonElement>('[role="menuitemradio"]'));
              const index = options.indexOf(event.target as HTMLButtonElement);
              const next = event.key === 'Home' ? 0 : event.key === 'End' ? options.length - 1 : (index + (event.key === 'ArrowDown' ? 1 : -1) + options.length) % options.length;
              event.preventDefault(); event.stopPropagation(); options[next]?.focus();
            }}>
            {[false, true].map((value) => <button type="button" key={String(value)} className={`ui-menu__item${remainingTime === value ? ' is-active' : ''}`} role="menuitemradio" aria-checked={remainingTime === value}
              onClick={() => { setRemainingTime(value); setMenu(null); controlsRef.current?.querySelector<HTMLButtonElement>('[data-video-time-trigger]')?.focus(); }}>{value ? t('剩余时间 / 总时长') : t('已播放 / 总时长')}</button>)}
          </div>}
        </div>
        <div className="flex items-center justify-end gap-2">
          {endContent}
          <button type="button" className="ui-btn ui-btn--ghost ui-video-player__control ui-video-player__fullscreen-control" aria-label={t('全屏播放视频')} onClick={fullscreen}><Icon icon="lucide:expand" aria-hidden="true" /></button>
        </div>
      </div>
      {fullscreenError && <p role="status" className="pt-2 text-xs text-canvas-text-secondary">{t('此窗口暂不支持播放器全屏')}</p>}
    </>
  );
  return { controlsRef, controlRow, closeMenu: () => setMenu(null) };
}
