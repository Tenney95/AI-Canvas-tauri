/**
 * 跟踪 Shift 比例锁定状态，并提供节点缩放时保持宽高比的纯计算辅助函数。
 */
import { useRef } from 'react';

/**
 * 拖拽中 Shift 被按下时，需要"锁定"到当前实时尺寸作为新的等比基准。
 * reset() 在每次 pointerdown 时调用；lock() 在 Shift 首次激活时调用。
 */
export function useProportionalLock() {
  const lockRef = useRef({ w: 0, h: 0, x: 0, y: 0, ratio: 1 });

  const reset = () => {
    lockRef.current = { w: 0, h: 0, x: 0, y: 0, ratio: 1 };
  };

  const lock = (liveW: number, liveH: number, clientX: number, clientY: number) => {
    const ratio = liveH > 0 ? liveW / liveH : 1;
    lockRef.current = { w: liveW, h: liveH, x: clientX, y: clientY, ratio };
  };

  /** 是否已锁定（即 Shift 已被按下过） */
  const isLocked = () => lockRef.current.w !== 0;

  return { lockRef, reset, lock, isLocked };
}

/**
 * 根据是否按比例模式，计算最终的宽高。
 *
 * @param baseW  基准宽度（自由模式=拖拽起点宽；比例模式=Shift按下瞬间的宽）
 * @param baseH  基准高度
 * @param dx     宽度方向的有效增量（已按把手方向取好符号）
 * @param dy     高度方向的有效增量（已按把手方向取好符号）
 * @param ratio  宽高比
 * @param minW   最小宽度
 * @param minH   最小高度
 * @param useProportional  是否启用等比保持
 * @param axis   驱动轴：'both' = 角把手；'x' = 左右边把手；'y' = 上下边把手
 */
export function computeResize(
  baseW: number,
  baseH: number,
  dx: number,
  dy: number,
  ratio: number,
  minW: number,
  minH: number,
  useProportional: boolean,
  axis: 'both' | 'x' | 'y' = 'both',
): { width: number; height: number } {
  if (!useProportional) {
    return {
      width: axis === 'y' ? baseW : Math.max(minW, baseW + dx),
      height: axis === 'x' ? baseH : Math.max(minH, baseH + dy),
    };
  }

  // 比例模式：以变化更大的轴向为主导，另一轴按比例计算。
  // 边把手只有一个驱动轴，另一轴完全由比例推导。
  // 最小尺寸也换算到同一比例，避免触底时被 minW / minH 拉伸变形。
  const rawW = baseW + dx;
  const rawH = baseH + dy;
  const safeRatio = ratio > 0 && Number.isFinite(ratio) ? ratio : 1;
  let width: number;
  let height: number;

  const widthDrives = axis === 'x' || (axis === 'both' && Math.abs(dx) >= Math.abs(dy));
  if (widthDrives) {
    width = Math.max(minW, minH * safeRatio, rawW);
    height = width / safeRatio;
  } else {
    height = Math.max(minH, minW / safeRatio, rawH);
    width = height * safeRatio;
  }

  return { width, height };
}
