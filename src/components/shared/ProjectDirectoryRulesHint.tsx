/**
 * ProjectDirectoryRulesHint — 按当前操作系统展示项目目录不可选区域与推荐示例。
 */
import { useT } from '../../i18n';
import {
  detectDirectoryRulesPlatform,
  getProjectDirectoryRules,
  type DirectoryRulesPlatform,
} from '../../utils/projectDirectoryRules';

interface ProjectDirectoryRulesHintProps {
  compact?: boolean;
  platform?: DirectoryRulesPlatform;
  className?: string;
}

export default function ProjectDirectoryRulesHint({
  compact = false,
  platform,
  className = '',
}: ProjectDirectoryRulesHintProps) {
  const t = useT();
  const resolved = platform ?? detectDirectoryRulesPlatform();
  const rules = getProjectDirectoryRules(resolved);

  if (compact) {
    return (
      <p className={`flex items-start gap-1.5 text-[11px] leading-relaxed text-canvas-text-muted ${className}`.trim()}>
        <svg
          width="13"
          height="13"
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          strokeWidth="2"
          className="mt-0.5 shrink-0 text-canvas-text-muted"
          aria-hidden="true"
        >
          <circle cx="12" cy="12" r="10" />
          <line x1="12" y1="16" x2="12" y2="12" />
          <line x1="12" y1="8" x2="12.01" y2="8" />
        </svg>
        <span>{t(rules.compact)}</span>
      </p>
    );
  }

  return (
    <div
      className={`rounded-md border border-canvas-border bg-canvas-surface/70 px-3 py-2 text-[11px] leading-relaxed text-canvas-text-muted ${className}`.trim()}
    >
      <div className="mb-1 flex items-center gap-1.5 font-medium text-canvas-text-secondary">
        <svg
          width="13"
          height="13"
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          strokeWidth="2"
          className="shrink-0"
          aria-hidden="true"
        >
          <circle cx="12" cy="12" r="10" />
          <line x1="12" y1="16" x2="12" y2="12" />
          <line x1="12" y1="8" x2="12.01" y2="8" />
        </svg>
        <span>{t(rules.title)}</span>
      </div>
      <ul className="list-disc space-y-0.5 pl-4">
        {rules.items.map((item) => (
          <li key={item}>{t(item)}</li>
        ))}
      </ul>
      <div className="mt-1 text-canvas-text-secondary">{t(rules.recommended)}</div>
    </div>
  );
}
