import type { WebPreview } from '../../types/webPreview';
import { projectArchiveAssetSuffix } from '../../utils/projectArchivePaths';
import { normalizePublicWebUrl } from '../chat/webAccessGrantService';

export const PAGE_LIMITS = { bytes: 64 * 1024 * 1024, files: 2048, index: 1024 * 1024 } as const;
export const offlinePath = (hash: string) => `web-preview/${hash}.acweb`;

/** Public page addresses only. Loading takes place in a sandboxed frame, never via a native proxy. */
export function publicPage(raw: unknown): string | null {
  if (typeof raw !== 'string' || raw.length > 2048 || !/^https:\/\//i.test(raw.trim())
    || /[\\\p{Cc}]/u.test(raw)) return null;
  const safe = normalizePublicWebUrl(raw.trim());
  if (!safe) return null;
  const url = new URL(safe);
  const host = url.hostname.replace(/\.$/, '');
  if (url.protocol !== 'https:' || url.port || !host.includes('.') || !host.split('.').every(
    (label) => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label))
    || /\.(?:lan|localdomain|intranet|home|corp|test|invalid|onion|arpa)$/.test(host)) return null;
  if ([...url.searchParams.keys()].some((name) =>
    /token|password|secret|session|credential|signature|auth|api[-_]?key|^(?:code|jwt|key|sig)$/i.test(name))) return null;
  // Retain ordinary document anchors and hash routes, never authentication fragments.
  const hash = new URL(raw.trim()).hash;
  if (hash && !/^#[\w./%-]{1,256}$/.test(hash)) return null;
  if (hash) {
    try { if (!/^#[\p{L}\p{N}_. /-]+$/u.test(decodeURIComponent(hash))) return null; }
    catch { return null; }
    url.hash = hash;
  }
  return url.href.length <= 2048 ? url.href : null;
}

export function webSource(value: unknown): WebPreview | null {
  if (typeof value !== 'object' || !value) return null;
  const source = value as Partial<WebPreview>;
  if (source.kind === 'website') {
    const url = publicPage(source.url);
    return url ? { kind: 'website', url } : null;
  }
  if (source.kind !== 'offline' || !source.file || typeof source.title !== 'string'
    || !source.title.trim() || source.title.length > 128 || /[\\/:#<>\p{Cc}]/u.test(source.title)
    || typeof source.count !== 'number' || !Number.isSafeInteger(source.count)
    || source.count < 1 || source.count > PAGE_LIMITS.files) return null;
  const { relativePath, sha256, bytes } = source.file;
  if (typeof relativePath !== 'string' || !/^[\w./-]+$/.test(relativePath)
    || relativePath.split('/').some((part) => !part || part === '.' || part === '..')
    || typeof sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(sha256)
    || !Number.isSafeInteger(bytes) || bytes < 13 || bytes > PAGE_LIMITS.bytes) return null;
  const expected = offlinePath(sha256);
  const suffix = projectArchiveAssetSuffix(relativePath)?.split('/');
  if (relativePath !== expected && !(suffix?.length === 3 && suffix[2] === expected.split('/')[1])) return null;
  return { kind: 'offline', title: source.title, count: source.count, file: { relativePath, sha256, bytes } };
}
