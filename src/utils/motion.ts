/**
 * motion.ts — 统一动效预设（贴近 Apple 系统手感）
 *
 * 设计原则：
 *  - 交互元素用「弹簧」而非时长缓动，带极轻微的过冲（overshoot），落位自然。
 *  - 用 framer-motion v12 的 visualDuration + bounce 描述弹簧：
 *      visualDuration ≈ 视觉到位时间（类似 SwiftUI 的 response）
 *      bounce         ≈ 弹性（0 无过冲，越大越弹；Apple 默认偏克制 0.15~0.25）
 *  - 纯透明度/位移渐变用 expo-out 缓动，与 CSS 令牌 --ease-out-expo 对齐。
 */
import { useSyncExternalStore } from 'react';
import type { Transition } from 'framer-motion';

export type MotionLevel = 'full' | 'reduced' | 'off';

// 每个窗口只监听根元素的两个偏好和系统设置。关闭的弹窗不持有订阅。
const motionListeners = new Set<() => void>();
let motionObserver: MutationObserver | undefined;
let systemMotion: MediaQueryList | undefined;
const noMotion = () => 'off' as const;
const noSubscription = () => () => {};
const systemPreference = () => typeof window === 'undefined'
  ? undefined
  : window.matchMedia?.('(prefers-reduced-motion: reduce)');

/** 事件和原生动画在启动当下读取，不给每个画布节点挂订阅。 */
export function readMotionLevel(): MotionLevel {
  const dataset = typeof document === 'undefined' ? undefined : document.documentElement?.dataset;
  if (dataset?.performanceMode !== undefined) return 'off';
  if (dataset?.appearanceMotion === 'reduced' || (systemMotion ?? systemPreference())?.matches) return 'reduced';
  return 'full';
}

function notifyMotionChange() {
  for (const listener of motionListeners) listener();
}

function subscribeMotion(listener: () => void) {
  if (!motionListeners.size) {
    systemMotion = systemPreference();
    systemMotion?.addEventListener?.('change', notifyMotionChange);
    if (typeof MutationObserver !== 'undefined' && typeof document !== 'undefined' && document.documentElement) {
      motionObserver = new MutationObserver(notifyMotionChange);
      motionObserver.observe(document.documentElement, { attributeFilter: ['data-performance-mode', 'data-appearance-motion'] });
    }
  }
  motionListeners.add(listener);
  return () => {
    motionListeners.delete(listener);
    if (motionListeners.size) return;
    systemMotion?.removeEventListener?.('change', notifyMotionChange);
    systemMotion = undefined;
    motionObserver?.disconnect();
    motionObserver = undefined;
  };
}

export function useMotionLevel(active = true): MotionLevel {
  return useSyncExternalStore(active ? subscribeMotion : noSubscription, active ? readMotionLevel : noMotion, noMotion);
}

/* ── 缓动曲线（与 base.css 的 CSS 令牌保持一致）─────────────────── */
export const EASE_OUT_EXPO = [0.16, 1, 0.3, 1] as const;
/** 与 CSS 令牌 --ease-out-strong 一致。 */
export const EASE_OUT_STRONG = [0.23, 1, 0.32, 1] as const;

/* ── 弹簧预设 ──────────────────────────────────────────────────────
 * snappy : 按钮 / 开关 / 小控件 —— 快、极轻过冲
 * smooth : 模态 / 弹层 / 菜单   —— 顺、稳，几乎不弹
 * gentle : 大面板 / 抽屉        —— 柔和落位
 * bouncy : 强调动效（徽标/图标）—— 明显弹性，少量使用
 */
export const springSmooth: Transition = { type: 'spring', visualDuration: 0.32, bounce: 0.08 };
export const springGentle: Transition = { type: 'spring', visualDuration: 0.5, bounce: 0.1 };
/* ── 纯渐变过渡（无物理感的淡入淡出）────────────────────────────── */
export const fadeFast: Transition = { duration: 0.18, ease: EASE_OUT_EXPO };
export const fadeNormal: Transition = { duration: 0.24, ease: EASE_OUT_EXPO };

/* 透明度先到位，仅对位移和缩放施加弹簧。关闭不回弹，避免阻塞连续操作。 */
const surfaceFade: Transition = { duration: 0.15, ease: EASE_OUT_STRONG };
const surfaceEnter: Transition = {
  default: { type: 'spring', visualDuration: 0.26, bounce: 0.23 },
  opacity: surfaceFade,
};
const surfaceExit: Transition = { duration: 0.13, ease: EASE_OUT_STRONG };
const reducedFade: Transition = { duration: 0.1, ease: EASE_OUT_STRONG };
const instant: Transition = { duration: 0 };
const drawerSlide: Transition = { type: 'spring', visualDuration: 0.35, bounce: 0 };
const drawerSwitch: Transition = { type: 'spring', visualDuration: 0.24, bounce: 0 };
const drawerFade: Transition = { duration: 0.12 };

export function drawerTiming(level: MotionLevel, switching = false): Transition {
  if (level === 'full') return switching ? drawerSwitch : drawerSlide;
  return level === 'off' ? instant : drawerFade;
}

export function surfaceTiming(level: MotionLevel, quick = false) {
  if (level === 'full') return { enter: quick ? surfaceFade : surfaceEnter, fade: surfaceFade, exit: surfaceExit };
  const fade = level === 'off' ? instant : reducedFade;
  return { enter: fade, fade, exit: fade };
}

/**
 * 面板进出场动画。不变量：initial 里出现的属性，animate 必须都写回去，
 * 否则属性会永远停在初始值（漏写 opacity 就是面板看不见却能点）。
 */
export function panelMotion(reduceMotion: boolean, quickMotion: boolean, draggable: boolean) {
  // 从自身中心展开，x/y 始终交给拖拽。保留 scale 的终值以应对入场中途关闭动效。
  const startScale = quickMotion ? 0.99 : draggable ? 0.975 : 0.96;
  return {
    initial: { opacity: 0, scale: reduceMotion ? 1 : startScale },
    animate: { opacity: 1, scale: 1 },
    exit: { opacity: 0, scale: reduceMotion ? 1 : quickMotion ? 0.995 : 0.98 },
  };
}

/** 工作流、预设和 Skill 管理面板按打开或关闭时的当前窗口偏好解析变体。 */
export const managerBackdropVariants = {
  hidden: () => ({ opacity: 0, transition: surfaceTiming(readMotionLevel()).exit }),
  visible: () => ({ opacity: 1, transition: surfaceTiming(readMotionLevel()).fade }),
};

export const managerPanelVariants = {
  hidden: () => panelMotion(readMotionLevel() !== 'full', false, false).initial,
  visible: () => ({ opacity: 1, scale: 1, transition: surfaceTiming(readMotionLevel()).enter }),
  exit: () => {
    const level = readMotionLevel();
    return { ...panelMotion(level !== 'full', false, false).exit, transition: surfaceTiming(level).exit };
  },
};
