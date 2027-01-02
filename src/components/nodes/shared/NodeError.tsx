/**
 * NodeError — 节点报错提示
 *
 * 只展示节点已有错误；再次运行时由生成入口清除，不随时间修改节点状态。
 */
import { useEffect, useRef, useState, type MouseEvent } from 'react';
import { Icon } from '@iconify/react';
import { useT } from '../../../i18n';

async function copyErrorText(text: string): Promise<boolean> {
  try {
    if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch { /* 回落到 execCommand 复制 */ }
  if (typeof document === 'undefined') return false;
  const textarea = document.createElement('textarea');
  textarea.value = text;
  textarea.setAttribute('readonly', '');
  textarea.style.position = 'fixed';
  textarea.style.opacity = '0';
  document.body.appendChild(textarea);
  textarea.select();
  try {
    return document.execCommand('copy');
  } catch {
    return false;
  } finally {
    document.body.removeChild(textarea);
  }
}

export default function NodeError({ message }: { nodeId: string; message: string }) {
  const t = useT();
  const [copied, setCopied] = useState(false);
  const resetTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => () => {
    if (resetTimerRef.current !== null) clearTimeout(resetTimerRef.current);
  }, []);

  const handleCopy = async (event: MouseEvent<HTMLButtonElement>) => {
    event.stopPropagation();
    const ok = await copyErrorText(message);
    if (!ok) return;
    setCopied(true);
    if (resetTimerRef.current !== null) clearTimeout(resetTimerRef.current);
    resetTimerRef.current = setTimeout(() => {
      resetTimerRef.current = null;
      setCopied(false);
    }, 1500);
  };

  return (
    <div
      role="alert"
      aria-atomic="true"
      className="node-error nodrag nopan nowheel"
    >
      <Icon className="node-error__icon" icon="lucide:triangle-alert" width={13} height={13} aria-hidden="true" />
      <span className="node-error__message">{message}</span>
      <button
        type="button"
        className={`node-error__copy${copied ? ' is-copied' : ''}`}
        title={copied ? t('已复制') : t('复制错误信息')}
        aria-label={copied ? t('已复制错误信息') : t('复制错误信息')}
        onPointerDown={(event) => event.stopPropagation()}
        onClick={(event) => { void handleCopy(event); }}
      >
        <Icon icon={copied ? 'lucide:check' : 'lucide:copy'} width={12} height={12} aria-hidden="true" />
      </button>
    </div>
  );
}
