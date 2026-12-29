/**
 * volcengineBillingService — 连接原生用量账本并提供查询、配置与导出接口。
 */
import { invoke } from '@tauri-apps/api/core';
import { mkdir } from '@tauri-apps/plugin-fs';
import { getBaseDir, getDefaultBaseDir, isTauriEnv, joinPath } from '../fs/core';
import { useAppStore } from '../../store/useAppStore';
import type { AppConfig } from '../../types';
import type { PriceQuote } from './volcenginePricing';
import type { LegacyProjectBinding } from '../../types/project';
import { getLegacyCanvasAliases } from '../projectExecutionCompatibility';
import { resolveProviderCatalogId } from '../ai/providerPolicies';
import { createPublicBillingStorageError } from './billingStorageErrors';

export { getBillingStorageErrorMessage } from './billingStorageErrors';

export type BillingStatus = 'submitting' | 'running' | 'succeeded' | 'failed' | 'cancelled' | 'unknown';

export interface BillingRun {
  id: string;
  appProjectId: string;
  appProjectName: string;
  connectionId: string;
  nodeId: string;
  nodeType: string;
  nodeLabel: string;
  modelType: 'image' | 'video';
  modelId: string;
  status: BillingStatus;
  submittedAt: number;
  finishedAt: number | null;
  taskId: string | null;
  requestId: string | null;
  prompt: string;
  inputJson: string;
  priceJson: string;
  estimatedMicros: number | null;
  calculatedMicros: number | null;
  amountConfidence: 'estimated' | 'calculated' | 'usage' | 'unknown';
  errorMessage: string | null;
}

export interface BillingFilter {
  appProjectId?: string;
  modelType?: 'image' | 'video';
  modelId?: string;
  status?: BillingStatus;
  from?: number;
  to?: number;
}

export interface BillingPage { items: BillingRun[]; total: number; estimatedMicros: number; calculatedMicros: number }

export const BILLING_STORAGE_CHANGED_EVENT = 'billing-storage-changed';
let synchronizedDirectory: string | null = null;

export async function setBillingStoragePath(path: string): Promise<string> {
  if (!isTauriEnv() || !path.trim()) return '';
  try {
    const directory = path.trim();
    const result = await invoke<string>('billing_set_storage_path', { path: directory });
    synchronizedDirectory = directory;
    window.dispatchEvent(new Event(BILLING_STORAGE_CHANGED_EVENT));
    return result;
  } catch (error) {
    throw createPublicBillingStorageError(error);
  }
}

type BillingStorageConfig = Pick<AppConfig, 'volcengineBillingPath'> & Partial<Pick<AppConfig, 'providers'>>;

async function resolveBillingDirectory(config: BillingStorageConfig): Promise<string> {
  const customDirectory = config.volcengineBillingPath?.trim();
  const root = customDirectory ? null : await getBaseDir();
  const directory = customDirectory || (root ? joinPath(root, 'billing') : null);
  if (!directory) throw new Error('无法确定账本的文件保存根目录');
  return directory;
}

/** 只检查已有文件，不能用 billing_query 探测：查询会初始化空库。 */
export async function hasBillingHistory(config: BillingStorageConfig = {}): Promise<boolean> {
  if (!isTauriEnv()) return false;
  try {
    return await invoke<boolean>('billing_has_history', { path: await resolveBillingDirectory(config) });
  } catch (error) { throw createPublicBillingStorageError(error); }
}

/** 保存前仍在使用旧根目录，按拟保存的设置只读检查目标；不改变同步状态。 */
export async function verifyBillingStorageRoot(
  config: Pick<AppConfig, 'baseDataDir' | 'volcengineBillingPath'>,
): Promise<void> {
  if (!isTauriEnv() || config.volcengineBillingPath?.trim()) return;
  try {
    const root = config.baseDataDir?.trim() || await getDefaultBaseDir();
    if (!root) throw new Error('无法确定账本的文件保存根目录');
    await invoke<boolean>('billing_has_history', { path: joinPath(root, 'billing'), checkSwitch: true });
  } catch (error) { throw createPublicBillingStorageError(error); }
}

/** 配置与目录授权完成后同步；没有火山连接且没有已有账本时不初始化。 */
export async function syncBillingStoragePath(config: BillingStorageConfig): Promise<void> {
  if (!isTauriEnv()) return;
  try {
    const directory = await resolveBillingDirectory(config);
    if (synchronizedDirectory === directory) return;
    const configured = Object.entries(config.providers ?? {}).some(([id, provider]) =>
      resolveProviderCatalogId(id, provider) === 'volcengine' && Boolean(provider.apiKey?.trim() || provider.apiKeyRef?.trim()));
    if (!configured && !await invoke<boolean>('billing_has_history', { path: directory })) return;
    if (!config.volcengineBillingPath?.trim()) await mkdir(directory, { recursive: true });
    await setBillingStoragePath(directory);
  } catch (error) { throw createPublicBillingStorageError(error); }
}

export const getBillingStoragePath = () =>
  invoke<string>('billing_get_storage_path');

export async function createBillingRun(input: {
  nodeId?: string;
  modelType: 'image' | 'video';
  modelId: string;
  prompt: string;
  details: Record<string, unknown>;
  quote: PriceQuote;
}): Promise<BillingRun | null> {
  if (!isTauriEnv() || !input.nodeId) return null;
  const nodeId = input.nodeId;
  const state = useAppStore.getState();
  const project = state.projects.find((item) => item.id === state.currentProjectId);
  const node = state.nodes.find((item) => item.id === nodeId);
  if (!project || !node) return null;
  const run: BillingRun = {
    id: crypto.randomUUID(), appProjectId: project.id, appProjectName: project.name,
    connectionId: 'volcengine',
    nodeId, nodeType: node.type || input.modelType, nodeLabel: String(node.data.label || ''),
    modelType: input.modelType, modelId: input.modelId, status: 'submitting',
    submittedAt: Date.now(), finishedAt: null, taskId: null, requestId: null,
    prompt: input.prompt, inputJson: JSON.stringify(input.details), priceJson: JSON.stringify(input.quote),
    estimatedMicros: input.quote.amountMicros, calculatedMicros: null,
    amountConfidence: 'estimated', errorMessage: null,
  };
  await invoke('billing_upsert', { run });
  return run;
}

export async function updateBillingRun(run: BillingRun | null, patch: Partial<BillingRun>): Promise<BillingRun | null> {
  if (!run) return null;
  const next = { ...run, ...patch, errorMessage: patch.errorMessage ? sanitizeBillingError(patch.errorMessage) : patch.errorMessage === null ? null : run.errorMessage };
  try { await invoke('billing_upsert', { run: next }); }
  catch { useAppStore.getState().showToast('火山方舟调用已执行，但费用记录更新失败', 'error'); }
  return next;
}

export function sanitizeBillingError(message: string): string {
  const status = message.match(/\bHTTP\s*(\d{3})\b/i)?.[1];
  if (status) return `HTTP ${status}`;
  if (/取消|abort/i.test(message)) return '请求或任务已取消';
  if (/超时|timeout/i.test(message)) return '请求或轮询超时';
  if (/任务失败|failed/i.test(message)) return '方舟任务失败';
  return '请求或结果处理失败（详细错误未保存）';
}

export const queryBillingRuns = (filter: BillingFilter, page = 1, pageSize = 30) =>
  invoke<BillingPage>('billing_query', { filter, page, pageSize });
/** 只读owner汇总：在SQLite原Canvas alias集合上统一分页/求和，不搬账、不重算费用。 */
export function queryOwnerBillingRuns(projectId: string, bindings: readonly LegacyProjectBinding[],
  filter: Omit<BillingFilter, 'appProjectId'> = {}, page = 1, pageSize = 30) {
  const appProjectIds = getLegacyCanvasAliases(projectId, bindings);
  if (appProjectIds.length > 512) throw new Error('项目历史画布数量超过单次账本查询上限，请按画布查询');
  return invoke<BillingPage>('billing_query', { filter: { ...filter, appProjectIds }, page, pageSize });
}
export const findBillingRunByTask = (taskId: string, appProjectId: string) =>
  invoke<BillingRun | null>('billing_get_by_task', { taskId, appProjectId });
export const previewBillingClear = (filter: BillingFilter) =>
  invoke<BillingPage>('billing_clear_preview', { filter });
export const clearBillingRuns = (filter: BillingFilter, expectedCount: number) =>
  invoke<number>('billing_clear', { filter, expectedCount });
export const exportBillingRuns = (filter: BillingFilter, includePrompts: boolean) =>
  invoke<number[]>('billing_export', { filter, includePrompts });
