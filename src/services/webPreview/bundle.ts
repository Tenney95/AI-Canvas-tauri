import { PAGE_LIMITS } from './policy';

const encoder = new TextEncoder();
const extensions = /\.(?:html?|m?js|css|json|svg|jpe?g|png|gif|webp|avif|ico|otf|ttf|woff2?|mp3|ogg|wav|mp4|webm|vtt|glb)$/i;
const blocked = /^(?:node_modules|bower_components|vendor-private|agent-private|plugin-private|secrets|blender-private|package(?:-lock)?\.json|tsconfig\.json|composer\.json)$/i;
const sensitive = /(?:^|[._-])(?:secrets?|credentials|private|key|apikey|password|tokens?|env)(?:[._-]|$)/i;

export interface PageFolder {
  title: string;
  entries: Array<{ path: string; file: File }>;
  skipped: number;
  bytes: number;
}

function safePart(part: string) {
  return !!part && part !== '.' && part !== '..' && !/[\\:#?%<>"|*\p{Cc}]/u.test(part);
}

/** Inspect paths and sizes only. No file is read until the user confirms this snapshot. */
export function inspectPageFolder(files: File[]): PageFolder {
  const entries: PageFolder['entries'] = [];
  const seen = new Set<string>();
  let bytes = 0;
  let root = '';
  for (const file of files) {
    const [dir, ...parts] = file.webkitRelativePath.split('/');
    if (!safePart(dir) || !parts.length || (root && dir !== root) || parts.at(-1) !== file.name
      || parts.some((part) => !part || part === '.' || part === '..' || /[\\:\p{Cc}]/u.test(part))) {
      throw new Error('网页目录包含无效路径');
    }
    root = dir;
    if (parts.some((part) => !safePart(part) || part.trim() !== part || part.startsWith('.')
      || part.endsWith('.') || blocked.test(part) || sensitive.test(part))
      || !extensions.test(file.name)) continue;
    const path = parts.join('/');
    if (encoder.encode(path).length > 480 || seen.has(path.toLowerCase())) throw new Error('网页目录包含过长或重复路径');
    seen.add(path.toLowerCase());
    bytes += file.size;
    if (entries.length >= PAGE_LIMITS.files || bytes > PAGE_LIMITS.bytes) {
      throw new Error('网页目录最多 2048 个文件，合计不超过 64 MB');
    }
    entries.push({ path, file });
  }
  if (!entries.some(({ path, file }) => path === 'index.html' && file.size > 0)) {
    throw new Error('请选择根目录中有 index.html 的静态网页');
  }
  entries.sort((a, b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0);
  return { title: root.trim().slice(0, 128) || 'index.html', bytes, entries, skipped: files.length - entries.length };
}

/** ACWEB01 LF + little-endian index length + UTF-8 JSON index + uncompressed files. */
export async function buildWebBundle(folder: PageFolder, signal: AbortSignal) {
  signal.throwIfAborted();
  const index = encoder.encode(JSON.stringify(folder.entries.map(({ path, file }) => ({ path, bytes: file.size }))));
  const total = 12 + index.length + folder.bytes;
  if (index.length > PAGE_LIMITS.index || total > PAGE_LIMITS.bytes) throw new Error('网页资源包超过 64 MB');
  const bundle = new Uint8Array(total);
  bundle.set(encoder.encode('ACWEB01\n'));
  new DataView(bundle.buffer).setUint32(8, index.length, true);
  bundle.set(index, 12);
  let offset = index.length + 12;
  for (const { file } of folder.entries) {
    signal.throwIfAborted();
    const data = await file.arrayBuffer();
    signal.throwIfAborted();
    if (data.byteLength !== file.size) throw new Error('文件已更改，请重新选择目录');
    bundle.set(new Uint8Array(data), offset);
    offset += data.byteLength;
  }
  return bundle;
}
