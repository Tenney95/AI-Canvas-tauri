import type { MediaKind, NativeMediaLocalOutput, NativeMediaLocalResult } from '../../../types/media';
import type { NativeMediaTaskRecord } from '../../indexedDb/nativeMediaTaskRepository';
import { sha256BytesHex } from '../../mediaDataUrl';
import type { FileTransferOptions } from '../../fileService';
import { persistMediaResult } from '../mediaResultPersistence';
import { isNativeMediaContentPath } from './nativeMediaContentPath';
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
  const publication: Pick<FileTransferOptions, 'nativePublicationKey' | 'detachedImage'> = {};
  let detachedFile: NativeMediaLocalResult | undefined;
  if ((namedImage || namedVideo) && candidate) {
    const { record, taskId, ordinal } = candidate;
    if (!record.resultRootRef || !record.operationId || !Number.isSafeInteger(ordinal) || ordinal < 0) {
      throw new Error('原任务候选身份缺失');
    }
    publication.nativePublicationKey = await sha256BytesHex(new TextEncoder().encode(JSON.stringify([
      record.ownerProjectId, record.resultRootRef, canvasId, category, record.operationId, taskId ?? null, ordinal,
    ])));
    if (namedImage && record.ownerProjectId) {
      const { ownerProjectId } = record;
      publication.detachedImage = {
        ownerProjectId,
        onPublished(proof) {
          if (detachedFile || proof.ownerProjectId !== ownerProjectId || proof.canvasId !== canvasId
            || proof.publicationKey !== publication.nativePublicationKey || proof.file.storage !== undefined
            || !proof.file.relativePath.startsWith('media/') || !isNativeMediaContentPath(proof.file.relativePath, proof.file.sha256)) {
            throw new Error('原图保存证明与本次任务不符');
          }
          detachedFile = { ...proof.file };
        },
      };
    }
  }
  const save = async (transfer: FileTransferOptions) => {
    const saved = await persistMediaResult({ url }, { projectId: canvasId, nodeType: `ai-${category}`, label, transfer });
    if (!saved.filePath) throw new Error(missingFileMessage);
    options.signal?.throwIfAborted();
    return saved.filePath;
  };
  const saveNamed = async () => {
    const path = await save({ ...options, ...publication, ...(namedImage ? { namedRootImage: true } : { namedRootVideo: true }) });
    if (!detachedFile) {
      return captureNativeMediaLocalResult(canvasId, path, namedImage ? 'project-root-image-v1' : 'project-root-video-v1',
        publication.nativePublicationKey, ...(namedVideo ? [options] : []));
    }
    // 只接受本次发布回传的原工程证明，不能从文件名或下载路径猜测是否已改用摘要交付。
    const saved = await captureNativeMediaLocalResult(canvasId, path, undefined, undefined, options);
    if (saved.storage !== undefined || saved.relativePath !== detachedFile.relativePath
      || saved.bytes !== detachedFile.bytes || saved.sha256 !== detachedFile.sha256) {
      throw new Error('原图保存证明与最终文件不符');
    }
    return saved;
  };
  const file = namedImage || namedVideo
    ? await saveNamed()
    : await withNativeMediaResultStaging(canvasId, async (stage) => {
      const path = await save({ ...options, nativeResultStaging: stage });
      const staged = await inspectStagedNativeMediaResult(stage, path);
      return publishStagedNativeMediaResult(stage, staged, options);
    });
  options.signal?.throwIfAborted();
  return { ...file, category };
}
