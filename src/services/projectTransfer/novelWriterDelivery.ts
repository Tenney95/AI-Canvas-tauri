/** 接收 NovelWriter 发往本机已关联项目的新版原生包。 */
import { invoke } from '@tauri-apps/api/core';
import { t } from '../../i18n';
import type { CanvasProject } from '../../types';
import type { ProjectExchangeObject, ProjectExchangeValue } from '../../types/projectExchange';
import type { NativeProjectViewItem } from '../../store/nativeProjectView';
import { isNativeProjectReadyForDelivery } from '../../store/store.projects';
import { useAppStore } from '../../store/useAppStore';
import { beginNovelWriterProjectSync, getNovelWriterProjectLineage, subscribeNovelWriterProjectLink } from './novelWriterProjectLink';
import { closePreparedProjectImport, prepareNovelWriterProjectImport, type PreparedProjectImport, type ProjectImportPreview } from './projectImportService';
import { resolveProjectMergeV2 } from './projectMergeV2Service';
import { serializeProjectExchangeValue } from './projectExchangeFormat';
import { assertSelectedOutputHistoryFiles } from './projectOutputHistoryArchive';
import { readProjectArchiveV4Files } from './projectArchiveV4';

interface DeliveryRequest {
  requestId: string;
  lineageId: string;
  projectId: string;
  sha256: string;
  bytes: number;
  status?: 'needsReview';
}

type DeliveryStatus = 'needsReview' | 'applied' | 'noChanges' | 'rejected' | 'cancelled';
type ReviewDecision = 'applied' | 'noChanges' | 'cancelled';

export interface NovelWriterDeliveryReview {
  requestId: string;
  targetId: string;
  projectName: string;
  session: PreparedProjectImport;
  preview: ProjectImportPreview;
  assertTarget: (preview?: ProjectImportPreview | null) => void;
  assertReady: () => void;
  finish: (decision: ReviewDecision) => void;
}

function linkedTargets(projects: readonly CanvasProject[]) {
  const byLineage = new Map<string, { binding: { lineageId: string; projectId: string; projectName: string }; targetId: string } | null>();
  for (const view of projects as readonly Partial<NativeProjectViewItem>[]) {
    const native = view.nativeView;
    if (!native || native.episodeId !== null || view.parentId || !view.id || !view.name) continue;
    const lineageId = getNovelWriterProjectLineage(native.projectId);
    if (!lineageId) continue;
    byLineage.set(lineageId, byLineage.has(lineageId) ? null : {
      binding: { lineageId, projectId: native.projectId, projectName: view.name }, targetId: view.id,
    });
  }
  return [...byLineage.values()].filter((value) => value !== null);
}

function targetFor(request: DeliveryRequest) {
  return linkedTargets(useAppStore.getState().projects).find(({ binding }) =>
    binding.projectId === request.projectId && binding.lineageId === request.lineageId);
}

function assertDeliveryTarget(request: DeliveryRequest, session: PreparedProjectImport, preview?: ProjectImportPreview | null) {
  const target = targetFor(request);
  const source = session.nativeSource;
  if (!target || session.manifest.formatVersion !== 4 || source?.snapshot.lineageId !== request.lineageId) {
    throw new Error(t('NovelWriter 关联已变更，请在导出中心重新发送。'));
  }
  if (preview) {
    const update = preview.nativeUpdate;
    const head = source.payload.exchange.head;
    if (preview.sessionId !== session.id || preview.targetId !== target.targetId
      || update?.expected.aggregate.project.id !== request.projectId
      || update.expected.exchange?.lineageId !== request.lineageId || update.source.snapshot.lineageId !== request.lineageId
      || update.source.payload.exchange.head.canonicalVersion !== head.canonicalVersion
      || update.source.payload.exchange.head.revisionId !== head.revisionId) {
      throw new Error(t('预览后项目内容已变化，请重新对比'));
    }
  }
}

function losesLocalValue(local: ProjectExchangeValue | undefined, incoming: ProjectExchangeValue | undefined): boolean {
  if (local === undefined || local === null) return false;
  if (incoming === undefined || incoming === null || incoming === '' && local !== '') return true;
  if (Array.isArray(local)) {
    if (!Array.isArray(incoming)) return true;
    const remaining = new Map<string, number>();
    for (const item of incoming) {
      const key = serializeProjectExchangeValue(item);
      remaining.set(key, (remaining.get(key) ?? 0) + 1);
    }
    return local.some((item) => {
      const key = serializeProjectExchangeValue(item), count = remaining.get(key) ?? 0;
      if (!count) return true;
      remaining.set(key, count - 1);
      return false;
    });
  }
  if (typeof local === 'object') {
    if (typeof incoming !== 'object' || Array.isArray(incoming)) return true;
    return Object.keys(local).some((key) => !Object.hasOwn(incoming, key) || losesLocalValue(local[key], incoming[key]));
  }
  return false;
}

function exchangeObject(value: ProjectExchangeValue | undefined): value is ProjectExchangeObject {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

/** NovelWriter regenerates one script excerpt for each projected episode event. Keep its source identity for deletion checks. */
function stableGeneratedEvidence(graph: ProjectExchangeValue | undefined): ProjectExchangeValue | undefined {
  if (!exchangeObject(graph) || !Array.isArray(graph.nodes)) return graph;
  return { ...graph, nodes: graph.nodes.map((node) => {
    if (!exchangeObject(node) || node.origin !== 'ai' || node.kind !== 'event'
      || typeof node.id !== 'string' || !/^sg\.event\.ep\d+$/.test(node.id)
      || !Array.isArray(node.episodeIds) || node.episodeIds.length !== 1
      || !Array.isArray(node.evidence) || node.evidence.length !== 1) return node;
    const [evidence] = node.evidence;
    if (!exchangeObject(evidence) || typeof evidence.episodeId !== 'string' || evidence.episodeId !== node.episodeIds[0]
      || evidence.part !== 'script' || typeof evidence.quote !== 'string' || !evidence.quote.trim()
      || typeof evidence.sourceHash !== 'string' || !/^[0-9a-f]{64}$/.test(evidence.sourceHash)
      || typeof evidence.start !== 'number' || !Number.isSafeInteger(evidence.start) || evidence.start < 0
      || typeof evidence.end !== 'number' || !Number.isSafeInteger(evidence.end) || evidence.end <= evidence.start) return node;
    return { ...node, evidence: [{ ...evidence, quote: '', sourceHash: '', start: 0, end: 0 }] };
  }) };
}

export function needsNovelWriterDeliveryReview(preview: ProjectImportPreview): boolean {
  const update = preview.nativeUpdate;
  if (!update || update.editorChoiceRequired || update.plan.changes.some((change) => {
    if (change.conflict) return true;
    if (change.automatic !== 'incoming') return false;
    if (change.kind === 'project' && change.field === 'content.storyGraph') {
      return losesLocalValue(stableGeneratedEvidence(change.local), stableGeneratedEvidence(change.incoming));
    }
    return losesLocalValue(change.local, change.incoming);
  })) return true;
  try {
    const merged = resolveProjectMergeV2(update.plan, {});
    if (update.pendingOutputs.length) {
      assertSelectedOutputHistoryFiles(update.source, update.pendingOutputs, readProjectArchiveV4Files(merged), merged.media);
    }
    return false;
  } catch { return true; }
}

export function observeNovelWriterDelivery(presentReview: (review: NovelWriterDeliveryReview | null) => void,
  canReceive: () => boolean = () => true): () => void {
  const get = useAppStore.getState;
  const receipts = new Map<string, DeliveryStatus>();
  let stopped = false, polling = false, refreshPending = false, reviewId: string | undefined, published = '';

  async function flushReceipts() {
    for (const [requestId, status] of receipts) {
      try {
        await invoke('novelwriter_sync_respond', { requestId, status });
        if (receipts.get(requestId) === status) receipts.delete(requestId);
      } catch { /* 保留该回执并继续其它请求，直到回执可以落盘。 */ }
    }
  }

  async function processDelivery(request: DeliveryRequest): Promise<boolean> {
    const target = targetFor(request);
    if (!target) {
      receipts.set(request.requestId, 'rejected');
      return false;
    }
    const { targetId, binding: { projectName } } = target;
    const ready = () => isNativeProjectReadyForDelivery(get, request.projectId);
    function markForManualReview() {
      if (request.status === 'needsReview') return;
      receipts.set(request.requestId, 'needsReview');
      get().showToast(t('请先保存当前项目的编辑，再继续同步。'), 'info');
    }
    if (!ready()) {
      markForManualReview();
      return false;
    }
    let session: PreparedProjectImport | undefined, handedToReviewer = false, comparing = false;
    try {
      const prepared = await prepareNovelWriterProjectImport(request.requestId);
      session = prepared;
      if (stopped || !canReceive()) return false;
      assertDeliveryTarget(request, prepared);
      if (!ready()) {
        markForManualReview();
        return false;
      }
      comparing = true;
      const preview = await get().previewProjectImport(prepared, targetId);
      if (stopped || !canReceive()) return false;
      assertDeliveryTarget(request, prepared, preview);
      if (preview.plan.alreadyApplied) {
        receipts.set(request.requestId, 'noChanges');
        return false;
      }
      if (!ready()) {
        markForManualReview();
        return false;
      }
      if (request.status !== 'needsReview' && !needsNovelWriterDeliveryReview(preview)) {
        const clearSync = beginNovelWriterProjectSync(request.projectId);
        try {
          const updated = await get().importProject(prepared, preview, {}, { appendChat: false, appendMemories: false });
          if (updated !== request.projectId) throw new Error(t('项目导入未完成'));
          receipts.set(request.requestId, 'applied');
          get().showToast(t('NovelWriter 已同步到「{project}」', { project: projectName }));
          return false;
        } catch (error) {
          // 写入异常不自动重试。预览保留原操作，交由项目更新器核对或恢复。
          get().showToast(error instanceof Error ? error.message : t('导入失败'), 'error');
        } finally { clearSync(); }
      }
      if (stopped || !canReceive()) return false;
      reviewId = request.requestId;
      receipts.set(reviewId, 'needsReview');
      handedToReviewer = true;
      presentReview({ requestId: reviewId, targetId, projectName, session: prepared, preview,
        assertTarget: (current) => assertDeliveryTarget(request, prepared, current),
        assertReady: () => {
          if (!ready()) throw new Error(t('请先保存当前项目的编辑，再继续同步。'));
        },
        finish: (decision) => {
          if (reviewId !== request.requestId) return;
          receipts.set(reviewId, decision);
          reviewId = undefined;
          presentReview(null);
          void poll();
        },
      });
      return true;
    } catch (error) {
      if (!stopped && canReceive()) {
        if (comparing && !ready()) markForManualReview();
        else {
          receipts.set(request.requestId, 'rejected');
          get().showToast(error instanceof Error ? error.message : t('读取项目包失败'), 'error');
        }
      }
      return false;
    } finally {
      if (session && !handedToReviewer) await closePreparedProjectImport(session).catch(() => undefined);
    }
  }

  async function poll() {
    if (stopped) return;
    if (polling) {
      refreshPending = true;
      return;
    }
    polling = true;
    try {
      await flushReceipts();
      const state = get();
      if (state.projectInitialized && (state.projectLoadStatus === 'ready' || state.projectLoadStatus === 'readonly')) {
        const bindings = linkedTargets(state.projects).map(({ binding }) => binding);
        const snapshot = JSON.stringify(bindings);
        if (snapshot !== published) {
          await invoke('novelwriter_sync_publish_bindings', { bindings });
          published = snapshot;
        }
      }
      if (stopped || !canReceive() || reviewId || !get().projectInitialized || get().projectLoadStatus !== 'ready') return;
      const requests = await invoke<DeliveryRequest[]>('novelwriter_sync_list');
      for (const request of requests) {
        if (stopped || !canReceive()) break;
        if (receipts.has(request.requestId)) continue;
        const opened = await processDelivery(request);
        await flushReceipts();
        if (opened) break;
      }
    } catch { /* 下一次轮询重试 IPC；本机同步目录不可用时，常规项目包入口仍可使用。 */ }
    finally {
      polling = false;
      if (refreshPending) {
        refreshPending = false;
        void poll();
      }
    }
  }

  const unsubscribe = subscribeNovelWriterProjectLink(() => void poll());
  const refresh = () => void poll();
  window.addEventListener('focus', refresh);
  const interval = window.setInterval(() => { if (!polling) refresh(); }, 2000);
  void poll();
  return () => {
    stopped = true;
    unsubscribe();
    window.removeEventListener('focus', refresh);
    window.clearInterval(interval);
  };
}
