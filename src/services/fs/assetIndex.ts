/**
 * 稳定资产身份索引：assetId 是身份，path 只是最近位置。
 * 第一阶段使用 size + mtime 指纹在已扫描范围内识别移动/重命名；后续可无缝升级为分块哈希。
 */
import { exists, stat } from '@tauri-apps/plugin-fs';
import {
  getAssetIndexById,
  getAssetIndexByPath,
  getAssetIndexesByFingerprint,
  getAssetIndexesByPaths,
  putAssetIndexes,
  type AssetIndexRecord,
  type NativeAssetPathLookup,
} from '../indexedDbService';
import { safeExchangePath } from '../projectTransfer/projectExchangeDomain';
import { getNativeProjectOwner, getProjectDataDir, stripVerbatimPrefix } from './core';

export type AssetSource = AssetIndexRecord['source'];

export interface IdentifyAssetOptions {
  assetId?: string;
  rootPath?: string;
  projectId?: string;
  source: AssetSource;
  size?: number;
  mtimeMs?: number;
}

function normalizePath(path: string): string {
  return stripVerbatimPrefix(path).replace(/\\/g, '/').replace(/\/+$/, '');
}

export function getRelativeAssetPath(path: string, rootPath: string): string | undefined {
  const normalizedPath = normalizePath(path);
  const normalizedRoot = normalizePath(rootPath);
  // 盘符根去掉尾分隔符后仍按 Windows 路径比较，兼容索引中已保存的盘符根。
  const windowsPath = /^(?:[a-z]:(?:\/|$)|\/\/)/i;
  const pathForCompare = windowsPath.test(normalizedPath) ? normalizedPath.toLowerCase() : normalizedPath;
  const rootForCompare = windowsPath.test(normalizedRoot) ? normalizedRoot.toLowerCase() : normalizedRoot;
  if (!pathForCompare.startsWith(`${rootForCompare}/`)) return undefined;
  return normalizedPath.slice(normalizedRoot.length + 1);
}

function createAssetId(): string {
  return globalThis.crypto?.randomUUID?.() ?? `asset-${Date.now()}-${Math.random().toString(36).slice(2)}`;
}

async function pathExists(path: string): Promise<boolean> {
  return exists(path).catch(() => false);
}

function assetRecord(path: string, options: IdentifyAssetOptions, size: number, mtimeMs: number,
  existing?: AssetIndexRecord): AssetIndexRecord {
  if (existing?.source === 'project' && options.source !== 'project') {
    if (normalizePath(existing.path) !== path) throw new Error('项目素材位置已变化，请重新扫描');
    return existing;
  }
  const rootPath = options.rootPath ? normalizePath(options.rootPath) : undefined;
  return {
    assetId: existing?.assetId ?? options.assetId ?? createAssetId(), path,
    relativePath: rootPath ? getRelativeAssetPath(path, rootPath) : undefined,
    rootPath, projectId: options.projectId, source: options.source,
    fingerprint: `${size}:${mtimeMs}`, size, mtimeMs,
    ...(existing?.contentDigest && existing.size === size && existing.mtimeMs === mtimeMs ? { contentDigest: existing.contentDigest } : {}),
    status: 'online', updatedAt: Date.now(),
  };
}

async function inferNewProjectAssetRoot(path: string, projectId: string): Promise<string | undefined> {
  if (!getNativeProjectOwner(projectId)) return undefined;
  const root = await getProjectDataDir(projectId);
  if (!root) return undefined;
  const relative = getRelativeAssetPath(path, root);
  // 子根需要调用方传入其根。原生项目主根中的绑定标记与目录工程库元数据不属于素材。
  if (!relative || /^(?:roots(?:\/|$)|\.aicanvas(?:\/|$)|\.ai-canvas-native-project\.json$|project\.aicproj$)/i.test(relative)) return undefined;
  try {
    return safeExchangePath(relative) === relative ? root : undefined;
  } catch {
    return undefined;
  }
}

/** 只批量刷新精确路径已存在的身份；新文件仍逐个识别并落盘，避免重复接管丢失身份。 */
export async function identifyAssetBatch(
  files: readonly { path: string; options: IdentifyAssetOptions & { size: number; mtimeMs: number } }[],
  signal?: AbortSignal, expectedRelocationVersion?: number, nativePathLookup?: NativeAssetPathLookup,
): Promise<AssetIndexRecord[]> {
  signal?.throwIfAborted();
  const paths = files.map((file) => normalizePath(file.path));
  const indexed = await getAssetIndexesByPaths(paths, nativePathLookup);
  signal?.throwIfAborted();
  const records: AssetIndexRecord[] = new Array(files.length);
  const refresh: AssetIndexRecord[] = [];
  const positions: number[] = [];
  const flushKnown = async () => {
    signal?.throwIfAborted();
    const saved = await putAssetIndexes(refresh, {
      skipUnchanged: true, migrateLegacyTags: true, requireExistingPath: true, preserveProjectOwnership: true, expectedRelocationVersion,
    });
    signal?.throwIfAborted();
    saved.forEach((record, index) => { records[positions[index]] = record; });
    refresh.length = 0;
    positions.length = 0;
  };
  for (let index = 0; index < files.length; index++) {
    const { options } = files[index];
    const existing = indexed[index];
    if (existing && (!options.assetId || existing.assetId === options.assetId)) {
      positions.push(index);
      refresh.push(assetRecord(paths[index], options, options.size, options.mtimeMs, existing));
    } else {
      // 新身份之前先提交前面的已知身份，保留磁盘扫描顺序及指纹接管边界。
      await flushKnown();
      records[index] = await identifyAsset(paths[index], { ...options, nativePathLookup }, expectedRelocationVersion);
      signal?.throwIfAborted();
    }
  }
  await flushKnown();
  return records;
}

/** 注册/刷新磁盘资产；自动恢复仅接受唯一丢失候选及一致内容摘要，旧记录交给显式修复。 */
export async function identifyAsset(path: string, options: IdentifyAssetOptions & { nativePathLookup?: NativeAssetPathLookup },
  expectedRelocationVersion?: number): Promise<AssetIndexRecord> {
  const normalizedPath = normalizePath(path);
  const fileStat = options.size == null || options.mtimeMs == null
    ? await stat(normalizedPath)
    : null;
  const size = options.size ?? fileStat?.size ?? 0;
  const mtimeMs = options.mtimeMs ?? fileStat?.mtime?.getTime() ?? 0;
  const fingerprint = `${size}:${mtimeMs}`;

  let existing = options.assetId ? await getAssetIndexById(options.assetId) : undefined;
  existing ??= await getAssetIndexByPath(normalizedPath, options.nativePathLookup);

  if (!existing) {
    const candidates = await getAssetIndexesByFingerprint(fingerprint, options.source === 'project');
    const missingCandidates: AssetIndexRecord[] = [];
    for (const candidate of candidates) {
      if (candidate.source === 'project' && options.source !== 'project') continue;
      try { await stat(candidate.path); }
      catch (error) {
        if (/no such file|path not found|not found|找不到指定|ENOENT|os error [23]\b/i.test(String(error))) missingCandidates.push(candidate);
        // 权限/读取错误不当作丢失，也不自动接管身份。
      }
    }
    if (missingCandidates.length === 1 && missingCandidates[0].contentDigest) {
      const { fingerprintAssetImage } = await import('./assetImageMetadata');
      const content = await fingerprintAssetImage(normalizedPath);
      if (content.digest === missingCandidates[0].contentDigest) existing = missingCandidates[0];
    }
  }

  // 路径式登记（如生成标签）首次写入时补上已绑定主根。已有身份继续沿用自己的定位。
  const inferredRoot = !existing && !options.assetId && !options.rootPath && options.source === 'project' && options.projectId
    ? await inferNewProjectAssetRoot(normalizedPath, options.projectId)
    : undefined;
  const index = assetRecord(normalizedPath, inferredRoot ? { ...options, rootPath: inferredRoot } : options, size, mtimeMs, existing);
  const [record] = await putAssetIndexes([index], {
    skipUnchanged: true, migrateLegacyTags: true, preserveProjectOwnership: true, expectedRelocationVersion,
  });
  return record;
}

export async function resolveIndexedAssetPath(assetId: string): Promise<string | null> {
  const record = await getAssetIndexById(assetId);
  if (!record || !(await pathExists(record.path))) return null;
  return record.path;
}
