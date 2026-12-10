import type { NativeMediaLocalResult } from '../../../types/media';
import { safeExchangePath } from '../../projectTransfer/projectExchangeDomain';

/** 两代不可变的摘要路径；新根目录视频的摘要单独存于回执。 */
export function isNativeMediaContentPath(path: unknown, sha256: unknown): boolean {
  return typeof path === 'string' && typeof sha256 === 'string' && /^[a-f0-9]{64}$/.test(sha256)
    && (new RegExp(`^media/${sha256}\\.[a-z0-9]{1,16}$`).test(path)
      || new RegExp(`^imports/retained-${sha256}/${sha256}\\.[a-z0-9]{1,16}$`).test(path));
}

export function nativeMediaContentDigest(path: unknown): string | undefined {
  if (typeof path !== 'string') return undefined;
  const digest = /(?:^media\/|^imports\/retained-)([a-f0-9]{64})/.exec(path)?.[1];
  return digest && isNativeMediaContentPath(path, digest) ? digest : undefined;
}

/** 作品主根的相对路径可包含原生子根前缀。写入守卫也覆盖同一文件的大小写别名。 */
export function isNativeProjectMediaContentPath(path: unknown): boolean {
  if (typeof path !== 'string') return false;
  const relativePath = path.toLowerCase().replace(/^roots\/r2-[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}\//, '');
  return nativeMediaContentDigest(relativePath) !== undefined;
}
export function readNativeRootVideoProof(value: unknown): { bytes: number; sha256: string } | undefined {
  if (!value || typeof value !== 'object') return undefined;
  const proof = value as { bytes: number; sha256: string };
  return Reflect.ownKeys(proof).length === 2 && Object.hasOwn(proof, 'bytes') && Object.hasOwn(proof, 'sha256')
    && typeof proof.sha256 === 'string' && /^[a-f0-9]{64}$/.test(proof.sha256)
    && Number.isSafeInteger(proof.bytes) && proof.bytes > 0 ? { bytes: proof.bytes, sha256: proof.sha256 } : undefined;
}

export function isNativeNamedVideoPath(path: unknown): path is string {
  if (typeof path !== 'string' || /^[. ]/.test(path) || !/\.(?:mp4|webm|mov|mkv)$/i.test(path)
    || /[\/\\:*?"<>|]/.test(path)) return false;
  try { return safeExchangePath(path) === path; } catch { return false; }
}

export function isNativeNamedVideoResult(file: Partial<NativeMediaLocalResult> | null | undefined): file is NativeMediaLocalResult & { storage: 'project-root-video-v1' } {
  return file?.storage === 'project-root-video-v1' && isNativeNamedVideoPath(file.relativePath)
    && typeof file.sha256 === 'string' && /^[a-f0-9]{64}$/.test(file.sha256)
    && Number.isSafeInteger(file.bytes) && file.bytes! > 0;
}

export function isNativeMediaLocalResultPath(file: NativeMediaLocalResult): boolean {
  return file.storage === undefined ? isNativeMediaContentPath(file.relativePath, file.sha256) : isNativeNamedVideoResult(file);
}
