import { useEffect, useLayoutEffect, useRef, useState, type CSSProperties, type ReactNode } from 'react';
import { Icon } from '@iconify/react';
import type { CinemaScene } from '../../types/directorCinema';
import { CINEMA_FPS } from '../../services/director/cinema/schema';
import { createCinemaRenderer, type CinemaBounds, type CinemaRenderer } from '../../services/director/cinema/renderer';
import { useT } from '../../i18n';
import type { CinemaEditor } from './useCinemaEditor';

function timecode(frame: number) {
  const pad = (value: number) => String(value).padStart(2, '0');
  return `00:${pad(Math.floor(frame / CINEMA_FPS))}:${pad(frame % CINEMA_FPS)}`;
}

// Use the same GPU resources and camera as the viewport. No additional contexts or network images.
function makeStrip(renderer: CinemaRenderer, scene: CinemaScene, strip: HTMLCanvasElement) {
  const ctx = strip.getContext('2d');
  if (!ctx) return;
  const frames = 18, cell = 98, ratio = scene.aspectRatio === '2.39:1' ? 2.39 : 16 / 9;
  const width = Math.round(cell * ratio), start = (width - cell) / 2;
  strip.width = frames * cell;
  strip.height = cell;
  for (let i = 0; i < frames; i++) {
    renderer.draw((i + 0.5) * scene.duration / frames, width, cell);
    ctx.drawImage(renderer.canvas, start, 0, cell, cell, i * cell, 0, cell, cell);
  }
}

function Filmstrip({ editor, strip }: { editor: CinemaEditor; strip: React.RefObject<HTMLCanvasElement | null> }) {
  const t = useT();
  const { frame, count, seek, ready, locked } = editor;
  const seconds = count / CINEMA_FPS;
  const step = seconds <= 7 ? 1 : seconds <= 13 ? 2 : 3;
  const stops = Array.from({ length: Math.ceil(seconds / step) }, (_, i) => i * step)
    .filter((n) => seconds - n > 0.7).concat(seconds);
  return (
    <div className="cinema-strip" style={{ '--cinema-head': `${100 * frame / (count - 1)}%` } as CSSProperties}>
      <div className="cinema-ruler" aria-hidden="true">
        {stops.map((n) => <span key={n} style={{ left: `${n / seconds * 100}%` }}>{Number(n.toFixed(2))}s</span>)}
      </div>
      <canvas ref={strip} aria-hidden="true" />
      <i className="cinema-playhead" aria-hidden="true" />
      <input type="range" min={0} max={count - 1} step={1} value={frame} disabled={!ready || locked}
        aria-label={t('镜头时间轴')} aria-valuetext={t('第 {n} 帧', { n: frame + 1 })}
        onPointerDown={() => seek(frame)} onChange={(event) => seek(event.currentTarget.valueAsNumber)} />
    </div>
  );
}

export default function DirectorCinemaViewport({ editor, scene, children }: {
  editor: CinemaEditor; scene: CinemaScene; children?: ReactNode;
}) {
  const t = useT();
  const surface = useRef<HTMLDivElement>(null);
  const strip = useRef<HTMLCanvasElement>(null);
  const engine = useRef<CinemaRenderer | null>(null);
  const [bounds, setBounds] = useState<CinemaBounds | null>(null);
  const [size, setSize] = useState({ w: 0, h: 0 });
  const { ready, playing, frame, target, preview, setDisplay, locked, count } = editor;
  const exporting = editor.progress !== null;
  const selected = playing || preview || exporting || editor.trial ? undefined : target ?? undefined;
  const [failure, setFailure] = useState<CinemaScene>();
  const [attempt, setAttempt] = useState(0);
  const shot = useRef({ frame, selected, size });
  useLayoutEffect(() => { shot.current = { frame, selected, size }; }, [frame, selected, size]);

  useEffect(() => {
    const mount = surface.current!;
    const canvas = document.createElement('canvas');
    canvas.setAttribute('aria-hidden', 'true');
    mount.append(canvas);
    const observer = new ResizeObserver(([entry]) => {
      const { width, height } = entry.contentRect;
      setSize({ w: Math.round(width), h: Math.round(height) });
    });
    observer.observe(mount);
    try { engine.current = createCinemaRenderer(canvas); }
    catch { engine.current = null; }
    return () => {
      observer.disconnect();
      engine.current?.dispose();
      engine.current = null;
      canvas.remove();
    };
  }, [attempt]);

  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    const renderer = engine.current;
    void (async () => {
      if (!renderer) throw new Error('WebGL 2');
      const backend = await renderer.load(scene, signal);
      signal.throwIfAborted();
      if (strip.current) makeStrip(renderer, scene, strip.current);
      // Capture is redrawn without the selection pass. Immediately restore the live view.
      const capture = async (output: AbortSignal) => {
        output.throwIfAborted();
        signal.throwIfAborted();
        const { frame: n, selected: active } = shot.current;
        const { width, height } = renderer.canvas;
        try {
          renderer.draw(n / CINEMA_FPS, 1920, 1080);
          return renderer.canvas.toDataURL('image/png');
        } finally {
          renderer.draw(n / CINEMA_FPS, width, height, active);
        }
      };
      const soundtrack = import('../../services/director/cinema/audio').then((audio) => audio.cinemaSoundtrack(scene, signal));
      // An unused preview can be closed during mixing. Playback and export handle errors if they consume it.
      void soundtrack.catch(() => undefined);
      const movie = async (output: AbortSignal, progress: (ratio: number) => void) => {
        const active = AbortSignal.any([signal, output]);
        const [video, sound] = await Promise.all([import('../../services/director/cinema/video'), soundtrack]);
        active.throwIfAborted();
        return video.renderCinemaVideo(renderer, scene, sound, active, progress);
      };
      setFailure(undefined);
      const snapshot = (output: AbortSignal) => renderer.cyclesSnapshot(AbortSignal.any([signal, output]));
      setDisplay({ scene, backend, capture, soundtrack, movie, snapshot });
    })().catch(() => {
      if (!signal.aborted) { setFailure(scene); setDisplay(undefined); }
    });
    return () => {
      controller.abort();
      setDisplay((previous) => previous?.scene === scene ? undefined : previous);
    };
  }, [scene, setDisplay, attempt]);

  useLayoutEffect(() => {
    if (exporting || !ready || !size.w || !size.h || !engine.current) return;
    const renderer = engine.current;
    const request = requestAnimationFrame(() => {
      const width = Math.min(playing ? 1024 : 1600, Math.round(size.w * Math.min(devicePixelRatio, 1.5)));
      try {
        const rect = renderer.draw(frame / CINEMA_FPS, width, Math.round(width * size.h / size.w), selected);
        setBounds(rect);
      } catch {
        setFailure(scene);
        setDisplay(undefined);
      }
    });
    return () => cancelAnimationFrame(request);
  }, [size, ready, frame, selected, playing, scene, setDisplay, exporting]);

  const centerX = bounds ? (bounds.left + bounds.right) * 0.5 : 0.5;
  const bottom = bounds ? bounds.bottom * size.h + 14 : size.h;
  const above = !!bounds && bottom + 146 > size.h && bounds.top * size.h > 160;
  const top = above ? bounds.top * size.h - 14 : Math.max(5, Math.min(bottom, size.h - 152));
  const dock = size.h < 275 || size.w < 490 || !bounds;
  const style = { '--cinema-x': `${centerX * 100}%`, '--cinema-y': `${top}px` } as CSSProperties;
  return (
    <section className="cinema-player" aria-label={t('镜头预览')}>
      <div className="cinema-matte">
        <div className="cinema-picture" style={{ '--cinema-ratio': !exporting && scene.aspectRatio === '2.39:1' ? 2.39 : 16 / 9 } as CSSProperties}>
          <div ref={surface} className="cinema-canvas" data-ready={ready} data-frame={frame} onClick={(event) => {
            const rect = event.currentTarget.getBoundingClientRect();
            editor.select(engine.current?.pick((event.clientX - rect.x) / rect.width, (event.clientY - rect.y) / rect.height) ?? null);
          }} />
          {editor.trial && <>
            <img className="cinema-trial" src={editor.trial} draggable={false}
              alt={t('Cycles 精渲 · 第 {n} 帧', { n: frame + 1 })} />
            <button type="button" className="cinema-flag cinema-live" onClick={editor.dismissTrial}
              disabled={locked} aria-label={t('返回实时预览')}>
              <Icon icon="lucide:arrow-left" width={14} />{t('返回实时预览')}
            </button>
          </>}
          {ready && selected && bounds && (
            <div className="cinema-corners" aria-hidden="true" style={{
              left: `${bounds.left * 100}%`, top: `${bounds.top * 100}%`,
              width: `${(bounds.right - bounds.left) * 100}%`, height: `${(bounds.bottom - bounds.top) * 100}%`,
            }}><i /><i /><i /><i /></div>
          )}
          {preview && ready && <div className="cinema-flag">{preview.original ? t('原版') : t('候选')}</div>}
          {selected && ready && !dock && <div className={`cinema-anchor${above ? ' is-above' : ''}`} style={style}>{children}</div>}
        </div>
        {!ready && <div className="cinema-loading" role="status">
          {failure === scene ? <>
            {t('画面载入失败，请检查 WebGL 2 支持')}
            <button type="button" className="ui-btn ui-btn--sm" onClick={() => {
              setFailure(undefined); setAttempt((n) => n + 1);
            }}>{t('重试')}</button>
          </> : <><span className="ui-spinner" />{t('正在构建电影画面')}</>}
        </div>}
      </div>
      {selected && ready && dock && <div className="cinema-dock">{children}</div>}
      <div className="cinema-transport">
        <button className="ui-icon-btn" type="button" aria-label={t('上一帧')} title={t('上一帧')}
          disabled={!ready || locked || !frame} onClick={() => editor.seek(frame - 1)}><Icon icon="lucide:step-back" /></button>
        <button className="ui-icon-btn cinema-play" type="button" aria-label={playing ? t('暂停') : t('播放')}
          disabled={!ready || locked} onClick={editor.play}>
          <Icon icon={playing ? 'lucide:pause' : 'lucide:play'} width={17} />
        </button>
        <button className="ui-icon-btn" type="button" aria-label={t('下一帧')} title={t('下一帧')}
          disabled={!ready || locked || frame >= count - 1} onClick={() => editor.seek(frame + 1)}><Icon icon="lucide:step-forward" /></button>
        <button className="ui-icon-btn" type="button" disabled={!ready || locked} aria-pressed={editor.muted}
          aria-label={t('预览静音')} title={editor.muted ? t('开启预览声音') : t('预览静音')} onClick={editor.toggleMute}>
          <Icon icon={editor.muted ? 'lucide:volume-x' : 'lucide:volume-2'} />
        </button>
        <output className="cinema-time">{timecode(frame)} <span>/ {timecode(count)}</span></output>
        <span className="cinema-spacer" />
        <span className="ui-hint cinema-hint">{editor.trial ? t('Cycles 精渲 · 第 {n} 帧', { n: frame + 1 }) : exporting ? t('1080p · 24 fps · 立体声') : preview ? t('拖动时间轴检查其他帧') : t('点画面选对象，再点选部件 · 空格播放')}</span>
        <span className="cinema-spacer" />
        <span className="ui-hint tabular-nums">{t('第 {n} 帧', { n: frame + 1 })}</span>
      </div>
      <Filmstrip editor={editor} strip={strip} />
    </section>
  );
}
