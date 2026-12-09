import { filterMarkdownInlineRanges } from './renderMarkdown';
import { localMediaUrlToPath } from './mediaUrl';

const referenceId = /^ref:([a-f0-9-]{36})$/i;
const missingPrefix = 'missing-project-asset:/';
const documentTypes = new Set(['ai-text', 'source-text', 'ai-markdown']);

export function formatProjectAssetMention(value: string): string {
  return '@asset{' + encodeURIComponent(value) + '}';
}

export function projectAssetMentionLocalPath(value: string): string | undefined {
  const path = localMediaUrlToPath(value) ?? value;
  return /^(?:[a-z]:[\\/]|[\\/])/i.test(path) && !/[\0\r\n]/.test(path) ? path : undefined;
}

export function projectAssetMentionId(value: string): string | undefined {
  return referenceId.exec(value)?.[1];
}

export function unavailableProjectAssetName(value: string): string | undefined {
  return value.startsWith(missingPrefix) ? value.slice(missingPrefix.length) : undefined;
}

export function unavailableProjectAssetMention(value: string): string {
  const name = value.split(/[\\/]/).at(-1)?.replace(/[{}\r\n]/g, '') || '参考图';
  return formatProjectAssetMention(missingPrefix + name);
}

/** 提示词、节点正文与镜头字段使用同一引用语法。 */
export function rewriteProjectAssetMentions<T>(input: T, rewrite: (value: string, original: string) => string): T {
  function visit(value: unknown, markdown = false): unknown {
    if (typeof value === 'string') {
      if (!value.includes('@asset{')) return value;
      const pattern = /@asset\{([^{}\r\n]+)\}/g;
      const active = markdown ? new Set(filterMarkdownInlineRanges(value, [...value.matchAll(pattern)].map((match) => ({
        start: match.index, end: match.index + match[0].length,
      }))).map((range) => range.start)) : undefined;
      return value.replace(pattern, (original: string, encoded: string, start: number) => {
        if (active && !active.has(start)) return original;
        let decoded: string;
        try { decoded = decodeURIComponent(encoded); } catch { return original; }
        return rewrite(decoded, original);
      });
    }
    if (!value || typeof value !== 'object') return value;
    if (Array.isArray(value)) {
      const updated = value.map((item) => visit(item));
      return updated.some((item, index) => item !== value[index]) ? updated : value;
    }
    if (![Object.prototype, null].includes(Object.getPrototypeOf(value))) return value;
    let updated: Record<string, unknown> | undefined;
    for (const [key, item] of Object.entries(value)) {
      if (key === 'projectAssetReferences') continue;
      const next = visit(item, key === 'output' && 'type' in value && documentTypes.has(String(value.type)));
      if (next !== item) (updated ??= { ...value })[key] = next;
    }
    return updated ?? value;
  }
  return visit(input) as T;
}

export function detachLegacyProjectAssetMentions<T>(input: T): T {
  return rewriteProjectAssetMentions(input, (value, original) => {
    const path = projectAssetMentionLocalPath(value);
    return path ? unavailableProjectAssetMention(path) : original;
  });
}
