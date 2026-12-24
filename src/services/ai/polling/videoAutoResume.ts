/** 视频只读续查随原画布运行，不依赖节点是否在可见区域。 */
import { useAppStore } from '../../../store/useAppStore';
import { captureLegacyCanvasContext, isProjectExpectedContextCurrent } from '../../projectExecutionContext';
import { isNativePollNetworkError, isPollTimeoutError, PollTaskFailedError } from '../../pollTask';
import { HttpResponseError } from '../httpUtils';
import { RunningHubRequestError } from '../providers/runninghubClient';
import { MediaPersistenceError } from '../../fileService';

const delays = [5_000, 15_000, 30_000, 60_000];
const limit = 2 * 60 * 60 * 1000;
const transientStatuses = new Set([408, 429, 500, 502, 503, 504]);

export function isTransientVideoQueryStatus(status?: number): boolean {
  return status !== undefined && transientStatuses.has(status);
}

/** 仅接受查询阶段的临时错误。未知响应、业务失败及用户取消不靠文案猜测。 */
export function isTransientVideoQueryError(error: unknown): boolean {
  if (MediaPersistenceError.fromError(error)) return false;
  for (let depth = 0; depth < 8 && error instanceof Error; depth++, error = error.cause) {
    if (error.name === 'AbortError' || error instanceof PollTaskFailedError) return false;
    if (error instanceof RunningHubRequestError) return error.code === undefined && isTransientVideoQueryStatus(error.httpStatus);
    if (error instanceof HttpResponseError) return !error.definitiveFailure && !error.message.startsWith('模型结果下载失败')
      && isTransientVideoQueryStatus(error.status);
    if (isPollTimeoutError(error) || isNativePollNetworkError(error) || error.name === 'NetworkError'
      || (error instanceof TypeError && /failed to fetch|network ?error|load failed|connection (?:reset|closed)/i.test(error.message))) return true;
  }
  return false;
}

export type VideoAutoPauseReason = 'auto_expired' | 'canvas_changed' | 'connection_changed' | 'credential_changed' | 'missing_key';

interface VideoQuery {
  projectId: string;
  nodeId: string;
  identity: string;
  connectionId?: string;
  onPause?: (reason: VideoAutoPauseReason) => void;
  resume: (signal: AbortSignal) => Promise<void | 'busy'>;
}

interface WaitingVideo {
  projectId: string;
  identity: string;
  running: boolean;
  again: boolean;
  stop: (abort?: boolean) => void;
}

const waiting = new Map<string, WaitingVideo>();
const listeners = new Set<() => void>();

export function subscribeVideoAutoResume(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function isVideoAutoResuming(projectId: string | null | undefined, nodeId: string): boolean {
  return !!projectId && waiting.get(nodeId)?.projectId === projectId;
}

export function stopVideoAutoResume(nodeId: string, projectId?: string | null): void {
  const entry = waiting.get(nodeId);
  if (entry && (!projectId || projectId === entry.projectId)) entry.stop(true);
}

/** 同一回执只挂一个计时器。只有恢复器再次确认临时中断才排下一轮。 */
export function scheduleVideoAutoResume({ projectId, nodeId, identity, connectionId, resume, onPause }: VideoQuery): boolean {
  const store = useAppStore.getState();
  const context = captureLegacyCanvasContext(store);
  const data = store.nodes.find((node) => node.id === nodeId)?.data;
  if (!context || context.canvasId !== projectId || store.currentProjectId !== projectId
    || data?.type !== 'ai-video' || data.role === 'source' || data.status === 'success') return false;
  const previous = waiting.get(nodeId);
  if (previous?.identity === identity && previous.projectId === projectId) {
    if (previous.running) previous.again = true;
    return true;
  }
  previous?.stop(true);
  const { prompt, model, provider, videoUrl, artifactId, workflowId } = data;
  const originalConnection = connectionId ? store.config.providers[connectionId] : undefined;
  const controller = new AbortController();
  const deadline = performance.now() + limit;
  let attempt = 0;
  let timer: ReturnType<typeof setTimeout>;
  const entry: WaitingVideo = {
    projectId, identity, running: false, again: false,
    stop(abort = false) {
      if (waiting.get(nodeId) !== entry) return;
      waiting.delete(nodeId);
      clearTimeout(timer);
      unsubscribe();
      if (abort) controller.abort();
      listeners.forEach((listener) => listener());
    },
  };
  // 切换项目、删除或替换节点时不向新节点投影上一轮的诊断。
  function interruption(): VideoAutoPauseReason | 'stale' | undefined {
    const state = useAppStore.getState();
    if (!isProjectExpectedContextCurrent(context!, state, { checkCanvasRevision: false })) return 'stale';
    const current = state.nodes.find((node) => node.id === nodeId)?.data;
    if (current?.type !== 'ai-video' || current.role === 'source'
      || !entry.running && (current.status === 'success' || current.videoUrl !== videoUrl || current.artifactId !== artifactId)) return 'stale';
    if (current.model !== model || current.provider !== provider || current.prompt !== prompt || current.workflowId !== workflowId) {
      return 'canvas_changed';
    }
    const connection = connectionId ? state.config.providers[connectionId] : undefined;
    if (connection?.baseUrl !== originalConnection?.baseUrl || connection?.catalogId !== originalConnection?.catalogId) return 'connection_changed';
    if (connection?.apiKey !== originalConnection?.apiKey) return connection?.apiKey ? 'credential_changed' : 'missing_key';
  }
  const unsubscribe = useAppStore.subscribe((state, before) => {
    if (state.nodes === before.nodes && state.currentProjectId === before.currentProjectId
      && state.projectExecutionContext === before.projectExecutionContext && state.config === before.config
      && state.projectLoadStatus === before.projectLoadStatus) return;
    const reason = interruption();
    if (!reason) return;
    entry.stop(true);
    if (reason !== 'stale') onPause?.(reason);
  });
  const expire = () => {
    if (waiting.get(nodeId) !== entry) return;
    const current = !interruption();
    const active = entry.running && current;
    const before = useAppStore.getState().nodes.find((node) => node.id === nodeId)?.data;
    entry.stop(true);
    const state = useAppStore.getState();
    const after = state.nodes.find((node) => node.id === nodeId)?.data;
    if (!current || !after || interruption() || after.status === 'success' || after.status === 'error'
      || after.mediaTaskState === 'submit_unknown') return;
    const saving = before?.mediaTaskStage === 'saving' || before?.mediaTaskState === 'delivery_pending'
      || after.mediaTaskStage === 'saving' || after.mediaTaskState === 'delivery_pending';
    if (active && after.status === 'loading') {
      state.updateNodeDataTransient(nodeId, { status: 'idle', mediaTaskState: saving ? 'delivery_pending' : 'paused', mediaTaskStage: undefined });
    }
    if (!saving) onPause?.('auto_expired');
  };
  function arm() {
    const remaining = deadline - performance.now();
    const delay = delays[Math.min(attempt++, delays.length - 1)];
    timer = remaining <= delay ? setTimeout(expire, Math.max(0, remaining)) : setTimeout(() => { void query(); }, delay);
  }
  async function query() {
    if (waiting.get(nodeId) !== entry || interruption()) return entry.stop();
    if (performance.now() >= deadline) return expire();
    entry.running = true;
    entry.again = false;
    timer = setTimeout(expire, deadline - performance.now());
    try {
      if (await resume(controller.signal) === 'busy') entry.again = true;
    } catch {
      // 恢复器在原节点投影终态或暂停原因。不能对任意异常重试。
    } finally {
      clearTimeout(timer);
      entry.running = false;
      if (waiting.get(nodeId) === entry && entry.again && !interruption()) arm();
      else entry.stop();
    }
  }
  waiting.set(nodeId, entry);
  arm();
  listeners.forEach((listener) => listener());
  return true;
}
