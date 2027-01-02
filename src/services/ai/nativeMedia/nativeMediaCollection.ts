/** 完整本机产物集合与旧单结果／APIMart 合同的只读兼容投影。 */
import type { NativeMediaLocalOutput } from '../../../types/media';
import type { NativeMediaTaskRecord } from '../../indexedDb/nativeMediaTaskRepository';
import { nativeImageBatchResults } from './nativeImageBatch';
import { safeExchangePath } from '../../projectTransfer/projectExchangeDomain';
import { isNativeMediaLocalResultPath } from './nativeMediaContentPath';
import { validateNativeAudioContentFile } from '../../nativeAudioContent';

export const MAX_NATIVE_MEDIA_OUTPUTS = 128;
/** 已取得完整本机成片的原 ComfyUI 画布回执，可以直接交付，无须再查工作流。 */
export function isSavedComfyVideo(record: NativeMediaTaskRecord): boolean {
  return record.providerConfigId === 'comfyui' && record.category === 'video' && record.status === 'submitted'
    && !record.targetNodeType && !record.syncDownload && record.origin?.deliveryMode !== 'chat'
    && (!record.recovery || record.recovery.kind === 'workflow')
    && (record.localResults
      ? record.localResults.length > 0 && record.localResults.every((file) => file.category === 'video')
      : record.submissionKind === 'sync' && !!record.localResult);
}

/** 已取得完整本机成片的非 ComfyUI 画布视频回执，可在用户或显式续取时安全回填原节点。 */
export function isSavedProviderVideo(record: NativeMediaTaskRecord): boolean {
  return record.providerConfigId !== 'comfyui' && record.category === 'video' && record.status === 'submitted'
    && !record.targetNodeType && !record.syncDownload && record.origin?.deliveryMode !== 'chat'
    && (record.localResults
      ? record.localResults.length > 0 && record.localResults.every((file) => file.category === 'video')
      : record.submissionKind === 'sync' && !!record.localResult);
}

export function validateNativeMediaLocalOutputs(value: readonly NativeMediaLocalOutput[]): void {
  if (!Array.isArray(value) || !value.length || value.length > MAX_NATIVE_MEDIA_OUTPUTS) throw new Error('原媒体产物集合不完整或超过上限');
  for (const file of value) {
    if (!file || ![Object.prototype, null].includes(Object.getPrototypeOf(file))
      || Reflect.ownKeys(file).some((key) => typeof key !== 'string' || !['category', 'relativePath', 'bytes', 'sha256', 'musicTrackFile', 'storage'].includes(key)
        || !('value' in Object.getOwnPropertyDescriptor(file, key)!))
      || !['image', 'video', 'audio'].includes(file.category) || !Number.isSafeInteger(file.bytes) || file.bytes <= 0
      || typeof file.sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(file.sha256)
      || typeof file.relativePath !== 'string' || safeExchangePath(file.relativePath) !== file.relativePath
      || file.storage === 'project-root-video-v1' && file.category !== 'video'
      || file.storage === 'project-root-image-v1' && file.category !== 'image'
      || !isNativeMediaLocalResultPath(file)) throw new Error('原媒体产物缺少受控文件身份');
    if (file.musicTrackFile !== undefined) {
      if (file.category !== 'audio') throw new Error('音轨资料只能绑定音频产物');
      validateNativeAudioContentFile(file.musicTrackFile);
    }
  }
}
export function nativeMediaLocalOutputs(record: Pick<NativeMediaTaskRecord, 'localResults' | 'localResult' | 'apimartImageBatch' | 'category'>): NativeMediaLocalOutput[] {
  if (record.localResults) { validateNativeMediaLocalOutputs(record.localResults); return structuredClone(record.localResults); }
  if (record.apimartImageBatch) return nativeImageBatchResults(record).map((file) => ({ ...file, category: 'image' }));
  return record.localResult ? [{ ...record.localResult, category: record.category }] : [];
}
