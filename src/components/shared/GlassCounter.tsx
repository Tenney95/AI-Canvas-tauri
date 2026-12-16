import type { RefObject } from 'react';
import { useLiquidGlassEnabled } from '../../services/appearance/liquidGlassMode';
import GlassCounterReel from '../../vendor/liquid-glass/glass-counter';

interface GlassCounterProps {
  value: number;
  /** 保留调用方的小数位及末尾零。 */
  text?: string;
  className?: string;
}

/** 由外层统一判断玻璃开关的计数列表共用。 */
export function GlassCounterValue({ value, text = String(value), className = '' }: GlassCounterProps) {
  return (
    <span className={`ui-glass-counter ${className}`.trim()}>
      <span className="ui-glass-counter__text">{text}</span>
      <GlassCounterReel value={value} text={text} />
    </span>
  );
}

export default function GlassCounter({ value, text = String(value), className }: GlassCounterProps) {
  const enabled = useLiquidGlassEnabled();
  if (!enabled) return className ? <span className={className}>{text}</span> : text;
  return <GlassCounterValue value={value} text={text} className={className} />;
}

/** 数字输入框仍负责排版、焦点和读屏，编辑草稿时立即停止动效。 */
export function GlassInputCounter({ text, editing, inputRef }: {
  text: string;
  editing: boolean;
  inputRef: RefObject<HTMLInputElement | null>;
}) {
  const enabled = useLiquidGlassEnabled(inputRef);
  return enabled ? <GlassCounterReel value={Number(text)} text={text} paused={editing} /> : null;
}
