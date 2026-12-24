/** 只显示经过分类的原因。错误正文、上游地址和凭据不参与插值。 */
import type { useT } from '../../../i18n';
import type { BaseNodeData } from '../../../types';
import { type PendingTask, type getNativeVideoRecoveryDiagnostic, videoDiagnostic } from '../../../services/pollManager';
import { MediaPersistenceError } from '../../../services/fileService';

const EMPTY_VIDEO_RECEIPT = '生成媒体未能写入项目目录：视频下载返回空文件，可重试下载原任务';

type Translate = ReturnType<typeof useT>;
type MediaFailureDiagnostic = PendingTask['mediaFailureDiagnostic'] | ReturnType<typeof getNativeVideoRecoveryDiagnostic>;

export function formatMediaFailure(t: Translate, diagnostic: MediaFailureDiagnostic, canvasChanged = false): string | undefined {
  if (diagnostic?.kind === 'task_mismatch') return t('查询结果与原任务不匹配，请核对服务商任务记录');
  if (diagnostic?.kind === 'query_incomplete') return t('原任务查询未取得可用的视频结果，可稍后继续查询');
  if (diagnostic?.kind === 'delivery_incomplete') return t('视频已保存到本机，尚未回填到节点');
  const status = safeStatus(diagnostic);
  if (diagnostic?.kind === 'persistence') {
    if (status !== undefined) return t(status === 401 || status === 403 ? '下载鉴权被拒绝（HTTP {status}），请检查原连接的 Key 或权限'
      : status === 404 || status === 410 ? '下载地址已失效或资源不存在（HTTP {status}），可继续查询原任务'
        : '媒体下载失败（HTTP {status}），原任务已保留', { status });
    return t({
      ...MediaPersistenceError.storageMessages,
      timeout: '媒体下载等待超时，请检查网络后重试',
      network: '媒体下载连接中断，请检查网络后重试',
      path_access: '保存目录未获应用授权，请在设置中重新选择目录',
      permission: '保存目录无法写入，请检查目录权限',
      disk_space: '目标磁盘空间不足，清理后可继续保存',
      missing_file: '项目目录或源文件不存在，请检查保存位置',
      invalid_media: '下载内容为空、不完整或格式无效，可继续取回原任务',
      connection_changed: '原连接或接口地址已变化，请检查原连接配置',
      missing_key: '原连接尚未填写 Key，请补填后继续保存',
      unknown: '媒体保存失败，请检查保存目录和媒体来源',
      http: '媒体下载请求失败，原任务已保留',
    }[diagnostic.failureKind ?? 'unknown']);
  }
  if (diagnostic?.kind === 'canvas_changed' || canvasChanged) return t('画布已变化，结果未回填；请在原节点继续取回');
  if (status !== undefined) return t(status === 504 || status === 408 ? '等待服务商响应超时（HTTP {status}）'
    : status === 429 ? '接口限频或容量不足（HTTP {status}）'
      : status >= 500 ? '服务商或网关返回异常（HTTP {status}）' : '接口请求被拒绝（HTTP {status}）', { status });
  if (diagnostic?.kind === 'timeout') return t('等待服务商响应超时，尚未确认最终结果');
  if (diagnostic?.kind === 'network') return t('网络连接中断，未收到完整结果');
}

function safeStatus(diagnostic: MediaFailureDiagnostic): number | undefined {
  const status = diagnostic?.kind === 'http' || diagnostic?.kind === 'persistence' ? diagnostic.httpStatus : undefined;
  return typeof status === 'number' && Number.isInteger(status) && status >= 400 && status <= 599 ? status : undefined;
}

function videoHttpHint(t: Translate, status: number, download: boolean) {
  if (download) {
    if (status === 401) return t('视频下载未通过身份验证（HTTP {status}）。请检查原连接的 API Key 后继续保存。', { status });
    if (status === 403) return t('视频下载被拒绝（HTTP {status}）。请检查成片访问权限，或继续查询以获取新的下载地址。', { status });
    if (status === 404 || status === 410) return t('下载地址已失效或资源不存在（HTTP {status}），可继续查询原任务', { status });
    return t('视频下载失败（HTTP {status}）。请检查网络后继续取回原结果。', { status });
  }
  if (status === 401) return t('查询未通过身份验证（HTTP {status}）。请在设置中核对原连接的 API Key 后继续查询。', { status });
  if (status === 403) return t('原账号无权查询此任务（HTTP {status}）。请检查账号和任务访问权限。', { status });
  if (status === 404 || status === 410) return t('服务商找不到原任务（HTTP {status}）。请到原平台核对任务记录，避免重复生成。', { status });
  if (status === 429) return t('查询受限（HTTP {status}）。请稍后继续查询原任务。', { status });
  if (status === 408 || status >= 500) return t('查询暂时没有结果（HTTP {status}）。请稍后继续查询原任务。', { status });
  return t('查询请求被拒绝（HTTP {status}）。请核对原连接和平台任务记录。', { status });
}

interface VideoHintOptions {
  task?: PendingTask;
  diagnostic?: MediaFailureDiagnostic;
  state?: BaseNodeData['mediaTaskState'];
  stopped?: boolean;
  error?: unknown;
}

/** 调用方只传入已匹配的这一轮回执，自动查询和 ComfyUI 继续沿用各自状态。 */
export function formatVideoRecoveryHint(t: Translate, { task, diagnostic, state, stopped, error }: VideoHintOptions): string {
  if (state === 'submit_unknown' || task?.mediaRecoveryState === 'submit_unknown' || task?.mediaSubmissionUncertain
    || task?.runninghubSubmissionUncertain || task?.workflowApi?.state === 'submit_unknown') {
    return t('提交状态未知，请到对应平台核对；应用不会自动重新生成。');
  }
  const saving = state === 'delivery_pending' || task?.mediaRecoveryState === 'delivery_pending'
    || task?.runninghubRecoveryState === 'save_pending' || task?.workflowApi?.state === 'save_pending';
  const failure = error === undefined ? undefined : videoDiagnostic(error);
  const reason = diagnostic ?? (failure?.kind === 'query_incomplete' ? undefined : failure) ?? task?.mediaFailureDiagnostic;
  const status = safeStatus(reason);
  if (status !== undefined) return videoHttpHint(t, status, saving || reason?.kind === 'persistence');
  switch (reason?.kind) {
    case 'auto_expired': return t('自动查询已满 2 小时，尚未确认最终结果。请继续查询原任务，避免重复生成。');
    case 'missing_key': return t('原连接未填写 API Key。请在设置中补填后继续查询。');
    case 'connection_changed': return t('原连接或模型配置已变化。请恢复原连接、接口地址和模型后继续查询。');
    case 'credential_changed': return t('原账户的 API Key 已变化，请恢复原凭据后继续查询');
    case 'auth_rejected': return t('查询未通过身份验证。请核对原连接的 API Key 和账号权限。');
    case 'unknown_status': return t('服务商返回了无法识别的任务状态。请到原平台核对进度。');
    case 'network': return t(saving ? '媒体下载连接中断，请检查网络后重试' : '网络连接中断。请检查网络后继续查询原任务。');
    case 'timeout': return t(saving ? '媒体下载等待超时，请检查网络后重试' : '等待服务商响应超时。请稍后继续查询原任务。');
    case 'delivery_incomplete': return t('视频已保存到本机，尚未回填到节点。请返回原节点继续保存。');
  }
  const message = formatMediaFailure(t, reason?.kind === 'query_incomplete' ? undefined : reason, task?.mediaRecoveryReason === 'canvas_changed');
  if (message) return message;
  // 完整匹配已知的旧回执，避免把动态拼接的错误正文直接用作翻译词条。
  if (task?.videoRecoveryMessage === EMPTY_VIDEO_RECEIPT) return t(EMPTY_VIDEO_RECEIPT);
  // 旧视频回执可能只有本机生成的下载提示。重新按固定分类取文案，不能回显任意字符串。
  if (typeof task?.videoRecoveryMessage === 'string' && task.videoRecoveryMessage.startsWith('生成媒体未能写入项目目录：')) {
    const old = new MediaPersistenceError(task.videoRecoveryMessage);
    if (old.failureKind === 'invalid_media') return t(old.message);
    if (old.failureKind !== 'unknown') return formatMediaFailure(t, { kind: 'persistence', failureKind: old.failureKind, httpStatus: old.httpStatus })!;
  }
  if (saving) return t('尚未确认视频是否保存成功。请检查项目目录后继续保存原结果。');
  if (stopped || task?.videoQueryStopped) return t('已停止本地查询。可继续查询原任务，远端状态请到平台核对。');
  if (task?.mediaRecoveryReason === 'query_timeout') return t('等待服务商响应超时。请稍后继续查询原任务。');
  return t('原任务查询未取得可用的视频结果，可稍后继续查询');
}
