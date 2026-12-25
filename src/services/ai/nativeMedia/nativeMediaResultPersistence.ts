import type { MediaKind, NativeMediaLocalOutput } from '../../../types/media';
import type { NativeMediaTaskRecord } from '../../indexedDb/nativeMediaTaskRepository';
import { sha256BytesHex } from '../../mediaDataUrl';
import type { FileTransferOptions } from '../../fileService';
import { persistMediaResult } from '../mediaResultPersistence';
import { captureNativeMediaLocalResult, inspectStagedNativeMediaResult, publishStagedNativeMediaResult,
  withNativeMediaResultStaging } from './nativeMediaLocalResult';

type NativeMediaResultOptions = Pick<FileTransferOptions, 'signal' | 'assertCurrent' | 'mediaDownloadAccess' | 'retryVideoDownload'> & {
  category: MediaKind;
  namedRootImage?: boolean;
  namedRootVideo?: boolean;
  candidate?: {
    record: Pick<NativeMediaTaskRecord, 'ownerProjectId' | 'operationId' | 'resultRootRef'>;
    taskId?: string;
    ordinal: number;
  };
  label: string;
  missingFileMessage: string;
};

/**
 * 将单个产物保存到原画布并核验本地文件摘要。
 * 调用方按执行阶段提供适用的鉴权、取消信号及上下文校验，并负责候选顺序和回执结算。
 */
export async function persistNativeMediaResult(
  url: string,
  canvasId: string,
  { category, label, missingFileMessage, namedRootImage, namedRootVideo, candidate, ...options }: NativeMediaResultOptions,
): Promise<NativeMediaLocalOutput> {
  options.signal?.throwIfAborted();
  const namedImage = namedRootImage && category === 'image';
  const namedVideo = namedRootVideo && category === 'video';
  if (category === 'video') options.retryVideoDownload ??= true;
  const publication: Pick<FileTransferOptions, 'nativePublicationKey'> = {};
  if ((namedImage || namedVideo) && candidate) {
    const { record, taskId, ordinal } = candidate;
    if (!record.resultRootRef || !record.operationId || !Number.isSafeInteger(ordinal) || ordinal < 0) {
      throw new Error('原任务候选身份缺失');
    }
    publication.nativePublicationKey = await sha256BytesHex(new TextEncoder().encode(JSON.stringify([
      record.ownerProjectId, record.resultRootRef, canvasId, category, record.operationId, taskId ?? null, ordinal,
    ])));
  }
  const save = async (transfer: FileTransferOptions) => {
    const saved = await persistMediaResult({ url }, { projectId: canvasId, nodeType: `ai-${category}`, label, transfer });
    if (!saved.filePath) throw new Error(missingFileMessage);
    options.signal?.throwIfAborted();
    return saved.filePath;
  };
  const file = namedImage || namedVideo
    ? await captureNativeMediaLocalResult(canvasId,
      await save({ ...options, ...publication, ...(namedImage ? { namedRootImage: true } : { namedRootVideo: true }) }),
      namedImage ? 'project-root-image-v1' : 'project-root-video-v1', publication.nativePublicationKey, ...(namedVideo ? [options] : []))
    : await withNativeMediaResultStaging(canvasId, async (stage) => {
      const path = await save({ ...options, nativeResultStaging: stage });
      const staged = await inspectStagedNativeMediaResult(stage, path);
      return publishStagedNativeMediaResult(stage, staged, options);
    });
  options.signal?.throwIfAborted();
  return { ...file, category };
}
