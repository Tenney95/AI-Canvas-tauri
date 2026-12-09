/**
 * 可移植项目素材正文引用（@asset{...}）的解析、格式化与重写。
 *
 * 新项目结构优先保存项目受控路径：
 * - 主素材根：@asset{project:<encodedRelativePath>}
 * - 显式子素材根：@asset{project-root:<rootRef>:<encodedRelativePath>}
 * - v4 规范交换绑定：@asset{exchange-file:<fileId>}
 * - 历史导入未证明本机路径降级：@asset{missing:<encodedFileName>}
 *
 * 仍兼容历史绝对路径（local），但跨机导入时由归档物化层降级为 missing，
 * 运行时严禁把 missing 或 project 路径回退到任意本机路径或同名外部文件。
 */

export const ASSET_MENTION_PATTERN = /@asset\{([^{}\r\n]+)\}/g;

const ROOT_REF_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;
const EXCHANGE_FILE_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/;
const NATIVE_SUBROOT_PREFIX = /^roots\/(r2-[a-f0-9-]{36})\/(.+)$/i;
const WINDOWS_RESERVED_NAME = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i;
const FORBIDDEN_PATH_CHARS = /[\\:*?"<>|]/;

function isAssetControlCharacter(character: string): boolean {
  const code = character.charCodeAt(0);
  return code <= 31 || code === 127;
}

export type ParsedProjectAssetMention =
  | {
    kind: 'project';
    relativePath: string;
    rootRef?: string;
    fileName: string;
    value: string;
  }
  | {
    kind: 'exchange-file';
    fileId: string;
    value: string;
  }
  | {
    kind: 'missing';
    fileName: string;
    value: string;
  }
  | {
    kind: 'local';
    path: string;
    fileName: string;
    value: string;
  }
  | {
    kind: 'invalid';
    raw: string;
    fileName: string;
  };

export function isValidAssetRootRef(rootRef: string): boolean {
  return ROOT_REF_PATTERN.test(rootRef);
}

export function isValidExchangeFileId(fileId: string): boolean {
  return EXCHANGE_FILE_ID_PATTERN.test(fileId);
}

export function isPortableProjectAssetPath(relativePath: string, allowSubrootPrefix = false): boolean {
  if (!relativePath || relativePath.length > 1024) return false;
  if (relativePath.startsWith('/') || relativePath.endsWith('/')) return false;
  if (FORBIDDEN_PATH_CHARS.test(relativePath) || Array.from(relativePath).some(isAssetControlCharacter)) return false;
  const segments = relativePath.split('/');
  if (!segments.length) return false;
  if (!allowSubrootPrefix && segments[0].toLowerCase() === 'roots') return false;
  return segments.every((segment) => (
    segment.length > 0
    && segment !== '.'
    && segment !== '..'
    && !segment.endsWith('.')
    && !segment.endsWith(' ')
    && !WINDOWS_RESERVED_NAME.test(segment)
  ));
}

export function splitNativeSubrootRelativePath(relativePath: string): { rootRef?: string; relativePath: string } | null {
  const normalized = relativePath.replace(/\\/g, '/').replace(/^\/+/, '');
  const subroot = NATIVE_SUBROOT_PREFIX.exec(normalized);
  if (subroot) {
    const [, rootRef, subPath] = subroot;
    if (!isValidAssetRootRef(rootRef) || !isPortableProjectAssetPath(subPath)) return null;
    return { rootRef, relativePath: subPath };
  }
  if (!isPortableProjectAssetPath(normalized)) return null;
  return { relativePath: normalized };
}

export function sanitizeMissingAssetFileName(name: string): string {
  const base = name.split(/[\\/]/).pop() || '';
  const cleaned = Array.from(base).filter((character) => (
    character !== '{' && character !== '}' && !isAssetControlCharacter(character)
  )).join('').trim();
  return cleaned || 'asset';
}

export function decodeAssetMentionPayload(raw: string): string {
  try {
    return decodeURIComponent(raw);
  } catch {
    return raw;
  }
}

export function formatProjectAssetMentionValue(relativePath: string, rootRef?: string): string {
  return rootRef ? `project-root:${rootRef}:${relativePath}` : `project:${relativePath}`;
}

export function formatMissingAssetMentionValue(fileName: string): string {
  return `missing:${sanitizeMissingAssetFileName(fileName)}`;
}

export function encodeAssetMentionPayload(value: string): string {
  const parsed = parseProjectAssetMention(value, { encoded: false });
  if (parsed.kind === 'project') {
    return parsed.rootRef
      ? `project-root:${encodeURIComponent(parsed.rootRef)}:${encodeURIComponent(parsed.relativePath)}`
      : `project:${encodeURIComponent(parsed.relativePath)}`;
  }
  if (parsed.kind === 'exchange-file') {
    return `exchange-file:${parsed.fileId}`;
  }
  if (parsed.kind === 'missing') {
    return `missing:${encodeURIComponent(parsed.fileName)}`;
  }
  return encodeURIComponent(value);
}

export function formatProjectAssetMentionToken(relativePath: string, rootRef?: string): string {
  return `@asset{${encodeAssetMentionPayload(formatProjectAssetMentionValue(relativePath, rootRef))}}`;
}

export function formatExchangeFileAssetMentionToken(fileId: string): string {
  return `@asset{exchange-file:${fileId}}`;
}

export function formatMissingAssetMentionToken(fileName: string): string {
  return `@asset{${encodeAssetMentionPayload(formatMissingAssetMentionValue(fileName))}}`;
}

export function parseProjectAssetMention(
  raw: string,
  options?: { encoded?: boolean },
): ParsedProjectAssetMention {
  const value = options?.encoded === false ? raw : decodeAssetMentionPayload(raw);
  if (value.startsWith('project:')) {
    const relativePath = value.slice('project:'.length);
    if (!isPortableProjectAssetPath(relativePath)) {
      return { kind: 'invalid', raw: value, fileName: sanitizeMissingAssetFileName(relativePath) };
    }
    return {
      kind: 'project',
      relativePath,
      fileName: relativePath.split('/').pop() || 'asset',
      value,
    };
  }
  if (value.startsWith('project-root:')) {
    const rest = value.slice('project-root:'.length);
    const separator = rest.indexOf(':');
    if (separator <= 0) {
      return { kind: 'invalid', raw: value, fileName: sanitizeMissingAssetFileName(rest) };
    }
    const rootRef = rest.slice(0, separator);
    const relativePath = rest.slice(separator + 1);
    if (!isValidAssetRootRef(rootRef) || !isPortableProjectAssetPath(relativePath)) {
      return { kind: 'invalid', raw: value, fileName: sanitizeMissingAssetFileName(relativePath) };
    }
    return {
      kind: 'project',
      rootRef,
      relativePath,
      fileName: relativePath.split('/').pop() || 'asset',
      value,
    };
  }
  if (value.startsWith('exchange-file:')) {
    const fileId = value.slice('exchange-file:'.length);
    if (!isValidExchangeFileId(fileId)) {
      return { kind: 'invalid', raw: value, fileName: 'asset' };
    }
    return { kind: 'exchange-file', fileId, value };
  }
  if (value.startsWith('missing:')) {
    const fileName = sanitizeMissingAssetFileName(value.slice('missing:'.length));
    return { kind: 'missing', fileName, value: `missing:${fileName}` };
  }
  const fileName = value.split(/[\\/]/).pop() || 'asset';
  return { kind: 'local', path: value, fileName, value };
}

export function displayNameFromAssetMention(value: string, options?: { encoded?: boolean }): {
  fileName: string;
  missing: boolean;
  parsed: ParsedProjectAssetMention;
} {
  const parsed = parseProjectAssetMention(value, options);
  if (parsed.kind === 'missing') {
    return { fileName: parsed.fileName, missing: true, parsed };
  }
  if (parsed.kind === 'exchange-file') {
    return { fileName: parsed.fileId, missing: false, parsed };
  }
  return { fileName: parsed.fileName, missing: false, parsed };
}

export function rewriteAssetMentions(
  text: string,
  replacer: (parsed: ParsedProjectAssetMention, rawToken: string, rawPayload: string) => string,
): string {
  if (!text.includes('@asset{')) return text;
  return text.replace(ASSET_MENTION_PATTERN, (token, payload: string) => (
    replacer(parseProjectAssetMention(payload, { encoded: true }), token, payload)
  ));
}
