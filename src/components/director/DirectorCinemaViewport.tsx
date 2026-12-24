import { useEffect, useLayoutEffect, useRef, useState, type CSSProperties, type ReactNode } from 'react';
import { Icon } from '@iconify/react';
import type { CinemaScene, CinemaTarget } from '../../types/directorCinema';
import { CINEMA_FPS, cinemaSelection } from '../../services/director/cinema/schema';
import { createCinemaRenderer, type CinemaBounds, type CinemaRenderer } from '../../services/director/cinema/renderer';
import { useT } from '../../i18n';
import { useVideoPlayerControls } from '../shared/useVideoPlayerControls';
import type { CinemaEditor } from './useCinemaEditor';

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

interface SelectionBounds extends CinemaBounds {
  pinX: number;
  pinY: number;
}

// A group (e.g. two wings) can have empty space or another part in the middle.
// Probe a bounded set of points with the same picker as canvas clicks, only for paused selections.
function locateSelection(renderer: CinemaRenderer, rect: CinemaBounds | null, target: CinemaTarget): SelectionBounds | null {
  if (!rect || rect.right <= rect.left || rect.bottom <= rect.top) return null;
  const w = rect.right - rect.left;
  const h = rect.bottom - rect.top;
  for (const [u, v] of [
    [0.5, 0.4], [0.5, 0.6], [0.4375, 0.4], [0.5625, 0.4],
    [0.25, 0.5], [0.75, 0.5], [0.25, 0.7], [0.75, 0.3], [0.25, 0.3], [0.75, 0.7],
  ]) {
    const pinX = rect.left + w * u;
    const pinY = rect.top + h * v;
    const hit = renderer.pick(pinX, pinY);
    if (hit?.actorId === target.actorId && (!target.partId || hit.partId === target.partId)) {
      return { ...rect, pinX, pinY };
    }
  }
  return { ...rect, pinX: rect.left + w / 2, pinY: rect.top };
}

function SelectionLabel({ name, frame, bounds, size, headroom }: {
  name: string; frame: number; bounds: SelectionBounds | null; size: { w: number; h: number }; headroom: number;
}) {
  const x = (bounds?.pinX ?? 0.5) * size.w;
  const top = bounds ? bounds.top * size.h : 0;
  const pinY = (bounds?.pinY ?? 0) * size.h;
  // Use the upper letterbox first. With no headroom, point sideways from the wider side.
  const labelY = Math.max(5 - headroom, top - 56);
  const sideways = bounds && pinY < labelY + 34;
  const margin = Math.min(104, size.w / 4);
  const offset = sideways ? (x < size.w / 2 ? 124 : -124) : -24;
  const labelX = Math.max(margin, Math.min(size.w - margin, x + offset));
  return <>
    {bounds && <svg className="cinema-selection-leader" aria-hidden="true">
      <line className="cinema-selection-line" x1={labelX} y1={labelY + (sideways ? 13 : 25)} x2={x} y2={pinY} />
      <circle cx={x} cy={pinY} r={2.5} />
    </svg>}
    <div className="cinema-selection-label" style={{ left: labelX, top: labelY }}>
      <strong className="truncate">{name}</strong>
      <span className="tabular-nums">{(frame / CINEMA_FPS).toFixed(2)}s</span>
    </div>
  </>;
}

export default function DirectorCinemaViewport({ editor, scene, children }: {
  editor: CinemaEditor; scene: CinemaScene; children?: ReactNode;
}) {
  const t = useT();
  const stageRef = useRef<HTMLElement>(null);
  const areaRef = useRef<HTMLDivElement>(null);
  const surface = useRef<HTMLDivElement>(null);
  const strip = useRef<HTMLCanvasElement>(null);
  const engine = useRef<CinemaRenderer | null>(null);
  const [bounds, setBounds] = useState<SelectionBounds | null>(null);
  const [size, setSize] = useState({ w: 0, h: 0 });
  const [area, setArea] = useState({ w: 0, h: 0 });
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
    const observer = new ResizeObserver((entries) => {
      for (const entry of entries) {
        const { width, height } = entry.contentRect;
        const update = entry.target === mount ? setSize : setArea;
        update({ w: Math.round(width), h: Math.round(height) });
      }
    });
    observer.observe(mount);
    observer.observe(areaRef.current!);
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
        setBounds(selected ? locateSelection(renderer, rect, selected) : null);
      } catch {
        setFailure(scene);
        setDisplay(undefined);
      }
    });
    return () => cancelAnimationFrame(request);
  }, [size, ready, frame, selected, playing, scene, setDisplay, exporting]);

  const { controlsRef, controlRow } = useVideoPlayerControls({
    stageRef, active: true, canPlay: ready && !locked, mediaReady: ready && !locked,
    playing, rate: editor.rate, volume: editor.volume, muted: editor.muted,
    time: frame === count - 1 ? scene.duration : frame / CINEMA_FPS,
    duration: scene.duration,
    onTogglePlay: editor.play, onAudioChange: editor.changeAudio, onRateChange: editor.changeRate,
    endContent: <span className="cinema-frame ui-hint tabular-nums">
      {editor.trial ? t('Cycles 精渲 · 第 {n} 帧', { n: frame + 1 }) : t('第 {n} 帧', { n: frame + 1 })}
    </span>,
  });

  const ratio = !exporting && scene.aspectRatio === '2.39:1' ? 2.39 : 16 / 9;
  const selection = selected && ready ? cinemaSelection(scene, selected) : null;
  // Base docking on the unoccupied stage. Docking shrinks the picture itself.
  const pictureHeight = Math.min(area.h, area.w / ratio);
  const spaceBelow = area.h / 2 + (0.5 - (bounds?.bottom ?? 1)) * pictureHeight;
  const dock = !bounds || spaceBelow < 148;
  const anchor = bounds && !dock ? {
    '--cinema-x': `${((bounds.left + bounds.right) / 2 - 0.5) * size.w}px`,
    '--cinema-y': `${(bounds.bottom - 0.5) * size.h + 18}px`,
  } as CSSProperties : undefined;
  return (
    <section ref={stageRef} className="cinema-player" aria-label={t('镜头预览')}>
      <div className="cinema-stage" ref={areaRef}>
        <div className="cinema-matte">
          <div className="cinema-picture" style={{ '--cinema-ratio': ratio } as CSSProperties}>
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
            {selection && <SelectionLabel name={t(selection.part?.name ?? selection.actor.name)}
              frame={frame} bounds={bounds} size={size} headroom={dock ? 0 : Math.max(0, (area.h - size.h) / 2)} />}
          </div>
          {!ready && <div className="cinema-loading" role="status">
            {failure === scene ? <>
              {scene.actors.some((a) => a.model) ? t('画面载入失败，请检查模型文件、版本或网格大小') : t('画面载入失败，请检查 WebGL 2 支持')}
              <button type="button" className="ui-btn ui-btn--sm" onClick={() => {
                setFailure(undefined); setAttempt((n) => n + 1);
              }}>{t('重试')}</button>
            </> : <><span className="ui-spinner" />{t('正在构建电影画面')}</>}
          </div>}
        </div>
        {selection && <div className={dock ? 'cinema-dock' : 'cinema-anchor'} style={anchor}>{children}</div>}
      </div>
      <div ref={controlsRef} className="cinema-transport ui-video-player__controls" aria-label={t('视频播放控件')}>
        {controlRow}
      </div>
      <Filmstrip editor={editor} strip={strip} />
    </section>
  );
}
