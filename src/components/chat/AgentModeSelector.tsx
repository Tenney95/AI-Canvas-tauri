/**
 * 在规划、协作和自主三种 Agent 模式间切换，并展示各模式固定权限含义。
 */
import type { AgentMode } from '../../types/agent';
import { useT } from '../../i18n';

interface AgentModeSelectorProps {
  mode: AgentMode;
  onChange: (mode: AgentMode) => void;
  disabled?: boolean;
}

const MODES: Array<{ value: AgentMode; label: string; tooltip: string }> = [
  {
    value: 'plan',
    label: '规划',
    tooltip: 'Plan 模式：仅分析与规划，只能使用只读工具',
  },
  {
    value: 'collaborative',
    label: '协作',
    tooltip: 'B 协作模式，写入、删除和媒体生成需逐次确认',
  },
  {
    value: 'autonomous',
    label: '自主',
    tooltip: 'C 自主模式，已授权的写入、删除和媒体生成会自动执行，可能产生费用',
  },
];

export default function AgentModeSelector({
  mode,
  onChange,
  disabled = false,
}: AgentModeSelectorProps) {
  const t = useT();
  return (
    <div
      className="ui-segmented ui-segmented--sm pointer-events-auto"
      role="group"
      aria-label={t('Agent 模式')}
    >
      {MODES.map((item) => (
        <button
          key={item.value}
          type="button"
          className={`flex h-6 min-w-9 items-center justify-center rounded-[var(--ui-radius-sm)] px-1.5 text-[10px] font-medium transition-colors
                      focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-indigo-400/50
                      ${mode === item.value
                        ? item.value === 'autonomous'
                          ? 'bg-amber-400/15 text-amber-300'
                          : item.value === 'plan'
                            ? 'bg-emerald-400/15 text-emerald-300'
                            : 'bg-indigo-500/20 text-indigo-300'
                        : 'text-canvas-text-muted hover:bg-canvas-hover hover:text-canvas-text'
                      } disabled:cursor-not-allowed disabled:opacity-40`}
          aria-pressed={mode === item.value}
          aria-label={t(item.tooltip)}
          data-tooltip={t(item.tooltip)}
          disabled={disabled}
          onClick={() => onChange(item.value)}
        >
          {t(item.label)}
        </button>
      ))}
    </div>
  );
}
