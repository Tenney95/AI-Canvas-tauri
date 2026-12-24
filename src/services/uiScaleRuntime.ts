/**
 * uiScaleRuntime — 原生 WebView 界面缩放运行时（80%–150%）。
 *
 * 桌面端通过受控 Rust 命令 `set_app_ui_scale` 同步全部第一方窗口的原生缩放；
 * 纯前端 Web 预览模式不改 DOM zoom（避免破坏画布与 React Flow 坐标），保持 100%。
 */
import { invoke } from '@tauri-apps/api/core';

export const DEFAULT_UI_SCALE = 1;
export const MIN_UI_SCALE = 0.8;
export const MAX_UI_SCALE = 1.5;
export const UI_SCALE_PRESETS = [0.8, 0.9, 1, 1.1, 1.25, 1.5] as const;

const SCALE_EPSILON = 0.005;

type UiScaleListener = (scale: number) => void;

let appliedUiScale = DEFAULT_UI_SCALE;
let lastSyncedUiScale: number | null = null;
let syncSequence = 0;
const listeners = new Set<UiScaleListener>();

export function isUiScaleSupported(): boolean {
  return typeof window !== 'undefined' && '__TAURI_INTERNALS__' in window;
}

export function normalizeUiScale(value: unknown): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return DEFAULT_UI_SCALE;
  const clamped = Math.min(MAX_UI_SCALE, Math.max(MIN_UI_SCALE, value));
  return Math.round(clamped * 100) / 100;
}

export function formatUiScalePercent(value: unknown): string {
  return `${Math.round(normalizeUiScale(value) * 100)}%`;
}

export function stepUiScale(current: unknown, direction: 1 | -1): number {
  const normalized = normalizeUiScale(current);
  if (direction === 1) {
    const next = UI_SCALE_PRESETS.find((preset) => preset > normalized + SCALE_EPSILON);
    return next ?? MAX_UI_SCALE;
  }
  for (let index = UI_SCALE_PRESETS.length - 1; index >= 0; index -= 1) {
    if (UI_SCALE_PRESETS[index] < normalized - SCALE_EPSILON) {
      return UI_SCALE_PRESETS[index];
    }
  }
  return MIN_UI_SCALE;
}

export function getAppliedUiScale(): number {
  return appliedUiScale;
}

export function subscribeUiScale(listener: UiScaleListener): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

function notifyUiScaleListeners(scale: number): void {
  listeners.forEach((listener) => {
    try {
      listener(scale);
    } catch { /* 单个订阅者异常不影响其余监听器 */ }
  });
}

/** 同步界面缩放到原生 WebView；首次调用即使为 100% 也会下发，兜底复位历史残留缩放。 */
export async function syncUiScale(value: unknown, options?: { force?: boolean }): Promise<number> {
  const next = normalizeUiScale(value);
  if (!isUiScaleSupported()) {
    appliedUiScale = DEFAULT_UI_SCALE;
    lastSyncedUiScale = null;
    return appliedUiScale;
  }
  if (!options?.force && lastSyncedUiScale === next) {
    return appliedUiScale;
  }
  const sequence = ++syncSequence;
  try {
    const result = await invoke<number>('set_app_ui_scale', { scale: next });
    if (sequence !== syncSequence) return appliedUiScale;
    const resolved = normalizeUiScale(result ?? next);
    appliedUiScale = resolved;
    lastSyncedUiScale = resolved;
    notifyUiScaleListeners(resolved);
    return resolved;
  } catch (error) {
    if (sequence === syncSequence) {
      lastSyncedUiScale = null;
    }
    console.warn('[uiScale] 同步原生界面缩放失败:', error);
    return appliedUiScale;
  }
}
