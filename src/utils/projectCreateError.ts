/**
 * projectCreateError — 格式化新建项目各阶段的错误提示，透出具体原因并过滤本地绝对路径。
 */
import { t } from '../i18n';
import { parseProjectStoreError } from '../services/projectStore/types';

export type ProjectCreateStage =
  | 'check-id'
  | 'create-storage'
  | 'refresh-catalog'
  | 'open-canvas';

const STAGE_LABELS: Record<ProjectCreateStage, string> = {
  'check-id': '校验项目标识',
  'create-storage': '创建项目目录与工程库',
  'refresh-catalog': '刷新项目列表',
  'open-canvas': '打开新建画布',
};

const MAX_REASON_LENGTH = 120;
const LOCAL_PATH_PATTERN = /(?:file:\/\/\/[^\s"'`<>|]+|(?:[A-Za-z]:[\\/]|\\\\|\/(?:Users|home|Volumes|var|tmp|private|etc|opt|mnt|media|root)\/)[^\s"'`<>|]+(?:[ \t]+[^\s"'`<>|]*[\\/][^\s"'`<>|]*)*)/g;

function normalizeKnownErrorReason(error: unknown): string | null {
  const name = error && typeof error === 'object' && 'name' in error && typeof (error as { name?: unknown }).name === 'string'
    ? (error as { name: string }).name
    : '';
  const rawMessage = error instanceof Error
    ? error.message
    : typeof error === 'string'
      ? error
      : error && typeof error === 'object' && 'message' in error && typeof (error as { message?: unknown }).message === 'string'
        ? (error as { message: string }).message
        : '';

  if (name === 'QuotaExceededError' || /QuotaExceededError/i.test(rawMessage)) {
    return t('本地存储空间不足，请清理磁盘或浏览器存储后重试');
  }
  if (name === 'VersionError') {
    return t('本地项目数据库版本较新，请升级到最新版本后重试');
  }
  if (name === 'SecurityError' || (name === 'InvalidStateError' && /database|indexeddb|storage/i.test(rawMessage))) {
    return t('本地存储暂不可用，请检查权限或稍后重试');
  }
  if (name === 'AbortError') {
    return t('本地存储写入中断，请重试');
  }
  if (rawMessage.includes('invalid-name')) {
    return t('项目名称无效，请修改后重试');
  }
  return null;
}

function sanitizeErrorText(raw: string): string | null {
  const firstLine = raw
    .split(/\r?\n/)
    .map((line) => line.trim())
    .find((line) => line.length > 0);
  if (!firstLine) return null;

  const redacted = firstLine
    .replace(LOCAL_PATH_PATTERN, '')
    .replace(/\(\s*\)|\[\s*\]/g, '')
    .replace(/\s+/g, ' ')
    .replace(/[:：,，;；。.!?！？\-\s]+$/g, '')
    .replace(/^[:：,，;；\-\s]+/g, '')
    .trim();

  if (!redacted) return null;
  if (redacted.length > MAX_REASON_LENGTH) {
    return `${redacted.slice(0, MAX_REASON_LENGTH - 1)}…`;
  }
  return redacted;
}

/** 提取适合展示给用户的具体错误原因；无有效原因或纯路径时返回 null。 */
export function extractSafeProjectErrorReason(error: unknown): string | null {
  const storeError = parseProjectStoreError(error);
  if (storeError) {
    return sanitizeErrorText(storeError.message);
  }
  const known = normalizeKnownErrorReason(error);
  if (known) return known;

  const raw = error instanceof Error
    ? error.message
    : typeof error === 'string'
      ? error
      : error && typeof error === 'object' && 'message' in error && typeof (error as { message?: unknown }).message === 'string'
        ? (error as { message: string }).message
        : '';
  return sanitizeErrorText(raw);
}

export function formatProjectCreateError(stage: ProjectCreateStage, error: unknown): string {
  const stageLabel = t(STAGE_LABELS[stage]);
  const reason = extractSafeProjectErrorReason(error);
  if (reason) {
    return t('新建项目失败（{stage}）：{reason}，已保留已有数据', { stage: stageLabel, reason });
  }
  return t('新建项目失败（{stage}），已保留已有数据', { stage: stageLabel });
}
