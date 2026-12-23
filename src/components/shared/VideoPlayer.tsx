/**
 * VideoPlayer — 提供通用视频播放界面与交互。
 */
import { useCallback, useEffect, useLayoutEffect, useRef, useState, type CSSProperties, type VideoHTMLAttributes } from 'react';
import { timeLabel, useVideoPlayerControls } from './useVideoPlayerControls';
import { releaseViewportVideoElement } from './viewportVideoResource';
import { useT } from '../../i18n';
import { useComfyMediaSource } from '../../hooks/useComfyMediaSource';
import { useComfyImageSource } from '../../hooks/useComfyImageSource';
import { shouldLoadNativeComfyMedia } from '../../services/comfyWorkflow/comfyMediaSource';

export interface VideoPlayerMetadata { width: number; height: number; duration: number }
export interface VideoPlayerProps {
  src?: string;
  poster?: string;
  name: string;
  autoPlay?: boolean;
  unavailable?: boolean;
  className?: string;
  /** 小型画布播放器；媒体挂载时机仍由宿主决定。 */
  compact?: boolean;
  active?: boolean;
  durationHint?: number;
  mediaRef?: (video: HTMLVideoElement | null) => void;
  crossOrigin?: VideoHTMLAttributes<HTMLVideoElement>['crossOrigin'];
  onLoadedMetadata?: VideoHTMLAttributes<HTMLVideoElement>['onLoadedMetadata'];
  onPlay?: () => void;
  onPause?: () => void;
  onVolumeChange?: (volume: number, muted: boolean) => void;
  onPosterError?: () => void;
  /** 在当前用户手势中同步挂载媒体；播放请求由播放器接续。 */
  onRequestPlayback?: () => void;
  /** 封面状态下按需挂载媒体以定位，不触发播放。 */
  onRequestSeek?: () => void;
  onFullscreen?: () => void;
  onMetadata?: (metadata: VideoPlayerMetadata) => void;
  onError?: () => void;
  onEnded?: () => void;
  /** 全屏预览宿主可提供关闭入口；普通嵌入不拦截页面 Esc。 */
  onEscape?: () => void;
}

/** 按媒体元素错误分类，不展示可能带有路径或链接的原始 message。 */
function videoErrorMessage(code?: number): string {
  switch (code) {
    case 1: return '视频加载已中止，点击重试';
    case 2: return '视频读取失败，请检查网络或文件';
    case 3: return '视频解码失败：编码不兼容或文件损坏';
    case 4: return '视频格式或编码不兼容';
    default: return '视频加载失败，点击重试';
  }
}

function seekPreview(video: HTMLVideoElement | null, time: number) {
  if (video && video.readyState > 0 && Number.isFinite(video.duration)) video.currentTime = Math.min(time, video.duration);
}

function VideoSeekPreview({ src, time }: { src: string; time: number }) {
  const t = useT();
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const [failed, setFailed] = useState(false);
  useEffect(() => { seekPreview(videoRef.current, time); }, [time, src]);
  useEffect(() => {
    const video = videoRef.current;
    if (video && video.getAttribute('src') !== src) video.src = src;
    return () => releaseViewportVideoElement(video);
  }, [src]);
  return <div className="ui-video-player__seek-preview" aria-hidden="true">
    {failed ? <span className="text-xs text-canvas-text-muted">{t('预览不可用')}</span>
      : <video ref={videoRef} src={src} muted playsInline preload="metadata" tabIndex={-1} onLoadedMetadata={(event) => seekPreview(event.currentTarget, time)} onError={() => setFailed(true)} />}
    <span className="ui-video-player__seek-time">{timeLabel(time)}</span>
  </div>;
}

/** UI Kit 视频播放器：展示源复用宿主媒体通道，生成历史和状态仍由调用方管理。 */
export default function VideoPlayer({ src: source, poster: sourcePoster, name, autoPlay = false, unavailable = false, className = '', compact = false, active = true, durationHint = 0, mediaRef, crossOrigin, onLoadedMetadata, onPlay, onPause, onVolumeChange, onPosterError, onRequestPlayback, onRequestSeek, onFullscreen, onMetadata, onError, onEnded, onEscape }: VideoPlayerProps) {
  const t = useT();
  const [retryingSource, setRetryingSource] = useState(false);
  const failedNativeSource = useRef<string | undefined>(undefined);
  const poster = useComfyImageSource(sourcePoster, onPosterError);
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const errorCallback = useRef(onError);
  useLayoutEffect(() => { errorCallback.current = onError; }, [onError]);
  const bindVideo = useCallback((video: HTMLVideoElement | null) => {
    videoRef.current = video;
    mediaRef?.(video);
  }, [mediaRef]);
  const preferredRate = useRef(1);
  const preferredAudio = useRef({ volume: 1, muted: false });
  const requestedPlayback = useRef<string | undefined>(undefined);
  const stageRef = useRef<HTMLDivElement | null>(null);
  const progressRef = useRef<HTMLDivElement | null>(null);
  const progressInputRef = useRef<HTMLInputElement | null>(null);
  const pendingSeekRef = useRef<{ source: string; time: number } | null>(null);
  const scrubPointerRef = useRef<{ pointerId: number; value: number } | null>(null);
  const finishScrub = useCallback(() => {
    scrubPointerRef.current = null;
    progressRef.current?.classList.remove('is-scrubbing', 'is-scrubbing-forward', 'is-scrubbing-backward');
  }, []);
  const paintProgress = useCallback((video: Pick<HTMLVideoElement, 'duration' | 'currentTime'>, position = video.currentTime) => {
    const duration = Number.isFinite(video.duration) && video.duration > 0 ? video.duration : 0;
    const clamped = Math.min(duration, Math.max(0, position));
    progressRef.current?.style.setProperty('--video-played', `${duration ? clamped / duration * 100 : 0}%`);
    if (progressInputRef.current) progressInputRef.current.value = String(clamped);
  }, []);
  const [playing, setPlaying] = useState(false);
  const [time, setTime] = useState(0);
  const [muted, setMuted] = useState(false);
  const [rate, setRate] = useState(1);
  const [volume, setVolume] = useState(1);
  const [bufferedEnd, setBufferedEnd] = useState(0);
  const [hover, setHover] = useState<{ ratio: number; time: number } | null>(null);
  const [blocked, setBlocked] = useState(false);
  const [failed, setFailed] = useState<{ src: string; message: string; code?: number } | null>(null);
  const src = useComfyMediaSource(active && !retryingSource ? source : undefined, () => {
    failedNativeSource.current = source;
    setFailed({ src: source ?? '', message: videoErrorMessage(2) });
    errorCallback.current?.();
  });
  const failure = failed && (failed.src === src || failed.src === source) ? failed : null;
  // 时长绑定原始来源，暂停释放原生媒体租约后仍可操作进度。
  const [dimensions, setDimensions] = useState<{ source: string; width: number; height: number; duration: number } | null>(null);
  const mediaInfo = dimensions?.source === source ? dimensions : null;
  const knownDuration = mediaInfo?.duration ?? durationHint;
  const duration = Number.isFinite(knownDuration) && knownDuration > 0 ? knownDuration : 0;
  const canSeek = !!source && duration > 0 && (active || !!onRequestSeek);
  const buffered = duration ? Math.min(100, Math.max(time, bufferedEnd) / duration * 100) : 0;
  const handlePlayFailure = useCallback((video: HTMLVideoElement, playbackSource: string, error: unknown) => {
    if (videoRef.current !== video || video.getAttribute('src') !== playbackSource) return;
    const errorName = typeof error === 'object' && error !== null && 'name' in error ? error.name : undefined;
    if (errorName === 'AbortError' && !video.error) return;
    setPlaying(false);
    setBlocked(true);
    if (errorName === 'NotAllowedError' && !video.error) { setFailed(null); return; }
    const code = video.error?.code ?? (errorName === 'NotSupportedError' ? 4 : undefined);
    setFailed({ src: source ?? playbackSource, code, message: videoErrorMessage(code) });
    errorCallback.current?.();
  }, [source]);
  const changeAudio = (nextVolume: number, nextMuted: boolean) => {
    // 音量设置不依赖媒体实例；封面模式或暂停释放实例后仍可调节，下次挂载再应用。
    preferredAudio.current = { volume: nextVolume, muted: nextMuted };
    setVolume(nextVolume);
    setMuted(nextMuted);
    const video = videoRef.current;
    if (video) { video.volume = nextVolume; video.muted = nextMuted; }
    onVolumeChange?.(nextVolume, nextMuted);
  };
  const updateBuffer = (video: HTMLVideoElement) => {
    let end = video.currentTime;
    for (let i = 0; i < video.buffered.length; i++) {
      if (video.buffered.start(i) <= video.currentTime && video.buffered.end(i) >= video.currentTime) end = video.buffered.end(i);
    }
    setBufferedEnd(end);
  };
  const applyPendingSeek = (video: HTMLVideoElement) => {
    const pending = pendingSeekRef.current;
    if (!pending || pending.source !== source || video.readyState === 0 || !Number.isFinite(video.duration) || video.duration <= 0) return;
    video.currentTime = Math.min(video.duration, Math.max(0, pending.time));
    pendingSeekRef.current = null;
    paintProgress(video);
    setTime(video.currentTime);
  };
  const seek = (position: number) => {
    if (!source || !canSeek || !Number.isFinite(position)) return;
    const next = Math.min(duration, Math.max(0, position));
    pendingSeekRef.current = { source, time: next };
    paintProgress({ duration, currentTime: next });
    setTime(next);
    if (!active) onRequestSeek?.();
    if (videoRef.current) applyPendingSeek(videoRef.current);
  };
  const play = () => {
    if (!source) return;
    requestedPlayback.current = undefined;
    if (!active) onRequestPlayback?.();
    // 宿主会在当前手势中同步挂载；此闭包的 src 仍可能是激活前的空值。
    const video = videoRef.current;
    const playbackSource = video?.getAttribute('src') || (active ? src : undefined);
    if (!video || !playbackSource) {
      requestedPlayback.current = shouldLoadNativeComfyMedia(source) ? source : undefined;
      if (failedNativeSource.current === source) {
        failedNativeSource.current = undefined;
        setRetryingSource(true);
      }
      return;
    }
    if (video.error || !video.getAttribute('src')) { video.src = playbackSource; video.load(); }
    void video.play().catch((error: unknown) => handlePlayFailure(video, playbackSource, error));
  };
  const { controlsRef, controlRow, closeMenu } = useVideoPlayerControls({
    stageRef, active, canPlay: !!source, mediaReady: !!src, playing: active && playing,
    rate, muted, volume, time, duration, onFullscreen, onEscape,
    onTogglePlay: () => {
      const video = videoRef.current;
      if (!video || video.paused) play();
      else video.pause();
    },
    onRateChange: (value) => { if (videoRef.current) videoRef.current.playbackRate = value; },
    onAudioChange: changeAudio,
  });

  useEffect(() => () => finishScrub(), [src, active, finishScrub]);

  useEffect(() => {
    if (!retryingSource) return;
    // 先用一次已提交的空来源释放失败请求，再于下一帧重新申请，不重走裸链接。
    const frame = requestAnimationFrame(() => setRetryingSource(false));
    return () => cancelAnimationFrame(frame);
  }, [retryingSource]);

  useEffect(() => {
    const video = videoRef.current;
    if (!video || !src) return;
    let current = true;
    // 清理移除 src，StrictMode 重放时必须重新恢复。
    if (video.getAttribute('src') !== src) video.src = src;
    video.playbackRate = preferredRate.current;
    video.volume = preferredAudio.current.volume;
    video.muted = preferredAudio.current.muted;
    if (autoPlay || requestedPlayback.current === source) {
      requestedPlayback.current = undefined;
      void video.play().catch((error: unknown) => { if (current) handlePlayFailure(video, src, error); });
    }
    return () => { current = false; releaseViewportVideoElement(video); };
  }, [source, src, autoPlay, active, handlePlayFailure]);

  useEffect(() => {
    const video = videoRef.current;
    if (!active || !video || !src) return;
    let frame: number | null = null;
    let mediaTime = video.currentTime;
    let sampledAt = performance.now();
    let visualTime = mediaTime;
    const sync = () => {
      mediaTime = video.currentTime;
      sampledAt = performance.now();
      visualTime = mediaTime;
      paintProgress(video, visualTime);
    };
    const stop = () => {
      if (frame !== null) cancelAnimationFrame(frame);
      frame = null;
      sync();
    };
    const refresh = (now: number) => {
      frame = null;
      if (video.paused || video.ended || video.seeking || video.readyState < 3) { sync(); return; }
      if (scrubPointerRef.current) { frame = requestAnimationFrame(refresh); return; }
      if (video.currentTime !== mediaTime) {
        mediaTime = video.currentTime;
        sampledAt = now;
      }
      // 媒体时钟可能分段更新；按真实倍速补齐采样间隙，最多领先 250ms，避免停滞时持续前进。
      const elapsed = Math.max(0, (now - sampledAt) / 1000);
      const lead = Math.min(0.25, elapsed * video.playbackRate);
      visualTime = Math.min(mediaTime + 0.25, Math.max(visualTime, mediaTime + lead));
      paintProgress(video, visualTime);
      frame = requestAnimationFrame(refresh);
    };
    const start = () => {
      stop();
      if (!video.paused && !video.ended && !video.seeking && video.readyState >= 3) frame = requestAnimationFrame(refresh);
    };
    const resumeEvents = ['playing', 'seeked', 'ratechange', 'canplay'];
    const stopEvents = ['pause', 'ended', 'waiting', 'seeking', 'emptied', 'error'];
    resumeEvents.forEach((event) => video.addEventListener(event, start));
    stopEvents.forEach((event) => video.addEventListener(event, stop));
    video.addEventListener('loadedmetadata', sync);
    start();
    return () => {
      if (frame !== null) cancelAnimationFrame(frame);
      resumeEvents.forEach((event) => video.removeEventListener(event, start));
      stopEvents.forEach((event) => video.removeEventListener(event, stop));
      video.removeEventListener('loadedmetadata', sync);
    };
  }, [src, active, paintProgress]);

  return (
    <div ref={stageRef} className={`ui-video-player [&:fullscreen]:pt-3${compact ? ' ui-video-player--compact' : ''} ${className}`} tabIndex={compact ? 0 : undefined} aria-label={t('{name} 视频播放器', { name })}
      onKeyDown={(event) => {
        if (!canSeek || !['ArrowLeft', 'ArrowRight'].includes(event.key) || event.nativeEvent.isComposing
          || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey || event.defaultPrevented) return;
        const target = event.target as HTMLElement;
        const control = target.closest('input, textarea, select, [contenteditable="true"], [role="menu"], [role="dialog"]');
        if (target !== progressInputRef.current && control && event.currentTarget.contains(control)) return;
        event.preventDefault(); event.stopPropagation();
        const pending = pendingSeekRef.current;
        const video = videoRef.current;
        const position = pending?.source === source ? pending.time : video && video.readyState > 0 ? video.currentTime : time;
        seek(position + (event.key === 'ArrowRight' ? 0.1 : -0.1));
      }}>
        <div className="ui-video-player__view">
        {src && active ? <>
          <video ref={bindVideo} src={src} poster={poster} crossOrigin={crossOrigin} playsInline preload="metadata" aria-label={t('{name} 视频播放', { name })}
            onLoadedMetadata={(event) => {
              const video = event.currentTarget;
              setDimensions({ source: source ?? src, width: video.videoWidth, height: video.videoHeight, duration: video.duration });
              updateBuffer(video);
              onMetadata?.({ width: video.videoWidth, height: video.videoHeight, duration: video.duration });
              onLoadedMetadata?.(event);
              applyPendingSeek(video);
            }}
            onTimeUpdate={(event) => { setTime(event.currentTarget.currentTime); updateBuffer(event.currentTarget); }}
            onProgress={(event) => updateBuffer(event.currentTarget)}
            onPlay={() => { setPlaying(true); setBlocked(false); setFailed(null); onPlay?.(); }}
            onPause={(event) => { setPlaying(false); setTime(event.currentTarget.currentTime); closeMenu(); onPause?.(); }}
            onEnded={(event) => { setPlaying(false); setTime(event.currentTarget.currentTime); onEnded?.(); }}
            onSeeking={(event) => setTime(event.currentTarget.currentTime)}
            onSeeked={(event) => setTime(event.currentTarget.currentTime)}
            onVolumeChange={(event) => {
              const video = event.currentTarget;
              preferredAudio.current = { volume: video.volume, muted: video.muted };
              setMuted(video.muted); setVolume(video.volume);
              onVolumeChange?.(video.volume, video.muted);
            }}
            onRateChange={(event) => { preferredRate.current = event.currentTarget.playbackRate; setRate(event.currentTarget.playbackRate); }}
            onError={(event) => handlePlayFailure(event.currentTarget, src, undefined)} />
          {(blocked || failure) && <button type="button" className="ui-btn ui-video-player__retry max-w-[calc(100%_-_1rem)]" onClick={play}
            aria-label={failure ? t('{reason}，重试播放', { reason: t(failure.message) }) : t('点击播放')}
            title={failure?.code === 3 || failure?.code === 4 ? t('建议使用 H.264 编码的 MP4；点击重试播放') : undefined}>
            <span className="whitespace-normal">{failure ? t(failure.message) : t('点击播放')}</span>
          </button>}
        </> : source && poster && !failure ? <img src={poster} alt="" draggable={false} onError={onPosterError} />
          : source && !active && (failure || !unavailable) ? <button type="button" className="ui-btn ui-btn--ghost nodrag nopan max-w-full whitespace-normal"
            aria-label={failure ? t('{reason}，重试播放', { reason: t(failure.message) }) : t('点击播放')}
            onPointerDown={(event) => event.stopPropagation()} onDoubleClick={(event) => event.stopPropagation()}
            onClick={(event) => { event.stopPropagation(); play(); }}>{failure ? t(failure.message) : t('点击播放')}</button>
          : <p role="status" className="text-xs text-canvas-text-muted">{failure ? t(failure.message) : unavailable ? t('视频不可用') : t('加载视频…')}</p>}
        </div>
        <div ref={controlsRef} className={`ui-video-player__controls nodrag nopan ${compact ? 'p-2' : 'p-3'}`} aria-label={t('视频播放控件')}
          onPointerDown={(event) => event.stopPropagation()} onClick={(event) => event.stopPropagation()} onDoubleClick={(event) => event.stopPropagation()}>
          <div ref={progressRef} className="ui-video-player__progress" style={{ '--video-buffered': `${buffered}%` } as CSSProperties}
            onPointerMove={(event) => {
              if (!active || compact || !duration || !src || event.pointerType === 'touch') return;
              const bounds = event.currentTarget.getBoundingClientRect();
              const ratio = Math.max(0, Math.min(1, (event.clientX - bounds.left) / Math.max(1, bounds.width)));
              setHover({ ratio, time: Math.round(ratio * duration * 5) / 5 });
            }} onPointerLeave={() => setHover(null)}>
          <div className="ui-video-player__progress-track" aria-hidden="true"><span className="ui-video-player__progress-empty" /><span className="ui-video-player__progress-buffer" /><span className="ui-video-player__progress-played" /></div>
          {duration > 0 && <span className="ui-video-player__progress-marker" aria-hidden="true" />}
          <input ref={progressInputRef} type="range" data-native-range className="ui-video-player__range-hit" min={0} max={duration || 1} step={0.01} defaultValue={0} disabled={!canSeek}
            aria-label={t('播放进度')} aria-valuetext={`${timeLabel(time)} / ${timeLabel(duration)}`}
            onPointerDown={(event) => {
              if (event.button !== 0 || event.currentTarget.disabled || scrubPointerRef.current) return;
              scrubPointerRef.current = { pointerId: event.pointerId, value: Number(event.currentTarget.value) };
              progressRef.current?.classList.add('is-scrubbing');
              event.currentTarget.setPointerCapture(event.pointerId);
            }}
            onPointerUp={(event) => { if (scrubPointerRef.current?.pointerId === event.pointerId) finishScrub(); }}
            onPointerCancel={finishScrub} onLostPointerCapture={finishScrub} onBlur={finishScrub}
            onChange={(event) => {
              const position = Number(event.currentTarget.value);
              const scrub = scrubPointerRef.current;
              if (scrub && position !== scrub.value) {
                progressRef.current?.classList.toggle('is-scrubbing-forward', position > scrub.value);
                progressRef.current?.classList.toggle('is-scrubbing-backward', position < scrub.value);
                scrub.value = position;
              }
              seek(position);
            }} />
          {hover && src && <div className="ui-video-player__seek-anchor" style={{ '--video-hover': `${hover.ratio * 100}%` } as CSSProperties}><VideoSeekPreview key={src} src={src} time={hover.time} /></div>}
          </div>
          {controlRow}
        </div>
      </div>
  );
}
