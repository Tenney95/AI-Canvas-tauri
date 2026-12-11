import type { MediaKind, NativeMediaLocalOutput } from '../../../types/media';
import { persistMediaUrlToProjectData, type FileTransferOptions } from '../../fileService';
import { captureNativeMediaLocalResult, inspectStagedNativeMediaResult, publishStagedNativeMediaResult,
  withNativeMediaResultStaging } from './nativeMediaLocalResult';

type NativeMediaResultOptions = Pick<FileTransferOptions, 'signal' | 'assertCurrent' | 'mediaDownloadAccess'> & {
  category: MediaKind;
  namedRootImage?: boolean;
  namedRootVideo?: boolean;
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
  { category, label, missingFileMessage, namedRootImage, namedRootVideo, ...options }: NativeMediaResultOptions,
): Promise<NativeMediaLocalOutput> {
  options.signal?.throwIfAborted();
  const namedImage = namedRootImage && category === 'image';
  const namedVideo = namedRootVideo && category === 'video';
  const save = async (transfer: FileTransferOptions) => {
    const saved = await persistMediaUrlToProjectData(url, canvasId, `ai-${category}`, label, transfer);
    if (!saved.filePath) throw new Error(missingFileMessage);
    options.signal?.throwIfAborted();
    return saved.filePath;
  };
  const file = namedImage || namedVideo
    ? await captureNativeMediaLocalResult(canvasId,
      await save({ ...options, ...(namedImage ? { namedRootImage: true } : { namedRootVideo: true }) }),
      namedImage ? 'project-root-image-v1' : 'project-root-video-v1')
    : await withNativeMediaResultStaging(canvasId, async (stage) => {
      const path = await save({ ...options, nativeResultStaging: stage });
      const staged = await inspectStagedNativeMediaResult(stage, path);
      return publishStagedNativeMediaResult(stage, staged, options);
    });
  options.signal?.throwIfAborted();
  return { ...file, category };
}
