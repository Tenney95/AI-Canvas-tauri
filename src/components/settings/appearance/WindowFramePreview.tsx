import { useEffect, useEffectEvent, useLayoutEffect, useRef, useState, type PointerEvent, type ReactNode } from 'react';
import { Icon } from '@iconify/react';
import { useT } from '../../../i18n';
import { DEFAULT_FRAME_REFRACTION } from '../../../services/appearance/appearanceDefaults';
import type { AppearanceWindowFrame } from '../../../types';
import { createFramePainter, type FrameScene } from './windowFrameOptics';

type Mode = NonNullable<AppearanceWindowFrame['refractionMode']>;
const modes = [['direct', '直透'], ['refract', '折射']] as const;
const scenes = [['waves', '光带'], ['icons', '图标'], ['lines', '线条']] as const;
const center = { x: 0.5, y: 0.5 };
const clamp = (v: number) => Math.max(0, Math.min(1, v));

export default function WindowFramePreview({ frame, onModeChange, fallback }: {
  frame: AppearanceWindowFrame;
  onModeChange: (mode: Mode) => void;
  fallback: ReactNode;
}) {
  const t = useT();
  const canvas = useRef<HTMLCanvasElement>(null);
  const zoom = useRef<HTMLCanvasElement>(null);
  const handle = useRef<HTMLButtonElement>(null);
  const painter = useRef<ReturnType<typeof createFramePainter>>(null);
  const [scene, setScene] = useState<FrameScene>('waves');
  const [position, setPosition] = useState(center);
  const [compare, setCompare] = useState(false);
  const [unavailable, setUnavailable] = useState(false);
  const drag = useRef<{ id: number; x: number; y: number } | null>(null);
  const mode = compare ? 'direct' : frame.refractionMode ?? 'refract';
  const strength = mode === 'direct' ? 0 : frame.refractionStrength ?? DEFAULT_FRAME_REFRACTION;

  const draw = useEffectEvent(() => {
    const stage = canvas.current;
    const detail = zoom.current;
    const target = handle.current;
    if (!stage || !detail || !target) return;
    try {
      const render = painter.current ??= createFramePainter(stage, detail);
      if (!render) { setUnavailable(true); return; }
      // Use layout coordinates, independent of the dialog's opening transform.
      const x = position.x * (stage.clientWidth - target.offsetWidth);
      const y = position.y * (stage.clientHeight - target.offsetHeight);
      render(scene, frame, { x, y, width: target.offsetWidth, height: target.offsetHeight }, strength);
    } catch {
      // A lost or unavailable drawing context must not prevent editing the frame.
      painter.current = null;
      setUnavailable(true);
    }
  });

  useLayoutEffect(() => {
    if (unavailable) return;
    // Coalesce pointer and slider updates. The preview stays idle between changes.
    const tick = requestAnimationFrame(() => draw());
    return () => cancelAnimationFrame(tick);
  }, [frame.color, frame.opacity, frame.blur, frame.width, frame.radius, scene, position, strength, unavailable]);

  useLayoutEffect(() => {
    if (!canvas.current || !zoom.current || typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(() => draw());
    observer.observe(canvas.current);
    observer.observe(zoom.current);
    return () => observer.disconnect();
  }, [unavailable]);

  useEffect(() => {
    const release = () => { drag.current = null; setCompare(false); };
    window.addEventListener('blur', release);
    return () => window.removeEventListener('blur', release);
  }, []);

  const move = (dx: number, dy: number) => {
    const button = handle.current;
    const stage = canvas.current;
    if (!button || !stage) return;
    const width = Math.max(1, stage.clientWidth - button.offsetWidth);
    const height = Math.max(1, stage.clientHeight - button.offsetHeight);
    setPosition(p => ({ x: clamp(p.x + dx / width), y: clamp(p.y + dy / height) }));
  };
  const onMove = (event: PointerEvent<HTMLButtonElement>) => {
    const current = drag.current;
    if (!current || current.id !== event.pointerId) return;
    move(event.clientX - current.x, event.clientY - current.y);
    current.x = event.clientX;
    current.y = event.clientY;
  };

  return (
    <>
      {unavailable ? fallback : (
        <div className="appearance-frame-preview appearance-frame-lens">
          <canvas ref={canvas} className="appearance-frame-lens__canvas" aria-hidden="true" />
          <button type="button" ref={handle} className="appearance-frame-lens__window"
            aria-keyshortcuts="Space ArrowLeft ArrowRight ArrowUp ArrowDown Home"
            aria-label={t('拖动或按方向键移动预览，按住空格查看直透')}
            style={{
              left: `${position.x * 100}%`, top: `${position.y * 100}%`,
              transform: `translate(${-position.x * 100}%, ${-position.y * 100}%)`,
            }}
            onPointerDown={e => {
              if (!e.isPrimary || e.button !== 0) return;
              e.currentTarget.focus({ preventScroll: true });
              e.currentTarget.setPointerCapture(e.pointerId);
              drag.current = { id: e.pointerId, x: e.clientX, y: e.clientY };
            }}
            onPointerMove={onMove}
            onPointerCancel={() => { drag.current = null; }}
            onLostPointerCapture={() => { drag.current = null; }}
            onBlur={() => setCompare(false)}
            onKeyDown={e => {
              if (e.metaKey || e.ctrlKey || e.altKey) return;
              const step = e.shiftKey ? 10 : 2;
              switch (e.key) {
                case ' ': setCompare(true); break;
                case 'Home': setPosition(center); break;
                case 'ArrowLeft': move(-step, 0); break;
                case 'ArrowRight': move(step, 0); break;
                case 'ArrowUp': move(0, -step); break;
                case 'ArrowDown': move(0, step); break;
                default: return;
              }
              e.preventDefault();
              e.stopPropagation();
            }}
            onKeyUp={e => { if (e.key === ' ') { e.preventDefault(); setCompare(false); } }}
          >
            <span className="appearance-frame-lens__header">
              <Icon icon="mingcute:ai-fill" className="text-brand" width={16} aria-hidden="true" />
              AI Canvas
              <Icon icon="lucide:move" className="ml-auto text-canvas-text-muted" width={14} aria-hidden="true" />
            </span>
            <span className="appearance-frame-lens__detail">
              <canvas ref={zoom} aria-hidden="true" />
              <span>{t('左上角 4×')}</span>
            </span>
          </button>
        </div>
      )}
      <div className="ui-row ui-row--between appearance-frame-lens__choices">
        <div className="ui-segmented ui-segmented--sm" role="group" aria-label={t('外框光效')}>
          {modes.map(([id, label]) => (
            <button key={id} type="button" aria-pressed={mode === id}
              className={`ui-segmented__item ${mode === id ? 'is-active' : ''}`}
              onClick={() => onModeChange(id)}>{t(label)}</button>
          ))}
        </div>
        {!unavailable && <div className="ui-segmented ui-segmented--sm" role="group" aria-label={t('预览底图')}>
          {scenes.map(([id, label]) => (
            <button key={id} type="button" aria-pressed={scene === id}
              className={`ui-segmented__item ${scene === id ? 'is-active' : ''}`}
              onClick={() => setScene(id)}>{t(label)}</button>
          ))}
        </div>}
      </div>
      <p className="ui-hint">{unavailable ? t('当前无法绘制折射预览，主窗仍可调整高光。') : t('拖动预览窗，点击后按住空格对比。预览使用自绘底图。')}</p>
    </>
  );
}
