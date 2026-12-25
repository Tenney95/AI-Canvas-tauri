/**
 * 生成产物的下载选项和本地保存。这里只处理已有结果，
 * 不得提交模型请求或确认任务完成，目标更新成功后由交付方结算。
 */
import type { NodeType } from '../../types';
import type { MediaKind } from '../../types/media';
import type { MediaDownloadAccess } from '../../types/aiTypes';
import { persistMediaUrlToProjectData, type FileTransferOptions, type PersistedProjectMedia } from '../fileService';

interface MediaDestination {
  projectId: string | null | undefined;
  nodeType: NodeType | MediaKind;
  label?: string;
  transfer?: FileTransferOptions;
  /** 普通远端视频可在原任务下续取。ComfyUI、本机暂存及对话沿用各自的重试策略。 */
  remoteVideo?: Pick<FileTransferOptions, 'assertCurrent'>;
}

export function persistMediaResult(
  source: { url: string; mediaDownloadAccess?: MediaDownloadAccess },
  { projectId, nodeType, label, transfer, remoteVideo }: MediaDestination,
): Promise<PersistedProjectMedia> {
  if (!projectId) return Promise.resolve({ mediaUrl: source.url, sourceUrl: source.url });

  let options = transfer;
  if (source.mediaDownloadAccess) options = { ...options, mediaDownloadAccess: source.mediaDownloadAccess };
  if (remoteVideo && nodeType === 'ai-video' && /^https?:/i.test(source.url)) {
    options = { ...options, ...remoteVideo, retryVideoDownload: true };
  }
  return options
    ? persistMediaUrlToProjectData(source.url, projectId, nodeType, label, options)
    : persistMediaUrlToProjectData(source.url, projectId, nodeType, label);
}
