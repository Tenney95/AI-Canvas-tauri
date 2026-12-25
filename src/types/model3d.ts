import { cinemaBinding, type CinemaBinding } from './cinemaLibrary';
import type { Vec3 } from './directorCinema';

export function isModelImageSource(type: string | undefined) {
  return type === 'ai-image' || type === 'source-image' || type === 'ai-panorama';
}

export const MODEL_FRAMES = ['1:1', '16:9', '9:16'] as const;
export type ModelFrame = (typeof MODEL_FRAMES)[number];
export interface ModelView {
  /** Relative to the center and longest dimension of the displayed bounds. */
  target: Vec3;
  yaw: number;
  polar: number;
  distance: number;
  front: number;
  fov: number;
  frame: ModelFrame;
  background: 'transparent' | 'studio';
}
export interface ModelBookmark { view: ModelView; group?: string }
export interface Model3DState {
  binding: CinemaBinding;
  view: ModelView;
  bookmarks?: ModelBookmark[];
}
export type ModelPass = 'color' | 'clay' | 'outline' | 'depth' | 'mask';
export interface ModelDepth {
  near: number;
  far: number;
  encoding: 'linear-camera-near-white';
}
export interface ModelSnapshot extends Pick<Model3DState, 'binding' | 'view'> {
  pass?: ModelPass;
  part?: { id: string; name: string };
  depth?: ModelDepth;
}
export const MAX_MODEL_BOOKMARKS = 8;
export const MODEL_ASPECT = { '1:1': 1, '16:9': 16 / 9, '9:16': 9 / 16 } as const;

export function initialModelView(frame: ModelFrame = '1:1'): ModelView {
  return {
    target: [0, 0, 0], yaw: Math.PI / 4, polar: 1.24, distance: 2.65 / Math.min(1, MODEL_ASPECT[frame]),
    front: 0, fov: 34, frame, background: 'studio',
  };
}

export function modelView(input?: ModelView): ModelView {
  const v = input;
  if (!v || !Array.isArray(v.target) || v.target.length !== 3 || !v.target.every((n) => Number.isFinite(n) && Math.abs(n) <= 100)
    || !MODEL_FRAMES.includes(v.frame) || !['transparent', 'studio'].includes(v.background)
    || ![v.yaw, v.polar, v.distance, v.front, v.fov].every(Number.isFinite)
    || v.distance < 0.019 || v.distance > 31 || v.polar < 0 || v.polar > Math.PI
    || Math.abs(v.front) > Math.PI * 2 || Math.abs(v.yaw) > Math.PI * 2
    || v.fov < 12 || v.fov > 90) return initialModelView();
  return { target: [...v.target], yaw: v.yaw, polar: v.polar, distance: v.distance, front: v.front,
    fov: v.fov, frame: v.frame, background: v.background };
}

/** Recover a node without resolving the pin to a newer revision. */
export function readModel3D(input?: Model3DState): Model3DState | undefined {
  if (!input) return;
  try {
    const binding = cinemaBinding(input.binding);
    const bookmarks: ModelBookmark[] = [];
    if (Array.isArray(input.bookmarks)) for (const item of input.bookmarks.slice(0, MAX_MODEL_BOOKMARKS)) {
      try {
        const { group } = cinemaBinding({ ...binding, group: item.group });
        bookmarks.push({ view: modelView(item.view), ...(group && { group }) });
      } catch { /* An invalid bookmark must not hide the main binding. */ }
    }
    return { binding, view: modelView(input.view), ...(bookmarks.length && { bookmarks }) };
  } catch { return; }
}
