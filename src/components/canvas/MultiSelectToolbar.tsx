/**
 * MultiSelectToolbar 多选工具栏 — 选中 ≥2 个节点时悬浮显示，支持批量执行和对齐操作
 */
import { memo, useMemo, useCallback, useEffect, useRef, useState } from 'react';
import { flushSync } from 'react-dom';
import { useReactFlow } from '@xyflow/react';
import { Icon } from '@iconify/react';
import { useAppStore } from '../../store/useAppStore';
import { getNodeBounds, getParentOffset } from '../../utils/nodeBounds.js';
import type { Node as RFNode } from '@xyflow/react';
import type { BaseNodeData } from '../../types';
import AnimatedButton from '../shared/AnimatedButton';
import {
  batchExecuteNodes,
  previewBatchImageJobs,
  hasBatchExecutableNodes,
  type BatchContext,
} from '../../services/ai/batchExecute';
import DistributionGapHandles from './DistributionGapHandles';
import {
  distributeNodesWithEqualGap,
  type DistributionAxis,
} from '../../utils/distributionGeometry';
import { useT } from '../../i18n';

// ── Align & Distribute config ──
type AlignKey = 'left' | 'center' | 'right' | 'top' | 'middle' | 'bottom';
type DistributeKey = DistributionAxis;
type ActionKey = AlignKey | DistributeKey;

interface ToolbarAction {
  icon: string;
  label: string;
  key: ActionKey;
}

const ALIGN_ACTIONS: ToolbarAction[] = [
  { icon: 'material-symbols:align-horizontal-left-rounded', label: '左对齐', key: 'left' },
  { icon: 'material-symbols:align-horizontal-center-rounded', label: '水平居中', key: 'center' },
  { icon: 'material-symbols:align-horizontal-right-rounded', label: '右对齐', key: 'right' },
  { icon: 'material-symbols:align-vertical-top-rounded', label: '顶对齐', key: 'top' },
  { icon: 'material-symbols:align-vertical-center-rounded', label: '垂直居中', key: 'middle' },
  { icon: 'material-symbols:align-vertical-bottom-rounded', label: '底对齐', key: 'bottom' },
];

const DISTRIBUTE_ACTIONS: ToolbarAction[] = [
  { icon: 'material-symbols:horizontal-distribute-rounded', label: '横向平均分布', key: 'horizontal' },
  { icon: 'material-symbols:vertical-distribute-rounded', label: '纵向平均分布', key: 'vertical' },
];

/** 稳定空数组引用 —— 非多选时返回它，避免拖拽期间无谓重渲染 */
const EMPTY_NODES: RFNode<BaseNodeData>[] = [];

interface DistributionMode {
  axis: DistributionAxis;
  selectionKey: string;
}

function getReverseImageUrl(node: RFNode<BaseNodeData>): string | undefined {
  const type = node.type ?? node.data.type;
  return type === 'ai-image' || type === 'source-image'
    ? node.data.imageUrl?.trim() || node.data.thumbnailUrl?.trim() || undefined
    : undefined;
}

const getSelectionKey = (ids: string[]) => [...ids].sort().join('\u0000');

const NODE_MOVE_DURATION_MS = 200;
const NODE_MOVE_EASING = 'cubic-bezier(0.16, 1, 0.3, 1)';

function getCanvasNodeElements(nodeIds: string[]): Map<string, HTMLElement> {
  const targetIds = new Set(nodeIds);
  const elements = new Map<string, HTMLElement>();

  document.querySelectorAll<HTMLElement>('.react-flow__node[data-id]').forEach((element) => {
    const nodeId = element.dataset.id;
    if (nodeId && targetIds.has(nodeId)) elements.set(nodeId, element);
  });

  return elements;
}

function MultiSelectToolbar() {
  const t = useT();
  const selectedNodeIds = useAppStore((s) => s.selectedNodeIds);
  // 仅当选中 ≥2 个节点时才订阅 nodes；否则返回稳定空引用，
  // 这样单节点拖拽（每帧改 nodes）完全不会触发本工具栏重渲染。
  const nodes = useAppStore((s) => (s.selectedNodeIds.length >= 2 ? s.nodes : EMPTY_NODES));
  const setNodes = useAppStore((s) => s.setNodes);
  const copySelectedNodes = useAppStore((s) => s.copySelectedNodes);
  const { flowToScreenPosition, getZoom } = useReactFlow();
  const [batchRunning, setBatchRunning] = useState(false);
  const imageJobs = useAppStore((s) => s.selectedNodeIds.length >= 2
    ? previewBatchImageJobs(s.selectedNodeIds, s) : 0);
  const [distributionMode, setDistributionMode] = useState<DistributionMode | null>(null);
  const activeNodeAnimationsRef = useRef(new Set<Animation>());

  const cancelActiveNodeAnimations = useCallback(() => {
    for (const animation of activeNodeAnimationsRef.current) animation.cancel();
    activeNodeAnimationsRef.current.clear();
  }, []);

  useEffect(() => {
    const cancelOnNodePointerDown = (event: PointerEvent) => {
      const target = event.target instanceof Element ? event.target : null;
      if (target?.closest('.react-flow__node')) cancelActiveNodeAnimations();
    };

    document.addEventListener('pointerdown', cancelOnNodePointerDown, true);
    return () => {
      document.removeEventListener('pointerdown', cancelOnNodePointerDown, true);
      cancelActiveNodeAnimations();
    };
  }, [cancelActiveNodeAnimations]);

  const applyNodePositions = useCallback(
    (nextNodes: RFNode<BaseNodeData>[], movedNodeIds: string[]) => {
      cancelActiveNodeAnimations();

      const reduceMotion = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
      if (reduceMotion) {
        setNodes(nextNodes);
        return;
      }

      const beforeElements = getCanvasNodeElements(movedNodeIds);
      const beforeRects = new Map<string, DOMRect>();
      for (const [nodeId, element] of beforeElements) {
        beforeRects.set(nodeId, element.getBoundingClientRect());
      }

      flushSync(() => setNodes(nextNodes));

      const zoom = Math.max(getZoom(), Number.EPSILON);
      const afterElements = getCanvasNodeElements(movedNodeIds);
      for (const [nodeId, element] of afterElements) {
        const beforeRect = beforeRects.get(nodeId);
        if (!beforeRect) continue;

        const afterRect = element.getBoundingClientRect();
        const deltaX = (beforeRect.left - afterRect.left) / zoom;
        const deltaY = (beforeRect.top - afterRect.top) / zoom;
        if (Math.abs(deltaX) < 0.1 && Math.abs(deltaY) < 0.1) continue;

        // React Flow owns the element's transform; the independent translate property composes with it.
        const animation = element.animate(
          [
            { translate: `${deltaX}px ${deltaY}px` },
            { translate: '0px 0px' },
          ],
          {
            duration: NODE_MOVE_DURATION_MS,
            easing: NODE_MOVE_EASING,
          },
        );
        const removeAnimation = () => activeNodeAnimationsRef.current.delete(animation);
        animation.addEventListener('finish', removeAnimation, { once: true });
        animation.addEventListener('cancel', removeAnimation, { once: true });
        activeNodeAnimationsRef.current.add(animation);
      }
    },
    [cancelActiveNodeAnimations, getZoom, setNodes],
  );

  const selectedCount = selectedNodeIds.length;
  const selectionKey = useMemo(() => getSelectionKey(selectedNodeIds), [selectedNodeIds]);
  const distributionAxis = distributionMode?.selectionKey === selectionKey
    ? distributionMode.axis
    : null;

  const toolbar = useMemo(() => {
    if (selectedCount < 2) return null;
    const nodeMap = new Map(nodes.map((node) => [node.id, node]));
    let count = 0, isGrouped = false, canReverse = true;
    let minX = Infinity, minY = Infinity, maxX = -Infinity;
    for (const id of new Set(selectedNodeIds)) {
      const node = nodeMap.get(id);
      if (!node) continue;
      count++;
      if (canReverse && !getReverseImageUrl(node)) canReverse = false;
      if (node.parentId != null || node.type === 'group') isGrouped = true;
      const b = getNodeBounds(node, nodeMap);
      if (b.x < minX) minX = b.x;
      if (b.y < minY) minY = b.y;
      if (b.right > maxX) maxX = b.right;
    }
    if (count < 2) return null;
    return {
      position: flowToScreenPosition({ x: (minX + maxX) / 2, y: minY }),
      isGrouped,
      canReverse: canReverse && count === selectedCount,
    };
  }, [selectedNodeIds, nodes, flowToScreenPosition, selectedCount]);

  // ── Alignment ──
  const doAlign = useCallback(
    (key: AlignKey) => {
      setDistributionMode(null);
      const currentNodes = useAppStore.getState().nodes;
      const currentIds = useAppStore.getState().selectedNodeIds;
      if (currentIds.length < 2) return;

      const selectedIds = new Set(currentIds);
      const nodeMap = new Map(currentNodes.map((node) => [node.id, node]));
      const sel = currentNodes.filter((node) => selectedIds.has(node.id) && node.type !== 'group');
      if (sel.length < 2) return;

      const isX = key === 'left' || key === 'center' || key === 'right';
      const boundsById = new Map(sel.map((node) => [node.id, getNodeBounds(node, nodeMap)]));
      const bounds = [...boundsById.values()];
      const target = key === 'left' ? Math.min(...bounds.map((b) => b.x))
        : key === 'center' ? bounds.reduce((sum, b) => sum + b.centerX, 0) / bounds.length
        : key === 'right' ? Math.max(...bounds.map((b) => b.right))
        : key === 'top' ? Math.min(...bounds.map((b) => b.y))
        : key === 'middle' ? bounds.reduce((sum, b) => sum + b.centerY, 0) / bounds.length
        : Math.max(...bounds.map((b) => b.bottom));

      useAppStore.getState().commitToHistory();

      const updated = currentNodes.map((node) => {
        const bounds = boundsById.get(node.id);
        if (!bounds) return node;
        const offset = getParentOffset(node, nodeMap);
        const edgeOffset = key === 'left' || key === 'top' ? 0
          : key === 'center' ? bounds.width / 2 : key === 'middle' ? bounds.height / 2
            : isX ? bounds.width : bounds.height;
        return { ...node, position: { ...node.position,
          ...(isX ? { x: target - offset.x - edgeOffset } : { y: target - offset.y - edgeOffset }),
        } };
      });

      applyNodePositions(updated, sel.map((node) => node.id));
    },
    [applyNodePositions],
  );

  // ── Distribute ──
  const doDistribute = useCallback(
    (key: DistributeKey) => {
      const currentNodes = useAppStore.getState().nodes;
      const currentIds = useAppStore.getState().selectedNodeIds;
      if (currentIds.length < 3) return;

      const selectedIds = new Set(currentIds);
      const sel = currentNodes.filter((node) => selectedIds.has(node.id) && node.type !== 'group');
      if (sel.length < 3) return;

      useAppStore.getState().commitToHistory();
      applyNodePositions(
        distributeNodesWithEqualGap(currentNodes, currentIds, key),
        sel.map((node) => node.id),
      );
      setDistributionMode({ axis: key, selectionKey: getSelectionKey(currentIds) });
    },
    [applyNodePositions],
  );

  // ── Batch Execute ──
  const executeBatch = useCallback(async () => {
    const state = useAppStore.getState();
    const currentNodes = state.nodes;
    const currentEdges = state.edges;
    const currentIds = state.selectedNodeIds;
    const {
      commitToHistory,
      showToast: toast,
      currentProjectId,
    } = state;

    // 前置检查：是否有可执行节点
    const hasExecutable = hasBatchExecutableNodes(currentIds, currentNodes);

    if (!hasExecutable) {
      toast(t('选中的节点暂不可执行，请检查模型、提示词或工作流配置'), 'error');
      return;
    }

    setBatchRunning(true);

    const ctx: BatchContext = {
      commitToHistory,
      currentProjectId,
    };
    const { ok, fail, skipped, partial = 0 } = await batchExecuteNodes(currentIds, currentNodes, currentEdges, ctx);

    setBatchRunning(false);
    if (useAppStore.getState().currentProjectId !== currentProjectId) return;
    const parts: string[] = [];
    if (ok > 0) parts.push(t('{count} 个成功', { count: ok }));
    if (partial > 0) parts.push(t('{count} 个部分成功', { count: partial }));
    if (fail > 0) parts.push(t('{count} 个失败', { count: fail }));
    if (skipped > 0) parts.push(t('已跳过 {count} 个，请核对原任务、上游结果和输入', { count: skipped }));
    toast(t('批量生成完成：{result}', { result: parts.join('，') }), fail + partial > 0 ? 'error' : undefined);
  }, [t]);

  const handleGroupNodes = useCallback(() => {
    useAppStore.getState().groupSelectedNodes();
  }, []);

  const handleReverseImages = useCallback(() => {
    const store = useAppStore.getState();
    const ids = new Set(store.selectedNodeIds);
    if (ids.size < 2 || store.reversePromptRequest) return;
    const sources = [];
    for (const node of store.nodes) {
      if (!ids.has(node.id)) continue;
      const imageUrl = getReverseImageUrl(node);
      if (!imageUrl) return;
      sources.push({
        sourceNodeId: node.id,
        imageUrl,
        label: node.data.label?.trim() || node.data.fileName?.trim() || t('图片'),
      });
    }
    if (sources.length === ids.size) store.setReversePromptRequest({ kind: 'images', sources });
  }, [t]);

  // ── Copy selected nodes to internal clipboard ──
  const handleCopyNodes = useCallback(() => {
    if (copySelectedNodes()) {
      useAppStore.getState().showToast(t('已复制 {count} 个节点', { count: useAppStore.getState().selectedNodeIds.length }));
    }
  }, [copySelectedNodes, t]);

  if (!toolbar) return null;
  const { position, isGrouped, canReverse } = toolbar;

  return (
    <>
      {distributionAxis && <DistributionGapHandles axis={distributionAxis} />}
      <div
      className="glass-bevel glass-bevel--card fixed z-[9999] pointer-events-auto flex items-center gap-0.5 bg-canvas-card/95 border border-canvas-border backdrop-blur-xl rounded-[10px] px-1.5 py-1 shadow-xl"
      style={{
        left: position.x,
        top: position.y - 52,
        transform: 'translate(-50%, -100%)',
      }}
    >
      {/* Batch execute */}
      <AnimatedButton
        data-tooltip={t('批量生成')}
        disabled={batchRunning}
        onClick={executeBatch}
        aria-label={imageJobs ? t('批量生成，预计 {count} 次图片作业，已生成的批量图片每个节点执行一次', { count: imageJobs }) : t('批量生成')}
        className="min-w-7 h-7 rounded-lg px-1 flex items-center justify-center gap-0.5 whitespace-nowrap transition-colors hover:text-green-300 hover:bg-green-500/15 disabled:opacity-30 disabled:cursor-not-allowed"
      >
        <Icon icon="material-symbols:play-arrow-rounded" width={20} height={20} />
        {imageJobs > 0 && <span className="text-xs">{t('预计 {count} 次图片作业', { count: imageJobs })}</span>}
      </AnimatedButton>

      {canReverse && (
        <AnimatedButton
          data-tooltip={t('反推提示词')}
          aria-label={t('反推提示词')}
          onClick={handleReverseImages}
          className="w-7 h-7 rounded-lg flex items-center justify-center transition-colors text-canvas-text-secondary hover:text-canvas-text hover:bg-canvas-hover"
        >
          <Icon icon="mdi:text-search" width={16} height={16} />
        </AnimatedButton>
      )}

      <div className="mx-1 w-px h-[18px] bg-canvas-border" />

      {/* Copy nodes */}
      <AnimatedButton
        data-tooltip={t('复制节点')}
        onClick={handleCopyNodes}
        className="w-7 h-7 rounded-lg flex items-center justify-center transition-colors text-canvas-text-secondary hover:text-canvas-text hover:bg-canvas-hover"
      >
        <Icon icon="mdi:content-copy" width={14} height={14} />
      </AnimatedButton>

      {/* 分组：和 Ctrl+G 同一个入口，选中已分组的节点时它就是解散 */}
      <AnimatedButton
        data-tooltip={isGrouped ? t('取消分组') : t('创建分组')}
        onClick={handleGroupNodes}
        className="w-7 h-7 rounded-lg flex items-center justify-center transition-colors text-canvas-text-secondary hover:text-canvas-text hover:bg-canvas-hover"
      >
        <Icon icon={isGrouped ? 'mdi:ungroup' : 'mdi:group'} width={14} height={14} />
      </AnimatedButton>

      <div className="mx-1 w-px h-[18px] bg-canvas-border" />

      {/* Align buttons */}
      {ALIGN_ACTIONS.map(({ icon, label, key }) => (
        <AnimatedButton
          key={key}
          data-tooltip={t(label)}
          onClick={() => doAlign(key as AlignKey)}
          className="w-7 h-7 rounded-lg flex items-center justify-center transition-colors text-canvas-text-secondary hover:text-canvas-text hover:bg-canvas-hover"
        >
          <Icon icon={icon} width={14} height={14} />
        </AnimatedButton>
      ))}

      {/* Distribute buttons (need ≥3 nodes) */}
      {selectedCount >= 3 && (
        <>
          <div className="mx-1 w-px h-[18px] bg-canvas-border" />
          {DISTRIBUTE_ACTIONS.map(({ icon, label, key }) => (
            <AnimatedButton
              key={key}
              data-tooltip={t(label)}
              onClick={() => doDistribute(key as DistributeKey)}
              className="w-7 h-7 rounded-lg flex items-center justify-center transition-colors text-canvas-text-secondary hover:text-canvas-text hover:bg-canvas-hover"
            >
              <Icon icon={icon} width={14} height={14} />
            </AnimatedButton>
          ))}
        </>
      )}
      </div>
    </>
  );
}

export default memo(MultiSelectToolbar);
