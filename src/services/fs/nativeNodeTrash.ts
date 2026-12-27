/** 新结构节点回收前核对整作品引用；只排除本次删除节点，不改写回执或恢复材料。 */
import { invoke } from '@tauri-apps/api/core';
import { nativeChatImagePaths } from '../../utils/chatImageReference';
import { configValuesEqual } from '../configPatch';
import { readNativeProjectCapture } from '../indexedDb/nativeProjectRepository';
import { getConversationMessages, getProjectConversations } from '../indexedDbService';
import { getNativeProjectOwner, getProjectDataDir } from './core';
import { nativeMediaLocalOutputs } from '../ai/nativeMedia/nativeMediaCollection';
import { isNativeNamedVideoPath } from '../ai/nativeMedia/nativeMediaContentPath';
import { validateNativeMediaTaskRecord, type NativeMediaTaskRecord } from '../indexedDb/nativeMediaTaskRepository';
import { isNativeWorkflowReceiptFor, validateNativeWorkflowReceipt, type NativeWorkflowReceipt } from '../indexedDb/nativeWorkflowRepository';
import type { NativeOutputHistoryProjection } from '../indexedDb/nativeOutputHistory';
import type { NativeMediaTrashIntent } from './undoTrashJournal';
import { readNativeGeneratedImageOwnership, type NativeGeneratedImageOwnership } from '../indexedDb/nativeGeneratedImageOwnership';
import {
  collectNativeStorageReferences, nativeStorageProjectProtected, nativeStorageProjectRows,
  readNativeStorageSnapshot,
} from './nativeStorageReferences';

type Capture = NonNullable<Awaited<ReturnType<typeof readNativeProjectCapture>>>;
type ProjectRows = ReturnType<typeof nativeStorageProjectRows>;

/** 原生生成历史已由回执保护；所有会话（包括可恢复会话）的附件另外参与核对。 */
async function collectRelatedReferences(capture: Capture, rows: ProjectRows,
  collect: (value: unknown, rootRef: string) => void): Promise<void> {
  const { project, canvases } = capture.aggregate;
  const identities = new Set([project.id, ...canvases.map((item) => item.id),
    ...rows.retired.filter((item) => item.kind === 'canvas').map((item) => item.id)]);
  for (const id of identities) {
    const rootRef = canvases.find((item) => item.id === id)?.storageRootRef ?? project.storageRootRef;
    const conversations = await getProjectConversations(id, { includeDeleted: true });
    for (const conversation of conversations) {
      let offset = 0;
      while (true) {
        const page = await getConversationMessages(conversation.id, offset, 200);
        collect(page.messages, rootRef);
        offset += page.messages.length;
        if (offset >= page.total) break;
        if (!page.messages.length) throw new Error('节点回收的消息引用读取不完整');
      }
    }
  }
}

async function resolveRoots(capture: Capture, canvasId: string): Promise<Map<string, string>> {
  const { project } = capture.aggregate;
  const roots = new Map<string, string>();
  for (const binding of project.storageBindings) {
    const root = binding.rootRef === project.storageRootRef
      ? await getProjectDataDir(canvasId)
      : await invoke<string>('resolve_native_project_media_subroot', {
        projectId: project.id, rootRef: binding.rootRef, create: false,
      });
    if (typeof root !== 'string' || !root) throw new Error('节点回收的素材根无法确认');
    roots.set(binding.rootRef, root);
  }
  if (!roots.has(project.storageRootRef)) throw new Error('节点回收的主素材根无法确认');
  return roots;
}

async function collectReferences(capture: Capture, rows: ProjectRows, roots: ReadonlyMap<string, string>,
  canvasId: string, deleted: ReadonlySet<string>, chatImages: { rootRef: string; paths: ReadonlyMap<string, string> },
  exchange: unknown[] = rows.exchange): Promise<Set<string>> {
  const aggregate = { ...capture.aggregate, canvases: capture.aggregate.canvases.map((item) => item.id !== canvasId
    ? item : { ...item, nodes: item.nodes.filter((node) => !node || typeof node !== 'object'
      || !('id' in node) || typeof node.id !== 'string' || !deleted.has(node.id)) }) };
  // aggregate.canvas 是同一画布的兼容选择投影；不能重新带入已排除的删除前节点。
  aggregate.canvas = aggregate.canvases.find((item) => item.id === aggregate.canvas?.id) ?? null;
  const references = new Set<string>();
  const collect = (value: unknown, rootRef = aggregate.project.storageRootRef) => {
    for (const path of collectNativeStorageReferences(value, roots, rootRef, chatImages)) references.add(path);
  };
  collect(aggregate);
  collect([exchange, rows.transfers]);
  if (exchange !== rows.exchange) {
    // A retired entry or an unclassified project asset mention might still
    // consume the original. This lane does not clear either reference type.
    const unknownAssetMentions = [aggregate, exchange, rows.transfers, rows.retired]
      .some((item) => JSON.stringify(item).includes('@asset{'));
    if (unknownAssetMentions) throw new Error('有未能确认的素材引用；保留原图片');
    collect(rows.retired);
  }
  await collectRelatedReferences(capture, rows, collect);
  return references;
}

/** Only the exact own delivered single-file receipt and its output-history locator can follow recycle state. */
function generatedImageReferenceProjection(rows: readonly unknown[], canvasId: string, nodeId: string,
  intent: NativeMediaTrashIntent): { exchange: unknown[]; witness: NativeGeneratedImageOwnership } {
  const operationId = intent.artifactId.slice('native-media-'.length);
  const historyId = `hist-native-${canvasId}-${operationId}-0`;
  const witnesses = rows.map(readNativeGeneratedImageOwnership).filter((row): row is NativeGeneratedImageOwnership =>
    row?.operationId === operationId);
  const [witness] = witnesses;
  if (witnesses.length !== 1 || witness.ownerProjectId !== intent.projectId || witness.canvasId !== canvasId || witness.nodeId !== nodeId
    || witness.rootRef !== intent.rootRef || witness.relativePath !== intent.originalRelativePath
    || witness.sha256 !== intent.sha256 || witness.bytes !== intent.bytes) throw new Error('未登记生成时归属；保留原图片');
  const ownTask = rows.filter((item): item is NativeMediaTaskRecord => {
    if (!item || typeof item !== 'object') return false;
    const row = item as NativeMediaTaskRecord;
    return row.kind === 'native-media-task-v1' && row.operationId === operationId;
  });
  if (ownTask.length !== 1) throw new Error('无法确认原生成任务归属');
  const task = ownTask[0], result = nativeMediaLocalOutputs(task);
  if (task.status !== 'delivered' || task.ownerProjectId !== intent.projectId || task.canvasId !== canvasId || task.nodeId !== nodeId
    || task.category !== 'image' || task.resultRootRef !== intent.rootRef || task.origin?.deliveryMode === 'chat'
    || result.length !== 1 || result[0].storage !== 'project-root-image-v1' || result[0].relativePath !== intent.originalRelativePath
    || result[0].sha256 !== intent.sha256 || result[0].bytes !== intent.bytes) throw new Error('原生成任务与图片不匹配');
  const exchange = rows.map((item) => {
    if (item === witness) return undefined;
    if (item === task) {
      // Input/reference metadata and any separate provider records keep participating.
      const { localResult: _one, localResults: _many, resultRelativePath: _path, apimartImageBatch: batch, ...rest } = task;
      if (batch) throw new Error('批量生成记录不参与单张图片回收');
      return rest;
    }
    if (!item || typeof item !== 'object') return item;
    const row = item as Record<string, unknown>;
    const binding = row.binding as Record<string, unknown> | undefined;
    const standardInline = row.mode === 'standard' && row.state === 'inline' && task.submissionKind === 'sync'
      && task.recovery?.kind === 'builtin-image' && !task.remoteTaskId && !task.syncDownload && !task.origin
      && !!task.namedRootImageLabel && binding?.namedRootImageLabel === task.namedRootImageLabel
      && binding.targetNodeType === task.targetNodeType;
    if (row.kind === 'native-builtin-image-v1' && row.projectId === `builtin-image-task:${operationId}`
      && (row.mode === 'ccc' || standardInline)
      && binding?.operationId === operationId && binding.ownerProjectId === intent.projectId && binding.canvasId === canvasId
      && binding.nodeId === nodeId && binding.category === 'image' && binding.resultRootRef === intent.rootRef
      && binding.canvasEpoch === task.canvasEpoch && binding.projectEpoch === task.projectEpoch && binding.episodeId === task.episodeId
      && binding.providerConfigId === task.providerConfigId && binding.providerBase === task.providerBase
      && configValuesEqual(binding.recovery, task.recovery)) {
      // 标准同步图与 CCC 都会在附属回执保存同一产物。只忽略本任务唯一且已核验的输出位置，
      // 不改原回执，输入和其他记录中的引用仍参与回收检查。
      const matchingLocator = (value: unknown) => Array.isArray(value) && value.length === 1
        && configValuesEqual(value[0], result[0]);
      const withoutLocator = (value: Record<string, unknown>) => {
        const { relativePath: _relativePath, ...metadata } = value;
        return metadata;
      };
      if (row.state === 'inline' && Array.isArray(row.tasks) && row.tasks.length === 0
        && matchingLocator(row.inlineOutputs)) {
        return { ...row, inlineOutputs: [withoutLocator((row.inlineOutputs as Record<string, unknown>[])[0])] };
      }
      if (row.state === 'submitted' && row.inlineOutputs === undefined && Array.isArray(row.tasks) && row.tasks.length === 1) {
        const [nested] = row.tasks as Array<Record<string, unknown>>;
        if (nested?.state === 'completed' && nested.taskId === task.remoteTaskId && matchingLocator(nested.outputs)) {
          return { ...row, tasks: [{ ...nested, outputs: [withoutLocator((nested.outputs as Record<string, unknown>[])[0])] }] };
        }
      }
      return item;
    }
    const entry = row.entry as Record<string, unknown> | undefined;
    if (row.kind !== 'native-output-history-v1' || entry?.id !== historyId || entry.nodeId !== nodeId
      || row.ownerProjectId !== intent.projectId || row.canvasId !== canvasId || row.rootRef !== intent.rootRef
      || row.relativePath !== intent.originalRelativePath || row.bytes !== intent.bytes || row.sha256 !== intent.sha256) return item;
    const { relativePath: _relative, ...record } = row;
    const { output: _output, mediaUrl: _url, ...data } = entry;
    return { ...record, entry: data };
  });
  return { exchange, witness };
}

type GeneratedOwnership = Pick<NativeGeneratedImageOwnership,
  'ownerProjectId' | 'canvasId' | 'nodeId' | 'operationId' | 'rootRef' | 'relativePath' | 'sha256' | 'bytes'>;

/** 工作流另外保存了一份本机结果。只在它和主回执精确对应时忽略这个输出位置。 */
function projectWorkflowVideo(workflow: NativeWorkflowReceipt, task: NativeMediaTaskRecord) {
  validateNativeWorkflowReceipt(workflow);
  if (!isNativeWorkflowReceiptFor(workflow, task) || workflow.submissions.length !== 1
    || workflow.lateTaskIds?.length || workflow.uncertainAcknowledged) throw new Error('视频工作流归属不明');
  const [slot] = workflow.submissions;
  if (workflow.syncOutputs && slot.state === 'completed' && !workflow.tasks.length && task.submissionKind === 'sync'
    && configValuesEqual(workflow.syncOutputs, task.localResults)) {
    const { syncOutputs: _outputs, ...metadata } = workflow;
    return metadata;
  }
  const [child] = workflow.tasks;
  if (!workflow.syncOutputs && slot.state === 'submitted' && slot.taskIds.length === 1 && workflow.tasks.length === 1
    && child.state === 'completed' && child.taskId === task.remoteTaskId && configValuesEqual(child.outputs, task.localResults)) {
    const { outputs: _outputs, ...metadata } = child;
    return { ...workflow, tasks: [metadata] };
  }
  throw new Error('原视频工作流产物无法确认');
}

/** 旧视频没有单独的归属记录。仅认可同一事务已交付的唯一视频和原始输出历史。 */
async function generatedReferenceProjection(capture: Capture, rows: readonly unknown[], intent: NativeMediaTrashIntent,
  verifiedHistory?: NativeOutputHistoryProjection): Promise<{ exchange: unknown[]; witness: GeneratedOwnership; history?: NativeOutputHistoryProjection }> {
  const { canvasId, nodeId } = intent;
  if (!isNativeNamedVideoPath(intent.originalRelativePath)) return generatedImageReferenceProjection(rows, canvasId, nodeId, intent);
  const { project, canvases, episodes } = capture.aggregate;
  const [canvas] = canvases;
  if (project.kind !== 'standalone' || project.storageBindings.length !== 1 || episodes.length || canvases.length !== 1
    || canvas.id !== canvasId || canvas.episodeId !== null || canvas.storageRootRef !== intent.rootRef) throw new Error('视频作品归属无法确认');
  const operationId = intent.artifactId.slice('native-media-'.length);
  const own = rows.filter((row) => (row as { operationId?: string })?.operationId === operationId);
  const tasks = own.filter((row): row is NativeMediaTaskRecord => (row as NativeMediaTaskRecord).kind === 'native-media-task-v1');
  if (tasks.length !== 1 || intent.artifactId !== `native-media-${operationId}`) throw new Error('无法确认原视频生成任务');
  const task = validateNativeMediaTaskRecord(tasks[0]);
  const outputs = nativeMediaLocalOutputs(task), [file] = outputs;
  if (task.status !== 'delivered' || task.category !== 'video' || task.origin || task.targetNodeType || !task.namedRootVideo
    || task.ownerProjectId !== project.id || task.canvasId !== canvasId || task.nodeId !== nodeId || task.episodeId !== null
    || task.projectEpoch !== project.epoch || task.canvasEpoch !== canvas.epoch || task.resultRootRef !== intent.rootRef
    || outputs.length !== 1 || file.storage !== 'project-root-video-v1' || task.resultRelativePath !== intent.originalRelativePath
    || file.relativePath !== intent.originalRelativePath || file.bytes !== intent.bytes || file.sha256 !== intent.sha256) {
    throw new Error('原视频生成任务与成片不匹配');
  }
  const workflows = own.filter((row): row is NativeWorkflowReceipt => (row as NativeWorkflowReceipt).kind === 'native-workflow-v1');
  if (workflows.length > 1) throw new Error('视频工作流记录不唯一');
  const [workflow] = workflows;
  const projectedWorkflow = workflow && projectWorkflowVideo(workflow, task);

  // 不接受仅由主回执补出的历史。比对原始存储行可防止把回退投影当成独立的交付证据。
  const historyId = `hist-native-${canvasId}-${operationId}-0`;
  const historyKey = `output-history:${historyId}`;
  const stored = rows.filter((item) => (item as { projectId?: string })?.projectId === historyKey);
  // 二次核对时已比过整个回执快照；继续对照原行，无需再次扫描全部输出历史。
  let history = verifiedHistory;
  if (!history) {
    const { readNativeOutputHistory } = await import('../indexedDb/nativeOutputHistory');
    history = (await readNativeOutputHistory(canvasId)).find(({ entry }) => entry.id === historyId);
  }
  if (!history || stored.length !== 1 || !configValuesEqual(stored[0],
    { ...history, kind: 'native-output-history-v1', projectId: historyKey, canvasId })
    || history.ownerProjectId !== project.id || history.rootRef !== intent.rootRef || history.storage !== file.storage
    || history.bytes !== file.bytes || history.sha256 !== file.sha256 || history.relativePath !== file.relativePath
    || history.entry.nodeId !== nodeId || history.entry.nodeType !== 'ai-video'
    || history.entry.provider !== task.providerConfigId || history.entry.model !== (task.modelRef ?? '')
    || history.entry.timestamp !== task.createdAt) throw new Error('视频输出历史与原任务不匹配');

  const exchange = rows.map((row) => {
    if (row === task) {
      const { resultRelativePath: _relativePath, localResults: _results, ...metadata } = task;
      return metadata;
    }
    if (workflow && row === workflow) return projectedWorkflow;
    if (row === stored[0]) {
      const { output: _output, mediaUrl: _url, ...entry } = history.entry;
      return { ...history, relativePath: undefined, entry };
    }
    return row;
  });
  return { exchange, history, witness: { ownerProjectId: task.ownerProjectId, canvasId, nodeId, operationId, rootRef: task.resultRootRef,
    relativePath: file.relativePath, bytes: file.bytes, sha256: file.sha256 } };
}

export async function createNativeNodeTrashGuard(canvasId: string, deletedNodeIds: readonly string[], intent?: NativeMediaTrashIntent): Promise<{
  references: ReadonlySet<string>; chatImagePaths: ReadonlyMap<string, string>; isCurrent: (nonce?: string) => Promise<boolean>;
  generatedOwnership?: GeneratedOwnership;
}> {
  const owner = getNativeProjectOwner(canvasId);
  if (!owner) throw new Error('节点回收的作品身份尚未登记');
  const [capture, snapshot] = await Promise.all([
    readNativeProjectCapture(owner), readNativeStorageSnapshot(),
  ]);
  const canvas = capture?.aggregate.canvases.find((item) => item.id === canvasId);
  if (!capture || capture.aggregate.project.id !== owner || !canvas || canvas.projectId !== owner) {
    throw new Error('节点回收的画布归属无法确认');
  }
  if (nativeStorageProjectProtected(snapshot, owner)) throw new Error('作品原操作尚未结束，暂时保留节点文件');
  const rows = nativeStorageProjectRows(snapshot, owner);
  const roots = await resolveRoots(capture, canvasId);
  const deleted = new Set(deletedNodeIds);
  const primary = capture.aggregate.project.storageRootRef;
  if (intent && (deleted.size !== 1 || intent.projectId !== owner || intent.rootRef !== primary
    || intent.canvasId !== canvasId || !deleted.has(intent.nodeId))) throw new Error('生成媒体回收归属已变化');
  const ownedGeneration = intent
    ? await generatedReferenceProjection(capture, rows.exchange, intent) : undefined;
  const chatImages = { rootRef: primary, paths: nativeChatImagePaths(primary, capture.exchange) };
  const references = await collectReferences(capture, rows, roots, canvasId, deleted, chatImages, ownedGeneration?.exchange);
  return { references, chatImagePaths: chatImages.paths, generatedOwnership: ownedGeneration?.witness, isCurrent: async (nonce) => {
    try {
      if (getNativeProjectOwner(canvasId) !== owner) return false;
      const options = nonce && intent ? { ownedImageMove: { projectId: owner, canvasId, nonce } } : undefined;
      const [latest, currentSnapshot] = await Promise.all([
        readNativeProjectCapture(owner), readNativeStorageSnapshot(options),
      ]);
      const latestCanvas = latest?.aggregate.canvases.find((item) => item.id === canvasId);
      if (!latest || latest.aggregate.project.id !== owner || !latestCanvas || latestCanvas.projectId !== owner
        || latestCanvas.storageRootRef !== canvas.storageRootRef || !configValuesEqual(latest.exchange, capture.exchange)
        || nativeStorageProjectProtected(currentSnapshot, owner)
        || !configValuesEqual(nativeStorageProjectRows(currentSnapshot, owner), rows)) return false;
      if (!configValuesEqual([...await resolveRoots(latest, canvasId)], [...roots])) return false;
      const freshRows = nativeStorageProjectRows(currentSnapshot, owner);
      const freshOwned = intent ? await generatedReferenceProjection(latest, freshRows.exchange, intent, ownedGeneration?.history) : undefined;
      if (!configValuesEqual(freshOwned?.witness, ownedGeneration?.witness)) return false;
      const currentReferences = await collectReferences(latest, freshRows, roots, canvasId, deleted, chatImages, freshOwned?.exchange);
      if ([...currentReferences].some((path) => !references.has(path))) return false;
      // 允许本次删除的自动保存已经提交；扫描期间发生新变更仍保留原文件。
      const [settled, settledSnapshot] = await Promise.all([
        readNativeProjectCapture(owner), readNativeStorageSnapshot(options),
      ]);
      return !!settled && getNativeProjectOwner(canvasId) === owner
        && settled.changeRevision === latest.changeRevision
        && configValuesEqual(settled.aggregate, latest.aggregate) && configValuesEqual(settled.exchange, latest.exchange)
        && configValuesEqual(nativeStorageProjectRows(settledSnapshot, owner), rows)
        && configValuesEqual([...await resolveRoots(settled, canvasId)], [...roots]);
    } catch { return false; }
  } };
}
