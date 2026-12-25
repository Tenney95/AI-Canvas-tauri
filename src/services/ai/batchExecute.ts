/** 批量节点调度：工作流及依赖串行、独立任务有界并发，统一复用节点生成执行器。 */
import type { Node, Edge } from '@xyflow/react';
import type { BaseNodeData } from '../../types';
import { useAppStore, type AppState } from '../../store/useAppStore';
import { resolveGenerationNodeData } from '../../utils/nodeGeneration';
import { resolveGenerationSelection } from '../generationInput';
import { imageJobCount, selectedImageJobCount, unresolvedImageSiblings } from './imageBatchSafety';
import { runBatchTasks } from './batchUtils';
import { getPendingTaskCoveredNodeIds, getPendingTasksForProject } from '../pollManager';
import { registerCanvasImport, isCanvasDerivationFresh, isCanvasDerivationTargetCurrent, completeCanvasDerivation } from '../canvasDerivationGuard';
import { isProjectExpectedContextCurrent } from '../projectExecutionContext';
import { configValuesEqual } from '../configPatch';
import { getCanvasNodeById } from '../../utils/canvasRenderProjection';

export type BatchContext = Pick<AppState, 'commitToHistory' | 'currentProjectId'>;

const EXECUTABLE_NODE_TYPES = new Set(['ai-text', 'ai-image', 'ai-animation', 'ai-panorama', 'ai-video', 'ai-audio']);

function isExecutableNode(node: Node<BaseNodeData>, nodeIdSet: Set<string>, state: AppState): boolean {
  const data = resolveGenerationNodeData(node.data);
  return Boolean(nodeIdSet.has(node.id) && node.type !== 'group' && data
    && EXECUTABLE_NODE_TYPES.has(data.type) && data.status !== 'loading'
    && !resolveGenerationSelection(data, state).error);
}

export function hasBatchExecutableNodes(nodeIds: string[], nodes: Node<BaseNodeData>[]): boolean {
  const state = useAppStore.getState();
  const nodeIdSet = new Set(nodeIds);
  return nodes.some((node) => isExecutableNode(node, nodeIdSet, state));
}

/** 排队时固定提交条件；上游产物更新不改变下游节点本身的输入快照。 */
function queueContext(state: AppState): string {
  return JSON.stringify([
    state.projects.find((project) => project.id === state.currentProjectId)?.settings,
    state.customStyles,
    state.edges.map(({ source, target, sourceHandle, targetHandle }) => [source, target, sourceHandle, targetHandle]),
  ]);
}

// ── 拓扑排序（先压缩强连通分量，确保环内节点也进入结果）──
function topologicalSort(
  nodeIds: string[],
  edges: { source: string; target: string }[],
): string[] {
  const idSet = new Set(nodeIds);
  const adjacency = new Map<string, string[]>();
  for (const id of nodeIds) {
    adjacency.set(id, []);
  }
  for (const e of edges) {
    if (idSet.has(e.source) && idSet.has(e.target)) {
      adjacency.get(e.source)!.push(e.target);
    }
  }

  const inputOrder = new Map(nodeIds.map((id, index) => [id, index]));
  const indices = new Map<string, number>();
  const lowLinks = new Map<string, number>();
  const stack: string[] = [];
  const onStack = new Set<string>();
  const components: string[][] = [];
  let nextIndex = 0;

  const visit = (id: string) => {
    indices.set(id, nextIndex);
    lowLinks.set(id, nextIndex);
    nextIndex += 1;
    stack.push(id);
    onStack.add(id);

    for (const target of adjacency.get(id) || []) {
      if (!indices.has(target)) {
        visit(target);
        lowLinks.set(id, Math.min(lowLinks.get(id)!, lowLinks.get(target)!));
      } else if (onStack.has(target)) {
        lowLinks.set(id, Math.min(lowLinks.get(id)!, indices.get(target)!));
      }
    }

    if (lowLinks.get(id) !== indices.get(id)) return;
    const component: string[] = [];
    while (stack.length > 0) {
      const member = stack.pop()!;
      onStack.delete(member);
      component.push(member);
      if (member === id) break;
    }
    component.sort((left, right) => inputOrder.get(left)! - inputOrder.get(right)!);
    components.push(component);
  };

  for (const id of nodeIds) {
    if (!indices.has(id)) visit(id);
  }

  const componentByNode = new Map<string, number>();
  const componentRank = components.map((component, componentIndex) => {
    for (const id of component) componentByNode.set(id, componentIndex);
    return Math.min(...component.map((id) => inputOrder.get(id)!));
  });
  const outgoing = components.map(() => new Set<number>());
  const indegree = components.map(() => 0);
  for (const [source, targets] of adjacency) {
    const sourceComponent = componentByNode.get(source)!;
    for (const target of targets) {
      const targetComponent = componentByNode.get(target)!;
      if (
        sourceComponent !== targetComponent
        && !outgoing[sourceComponent].has(targetComponent)
      ) {
        outgoing[sourceComponent].add(targetComponent);
        indegree[targetComponent] += 1;
      }
    }
  }

  const queue = components
    .map((_, index) => index)
    .filter((index) => indegree[index] === 0)
    .sort((left, right) => componentRank[left] - componentRank[right]);
  const order: string[] = [];
  while (queue.length > 0) {
    const componentIndex = queue.shift()!;
    order.push(...components[componentIndex]);
    for (const targetComponent of outgoing[componentIndex]) {
      indegree[targetComponent] -= 1;
      if (indegree[targetComponent] === 0) {
        queue.push(targetComponent);
        queue.sort((left, right) => componentRank[left] - componentRank[right]);
      }
    }
  }

  return order;
}

function batchEligibility(nodeIds: string[], nodes: Node<BaseNodeData>[], edges: Edge[], initial: AppState, retained: ReadonlySet<string>) {
  const selectedIds = new Set(nodeIds);
  const executable = nodes.filter((node) => isExecutableNode(node, selectedIds, initial));
  // 仅沿实际画布连线传播阻塞。工作流编号只限制调度顺序，不能令互不依赖的作业一起停下。
  const downstream = new Map<string, string[]>();
  for (const { source, target } of edges) {
    if (!selectedIds.has(source) || !selectedIds.has(target)) continue;
    const targets = downstream.get(source) ?? [];
    targets.push(target);
    downstream.set(source, targets);
  }
  const blocked = new Set<string>();
  const blockBranch = (id: string) => {
    const queue = [id];
    for (let i = 0; i < queue.length; i++) {
      if (blocked.has(queue[i])) continue;
      blocked.add(queue[i]);
      for (const child of downstream.get(queue[i]) ?? []) queue.push(child);
    }
  };
  const nativeContext = initial.projectExecutionContext?.modelGeneration === 1 ? initial.projectExecutionContext : undefined;
  for (const id of unresolvedImageSiblings(initial.nodes, retained)) {
    if (selectedIds.has(id)) blockBranch(id);
  }
  for (const id of retained) {
    if (selectedIds.has(id)) blockBranch(id);
  }
  for (const node of nodes) {
    if (selectedIds.has(node.id) && (node.data.status === 'loading' || (nativeContext && node.data.mediaTaskState))) blockBranch(node.id);
  }
  return { candidates: executable, blocked, blockBranch };
}

/** 只读预览。显示图片作业单位（一次作业可能返回多张候选），真正提交前仍会核对旧队列、输入和修订。 */
export function previewBatchImageJobs(nodeIds: string[], state: AppState): number {
  const { candidates, blocked } = batchEligibility(nodeIds, state.nodes, state.edges, state, new Set());
  let jobs = 0;
  for (const node of candidates) {
    const data = resolveGenerationNodeData(node.data);
    if (data?.type !== 'ai-image' || blocked.has(node.id)) continue;
    jobs += resolveGenerationSelection(data, state).cloudWorkflow ? 1 : selectedImageJobCount(data);
  }
  return jobs;
}

// ── 主入口 ──
export async function batchExecuteNodes(
  nodeIds: string[],
  nodes: Node<BaseNodeData>[],
  edges: Edge[],
  ctx: BatchContext,
): Promise<{ ok: number; fail: number; skipped: number; partial?: number }> {
  let initial = useAppStore.getState();
  if (initial.currentProjectId !== ctx.currentProjectId) return { ok: 0, fail: 0, skipped: nodeIds.length };
  const nativeContext = initial.projectExecutionContext?.modelGeneration === 1 ? initial.projectExecutionContext : undefined;
  const pending = !nativeContext && ctx.currentProjectId
    ? getPendingTasksForProject(ctx.currentProjectId).filter((task) => !task.terminalFailure) : [];
  const retained = pending.length ? getPendingTaskCoveredNodeIds(initial.nodes, pending) : new Set<string>();
  const { candidates, blocked, blockBranch } = batchEligibility(nodeIds, nodes, edges, initial, retained);
  const initialCount = candidates.length;
  let executable = candidates.filter((node) => !blocked.has(node.id));
  let preparationSkipped = initialCount - executable.length;
  if (nativeContext) {
    const revision = initial.getCurrentRevision(), originalContext = queueContext(initial);
    const isPreparationCurrent = (state: AppState) => state.getCurrentRevision() === revision && queueContext(state) === originalContext
      && isProjectExpectedContextCurrent(nativeContext, state, { checkCanvasRevision: false });
    const expected = new Map(executable.map((node) => [node.id, node]));
    const invalid = new Set<string>();
    for (const queued of executable) {
      const current = useAppStore.getState();
      if (!isPreparationCurrent(current)) return { ok: 0, fail: 0, skipped: executable.length };
      for (const [id, snapshot] of expected) {
        if (getCanvasNodeById(current.nodes, id)?.data !== snapshot.data) invalid.add(id);
      }
      if (invalid.has(queued.id) || !['ai-image', 'ai-animation', 'ai-panorama', 'ai-video', 'ai-audio', 'source-image', 'source-video', 'source-audio'].includes(queued.data.type)) continue;
      try {
        const normalized = await current.normalizeNativeMediaGenerationInputs(queued.id);
        const latest = useAppStore.getState();
        for (const [id, patch] of normalized.nodePatches) {
          const previous = expected.get(id), live = getCanvasNodeById(latest.nodes, id);
          if (!previous || invalid.has(id)) continue;
          const data = { ...previous.data, ...patch };
          for (const field of Object.keys(patch) as (keyof BaseNodeData)[]) {
            if (patch[field] === undefined && live && !Object.hasOwn(live.data, field)) delete data[field];
          }
          if (!live || live.type !== previous.type || !configValuesEqual(live.data, data)) invalid.add(id);
          else expected.set(id, { ...previous, data: live.data });
        }
      } catch { invalid.add(queued.id); }
    }
    initial = useAppStore.getState();
    if (!isPreparationCurrent(initial)) return { ok: 0, fail: 0, skipped: executable.length };
    for (const [id, snapshot] of expected) {
      if (getCanvasNodeById(initial.nodes, id)?.data !== snapshot.data) invalid.add(id);
    }
    for (const id of invalid) blockBranch(id);
    executable = executable.filter((node) => !blocked.has(node.id)).map((node) => expected.get(node.id)!);
    preparationSkipped = initialCount - executable.length;
  }
  const selections = new Map<string, string>();
  const workflowNodes = new Set<Node<BaseNodeData>>();
  for (const node of executable) {
    const selection = resolveGenerationSelection(resolveGenerationNodeData(node.data)!, initial);
    selections.set(node.id, JSON.stringify(selection));
    if (selection.workflowId) workflowNodes.add(node);
  }
  // 使用用户看到的 #编号，而非随机内部 ID。未编号节点稳定地排在最后。
  const workflows = executable.filter((node) => workflowNodes.has(node)).sort((a, b) => (
    (a.data.displayId ?? Number.MAX_SAFE_INTEGER) - (b.data.displayId ?? Number.MAX_SAFE_INTEGER)
  ));
  let workflowIndex = 0;
  // 只重排工作流所占的位置，保留普通节点原顺序；环内也按此顺序执行。
  const toRun = executable.map((node) => workflowNodes.has(node) ? workflows[workflowIndex++] : node);
  if (toRun.length === 0) return { ok: 0, fail: 0, skipped: preparationSkipped };
  ctx.commitToHistory();
  let cancelled = false;
  const cancelQueue = () => { cancelled = true; };
  let guard = registerCanvasImport(initial, cancelQueue);
  const delivered = new Set<string>();
  let acceptedDeliveries = 0;
  const active = new Set<Promise<unknown>>();
  const onNativeResultCommitted = (operationId: string, revision: number) => {
    const current = useAppStore.getState();
    if (!guard || cancelled || revision <= guard.baseRevision || revision !== current.getCurrentRevision()
      || !isCanvasDerivationTargetCurrent(guard, current)) return;
    delivered.add(operationId);
    // 并发结果可能先后落盘，等回执数与修订增量对得上再继续。
    if (revision - guard.baseRevision !== delivered.size - acceptedDeliveries) return;
    const next = registerCanvasImport(current, cancelQueue);
    if (!next) return;
    completeCanvasDerivation(guard);
    guard = next;
    acceptedDeliveries = delivered.size;
  };
  const context = queueContext(initial);

  // 仅在调度图添加串行约束，不修改画布连线。复用现有依赖排序，避免
  // 将工作流拆出独立队列后，与其普通上游/下游节点同时执行。
  const schedulingEdges: { source: string; target: string }[] = [...edges];
  for (let index = 1; index < workflows.length; index++) {
    schedulingEdges.push({ source: workflows[index - 1].id, target: workflows[index].id });
  }

  // Identify which nodes have edges between them
  const queuedById = new Map<string, Node<BaseNodeData>>();
  for (const node of toRun) {
    if (!queuedById.has(node.id)) queuedById.set(node.id, node);
  }
  const connectedIds = new Set<string>();
  for (const e of schedulingEdges) {
    if (queuedById.has(e.source) && queuedById.has(e.target)) {
      connectedIds.add(e.source);
      connectedIds.add(e.target);
    }
  }

  // Split: connected vs isolated
  const connectedNodes = toRun.filter((n) => connectedIds.has(n.id));
  const isolatedNodes = toRun.filter((n) => !connectedIds.has(n.id));

  // Topological sort for connected nodes
  const order = topologicalSort(
    connectedNodes.map((n) => n.id),
    schedulingEdges,
  );
  const orderedConnected = order.map((id) => queuedById.get(id)!);

  let ok = 0, fail = 0, partial = 0, skipped = preparationSkipped;
  try {
    const { executeGeneration } = await import('../generationService');
    const runNode = async (queued: Node<BaseNodeData>) => {
      let current = useAppStore.getState();
      while (nativeContext && active.size && guard && !cancelled && !isCanvasDerivationFresh(guard, current)
        && isCanvasDerivationTargetCurrent(guard, current)) {
        await Promise.race([...active].map((task) => task.catch(() => undefined)));
        current = useAppStore.getState();
      }
      const node = getCanvasNodeById(current.nodes, queued.id);
      if (blocked.has(queued.id) || !guard || !isCanvasDerivationFresh(guard, current) || !node || node.type !== queued.type
        || node.data !== queued.data || node.data.status === 'loading' || queueContext(current) !== context
        || JSON.stringify(resolveGenerationSelection(resolveGenerationNodeData(node.data)!, current)) !== selections.get(node.id)) {
        blockBranch(queued.id);
        skipped++;
        return;
      }
      // 只覆盖这一次的作业数，不能改动源节点配置和恢复指纹。
      const passData = imageJobCount(node.data) > 1 && selectedImageJobCount(node.data) === 1
        && resolveGenerationNodeData(node.data)?.type === 'ai-image' ? { ...node.data, batchCount: 1 } : undefined;
      const task = executeGeneration(node.id, undefined, undefined, passData, undefined,
        { history: 'transient', silent: true, ...(nativeContext ? { onNativeResultCommitted } : {}) }).then(async (result) => {
        const operationId = result.recovery?.nativeOperationId;
        if (nativeContext?.kind !== 'canvas' || !operationId || result.success || result.partial
          || result.recovery?.state !== 'delivery_pending') return result;
        const { readSettledBatchDelivery } = await import('./nativeMedia/nativeMediaAutoDelivery');
        const committed = await readSettledBatchDelivery(nativeContext, node.id, operationId);
        if (!committed) return result;
        onNativeResultCommitted(operationId, committed.revision);
        return committed.partial ? { success: false, partial: true as const } : { success: true };
      });
      if (nativeContext) active.add(task);
      try {
        const result = await task;
        if (result.success) ok++;
        else {
          blockBranch(node.id);
          if (result.partial) partial++;
          else fail++;
        }
      } catch { blockBranch(node.id); fail++; } finally { active.delete(task); }
    };
    const concurrency = 3;
    if (nativeContext && !workflowNodes.size && toRun.every(node => resolveGenerationNodeData(node.data)?.type === 'ai-image')) {
      // 新一轮在上一轮全部结算后才冻结输入，避免刚回填的同批结果使下一张的提交守卫过期。
      // 每轮只取一个有依赖的节点，保留原拓扑顺序。真实用户编辑仍由 runNode 和提交守卫拒绝。
      let connected = 0, isolated = 0;
      while (connected < orderedConnected.length || isolated < isolatedNodes.length) {
        const round = connected < orderedConnected.length ? [orderedConnected[connected++]] : [];
        while (round.length < concurrency && isolated < isolatedNodes.length) round.push(isolatedNodes[isolated++]);
        await runBatchTasks(round.length, concurrency, (index) => runNode(round[index]));
      }
    } else {
      // 混合媒体和工作流沿用原调度，长时间等待的视频不阻塞其余独立节点。
      const jobs = [
        ...(orderedConnected.length ? [async () => { for (const node of orderedConnected) await runNode(node); }] : []),
        ...isolatedNodes.map((node) => () => runNode(node)),
      ];
      await runBatchTasks(jobs.length, concurrency, (index) => jobs[index]());
    }
    return { ok, fail, skipped, ...(partial ? { partial } : {}) };
  } catch {
    return { ok, fail: toRun.length - ok - partial - (skipped - preparationSkipped), skipped, ...(partial ? { partial } : {}) };
  } finally { if (guard) completeCanvasDerivation(guard); }
}
