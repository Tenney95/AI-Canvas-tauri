/**
 * textSelection — 判断当前是否存在「文本节点选中模式」内的有效文本选区
 *
 * 仅当选区非空、且位于节点允许的文本选区内时才返回 true。这样：
 *  - 用户在选中模式里选了文本 → 复制/右键走「文本复制」；
 *  - 用户已退出选中模式（.is-selecting 已移除）→ 即便 DOM 里残留旧选区，也走「节点复制」。
 */
import { serializeDOM } from '../components/nodes/shared/mentionEditorDom';
import { readMentionTextSelection } from '../components/nodes/shared/mentionEditorTextSelection';

export interface ActiveTextSelection {
  source: Element;
  text: string;
  sourceText: string;
  start: number;
  end: number;
}

function getTextOffset(container: Element, targetNode: Node, targetOffset: number): number | null {
  try {
    const range = document.createRange();
    range.selectNodeContents(container);
    range.setEnd(targetNode, targetOffset);
    return range.toString().length;
  } catch {
    return null;
  }
}

function belongsToNode(element: Element, nodeId: string | undefined): boolean {
  return nodeId === undefined || element.closest('.react-flow__node')?.getAttribute('data-id') === nodeId;
}

function getActiveTextareaSelection(nodeId?: string): ActiveTextSelection | null {
  const active = document.activeElement;
  if (!(active instanceof HTMLTextAreaElement)) return null;
  if (!active.closest('.text-selection-source') || !belongsToNode(active, nodeId)) return null;

  const start = active.selectionStart;
  const end = active.selectionEnd;
  if (start === end) return null;

  const sourceText = active.value;
  const text = sourceText.slice(Math.min(start, end), Math.max(start, end));
  if (!text.trim()) return null;

  return {
    source: active,
    text,
    sourceText,
    start: Math.min(start, end),
    end: Math.max(start, end),
  };
}

const MENTION_DOCUMENT = '[data-node-mention-document], [data-node-body-mention-preview]';

/** 胶囊显示名称与原始令牌长度不同，复制和剪切需要原文选区。 */
function getMentionDocumentSelection(source: HTMLElement): ActiveTextSelection | null {
  const selection = readMentionTextSelection(source);
  if (!selection || selection.start === selection.end) return null;
  const { start, end } = selection;
  const sourceText = serializeDOM(source);
  const text = sourceText.slice(start, end);
  return text.trim() ? { source, text, sourceText, start, end } : null;
}

export function getActiveTextSelection(nodeId?: string): ActiveTextSelection | null {
  if (typeof window === 'undefined') return null;
  const textareaSelection = getActiveTextareaSelection(nodeId);
  if (textareaSelection) return textareaSelection;

  const editor = document.activeElement?.closest?.<HTMLElement>('[data-node-mention-document]');
  if (editor && belongsToNode(editor, nodeId)) return getMentionDocumentSelection(editor);

  const sel = window.getSelection();
  const text = sel?.toString() ?? '';
  if (!sel || sel.isCollapsed || !text.trim() || sel.rangeCount === 0) return null;
  const anchor = sel.anchorNode;
  const el = anchor
    ? (anchor.nodeType === Node.ELEMENT_NODE ? (anchor as Element) : anchor.parentElement)
    : null;
  const container = el?.closest('.text-output-content.is-selecting');
  if (!container || !belongsToNode(container, nodeId)) return null;

  const range = sel.getRangeAt(0);
  if (!container.contains(range.startContainer) || !container.contains(range.endContainer)) return null;
  if (typeof HTMLElement !== 'undefined' && container instanceof HTMLElement && container.matches(MENTION_DOCUMENT)) {
    return getMentionDocumentSelection(container);
  }
  const start = getTextOffset(container, range.startContainer, range.startOffset);
  const end = getTextOffset(container, range.endContainer, range.endOffset);
  if (start == null || end == null || start === end) return null;

  return {
    source: container,
    text,
    sourceText: container.textContent ?? '',
    start: Math.min(start, end),
    end: Math.max(start, end),
  };
}

/** 菜单拿走焦点时，textarea 中的原选区仍可核对。 */
export function isTextSelectionCurrent(selection: ActiveTextSelection): boolean {
  const { source, sourceText, start, end } = selection;
  if (!source.isConnected || sourceText.slice(start, end) !== selection.text) return false;
  const active = getActiveTextSelection();
  if (active && (active.source !== source || active.start !== start || active.end !== end)) return false;
  if (typeof HTMLElement !== 'undefined' && source instanceof HTMLElement && source.matches(MENTION_DOCUMENT)) {
    return serializeDOM(source) === sourceText;
  }
  return source instanceof HTMLTextAreaElement
    ? source.value === sourceText && source.selectionStart === start && source.selectionEnd === end
    : source.textContent === sourceText;
}

export function hasActiveTextSelection(): boolean {
  return getActiveTextSelection() != null;
}

/**
 * 事件目标是否落在可编辑区域内（输入框 / textarea / contenteditable）。
 * 用 isContentEditable 而不是 contentEditable === 'true'：后者对「继承可编辑性」的
 * 子元素返回 'inherit'，提示词编辑器里插入的行/芯片就属于这种，会漏判成非编辑态。
 */
export function isEditableTarget(target: EventTarget | null): boolean {
  const el = target as HTMLElement | null;
  if (!el || typeof el.tagName !== 'string') return false;
  return el.tagName === 'INPUT' || el.tagName === 'TEXTAREA' || el.isContentEditable === true;
}
