import { lazy, Suspense, useId, type ReactElement } from 'react';
import { useReducedMotion } from 'framer-motion';
import type { MaskFn } from '../../vendor/generation-effects/metal-fx/src';
import { METASO_MARK_GEOMETRY } from './metasoMarkGeometry';
import LazyLoadBoundary from './LazyLoadBoundary';
import { PROVIDER_BADGE_MOTION_RATE } from './providerBadgeMetal';

const MetalFx = lazy(() => import('../../vendor/generation-effects/metal-fx/src').then((module) => ({ default: module.MetalFx })));
const SIZES = { small: 13, medium: 16, large: 21 };
const { x, y, width, height, paths, gradient } = METASO_MARK_GEOMETRY;

const mask: MaskFn = (ctx, w, h) => {
  const scale = Math.min(w / width, h / height);
  ctx.save();
  ctx.translate((w - width * scale) / 2 - x * scale, (h - height * scale) / 2 - y * scale);
  ctx.scale(scale, scale);
  // MetalFx composites with destination-in: paint the entire silhouette in one operation.
  ctx.fill(new Path2D(paths.join(' ')));
  ctx.restore();
};

function MetasoMetalMark({ mark, theme }: {
  mark: ReactElement;
  theme: 'dark' | 'light';
}) {
  const reduceMotion = useReducedMotion();
  if (reduceMotion || typeof Path2D === 'undefined') return mark;
  return (
    <LazyLoadBoundary label="秘塔模型图标" errorFallback={mark}>
      <Suspense fallback={mark}>
        <MetalFx
          aria-hidden="true"
          className="ui-metaso-metal-mark"
          disableGlow
          mask={mask}
          preset={theme === 'light' ? 'silver' : 'chromatic'}
          shaderScale={2.1}
          strength={0.96}
          motionRate={PROVIDER_BADGE_MOTION_RATE}
          style={{ background: 'transparent' }}
          theme={theme}
        >{mark}</MetalFx>
      </Suspense>
    </LazyLoadBoundary>
  );
}

export function MetasoMark({ size, metal = false, theme = 'dark' }: {
  size: keyof typeof SIZES;
  metal?: boolean;
  theme?: 'dark' | 'light';
}) {
  const gradientId = useId();
  const mark = (
    <svg aria-hidden="true" focusable="false" width={SIZES[size]} height={SIZES[size]} viewBox={`${x} ${y} ${width} ${height}`}>
      {!metal && (
        <defs>
          <linearGradient id={gradientId} gradientUnits="userSpaceOnUse" {...gradient.vector}>
            {gradient.stops.map(([offset, color]) => <stop key={offset} offset={offset} stopColor={color} />)}
          </linearGradient>
        </defs>
      )}
      {paths.map((d, index) => <path key={d} d={d}
        fill={metal ? 'currentColor' : index === gradient.pathIndex ? `url(#${gradientId})` : '#2050c9'}
        fillRule="evenodd" />)}
    </svg>
  );
  return metal ? <MetasoMetalMark mark={mark} theme={theme} /> : mark;
}
