/**
 * 统一解析撤销 / 重做快捷键（兼容 Caps Lock 与非拉丁键盘布局）并接入 macOS 原生编辑菜单事件。
 */
export type EditHistoryCommand = 'undo' | 'redo';

export const NATIVE_EDIT_COMMAND_EVENT = 'ai-canvas:native-edit-command';

export interface NativeEditCommandDetail {
  command?: EditHistoryCommand;
}

export interface ShortcutKeyLike {
  key?: string;
  code?: string;
  ctrlKey?: boolean;
  metaKey?: boolean;
  altKey?: boolean;
  shiftKey?: boolean;
  isComposing?: boolean;
  keyCode?: number;
  defaultPrevented?: boolean;
  nativeEvent?: {
    isComposing?: boolean;
    keyCode?: number;
  };
}

const ASCII_LETTER = /^[a-z]$/i;

/**
 * 优先使用 ASCII 字母键名（兼容 Caps Lock 与 QWERTZ/AZERTY 等布局），
 * 非 ASCII 键名（如部分输入法、非拉丁布局或 macOS Option 组合键）回退到物理键位 `code`。
 */
export function matchesShortcutLetter(
  event: Pick<ShortcutKeyLike, 'key' | 'code'>,
  letter: string,
  code: string,
): boolean {
  if (typeof event.key === 'string' && ASCII_LETTER.test(event.key)) {
    return event.key.toLowerCase() === letter;
  }
  return event.code === code;
}

export function resolveUndoRedoShortcut(event: ShortcutKeyLike): EditHistoryCommand | null {
  const isComposing = Boolean(event.isComposing || event.nativeEvent?.isComposing);
  const keyCode = event.nativeEvent?.keyCode ?? event.keyCode;
  if (event.defaultPrevented || isComposing || keyCode === 229) return null;
  if (!(event.ctrlKey || event.metaKey) || event.altKey) return null;
  if (matchesShortcutLetter(event, 'z', 'KeyZ')) {
    return event.shiftKey ? 'redo' : 'undo';
  }
  if (!event.shiftKey && matchesShortcutLetter(event, 'y', 'KeyY')) {
    return 'redo';
  }
  return null;
}

export function addNativeEditCommandListener(
  handler: (command: EditHistoryCommand) => boolean,
  options?: { capture?: boolean },
): () => void {
  if (typeof window === 'undefined' || typeof window.addEventListener !== 'function') {
    return () => {};
  }
  const capture = options?.capture === true;
  const listener = (event: Event) => {
    if (event.defaultPrevented) return;
    const command = (event as CustomEvent<NativeEditCommandDetail>).detail?.command;
    if (command !== 'undo' && command !== 'redo') return;
    if (handler(command)) {
      event.preventDefault();
      event.stopImmediatePropagation?.();
    }
  };
  if (capture) window.addEventListener(NATIVE_EDIT_COMMAND_EVENT, listener, true);
  else window.addEventListener(NATIVE_EDIT_COMMAND_EVENT, listener);
  return () => {
    if (typeof window === 'undefined' || typeof window.removeEventListener !== 'function') return;
    if (capture) window.removeEventListener(NATIVE_EDIT_COMMAND_EVENT, listener, true);
    else window.removeEventListener(NATIVE_EDIT_COMMAND_EVENT, listener);
  };
}
