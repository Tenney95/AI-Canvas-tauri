/**
 * LeadProposalOverlay — 主 Agent 编排提案的画布虚影预览与顶部浮动确认条。
 *
 * 空闲时返回 null（零订阅、零 DOM 开销）。
 * 当画布上有一个或多个主 Agent 生成 Plan / Confirm 提案时：
 * 1. 在画布视口坐标系中渲染待建节点的半透明虚影卡与虚线预演连线；
 * 2. 在顶部居中浮条中展示变更摘要、护栏拦截提示与「应用并启动 / 仅应用到画布 / 放弃」按钮。
 */
import { memo, useCallback, useMemo, useState, useSyncExternalStore } from 'react';
import { Panel, Position, useViewport, type Node as RFNode } from '@xyflow/react';
import { Icon } from '@iconify/react';
import type { BaseNodeData } from '../../types';
import type {
  CanvasAgentGhostNodePreview,
  CanvasAgentLeadProposal,
} from '../../types/canvasAgent';
import { useAppStore } from '../../store/useAppStore';
import { useT } from '../../i18n';
import { getNodeBounds } from '../../utils/nodeBounds';
import { getCanvasEdgePath } from '../../utils/canvasEdgePath';
import {
  getCanvasAgentEphemeralSnapshot,
  removeCanvasAgentLeadProposal,
  subscribeCanvasAgentEphemeral,
} from '../../services/canvasAgent/canvasAgentHandoffStore';
import { confirmCanvasAgentLeadProposal } from '../../services/canvasAgent/canvasAgentRuntime';
import PlatformMascot from '../shared/mascot/platformMascots';

interface ResolvedGhostBox {
  left: number;
  right: number;
  centerX: number;
  centerY: number;
}

function resolveRefBox(
  ref: string,
  nodeMap: ReadonlyMap<string, RFNode<BaseNodeData>>,
  ghostMap: ReadonlyMap<string, CanvasAgentGhostNodePreview>,
): ResolvedGhostBox | null {
  const ghost = ghostMap.get(ref);
  if (ghost) {
    return {
      left: ghost.position.x,
      right: ghost.position.x + ghost.width,
      centerX: ghost.position.x + ghost.width / 2,
      centerY: ghost.position.y + ghost.height / 2,
    };
  }
  const existing = nodeMap.get(ref);
  if (!existing) return null;
  const bounds = getNodeBounds(existing, nodeMap);
  return {
    left: bounds.left,
    right: bounds.right,
    centerX: bounds.centerX,
    centerY: bounds.centerY,
  };
}

function summarizeProposalCounts(proposal: CanvasAgentLeadProposal) {
  let creates = 0;
  let updates = 0;
  let connects = 0;
  let disconnects = 0;
  let loops = 0;
  for (const op of proposal.ops) {
    if (op.op === 'create_agent') creates += 1;
    else if (op.op === 'update_agent') updates += 1;
    else if (op.op === 'connect') connects += 1;
    else if (op.op === 'disconnect') disconnects += 1;
    else if (op.op === 'set_review_loop') loops += 1;
  }
  return { creates, updates, connects, disconnects, loops };
}

const LeadProposalActiveOverlay = memo(function LeadProposalActiveOverlay({
  proposals,
  smoothLine,
}: {
  proposals: readonly CanvasAgentLeadProposal[];
  smoothLine: boolean;
}) {
  const t = useT();
  const { x, y, zoom } = useViewport();
  const nodes = useAppStore((s) => s.nodes);
  const showToast = useAppStore((s) => s.showToast);

  const [selectedId, setSelectedId] = useState<string>(() => proposals[0]?.id ?? '');
  const [expanded, setExpanded] = useState(false);
  const [applyingId, setApplyingId] = useState<string | null>(null);

  const activeProposal = useMemo(
    () => proposals.find((item) => item.id === selectedId) ?? proposals[0],
    [proposals, selectedId],
  );

  const ghostVisuals = useMemo(() => {
    const nodeMap = new Map(nodes.map((node) => [node.id, node]));
    return proposals.map((proposal) => {
      const ghostMap = new Map(proposal.ghostNodes.map((g) => [g.refId, g]));
      const edges = proposal.ghostEdges
        .map((edge) => {
          const src = resolveRefBox(edge.sourceRef, nodeMap, ghostMap);
          const dst = resolveRefBox(edge.targetRef, nodeMap, ghostMap);
          if (!src || !dst) return null;
          const forwardRight = dst.centerX >= src.centerX;
          const sourcePosition = forwardRight ? Position.Right : Position.Left;
          const targetPosition = forwardRight ? Position.Left : Position.Right;
          const sourceX = sourcePosition === Position.Left ? src.left : src.right;
          const targetX = targetPosition === Position.Left ? dst.left : dst.right;
          const [path] = getCanvasEdgePath({
            sourceX,
            sourceY: src.centerY,
            sourcePosition,
            targetX,
            targetY: dst.centerY,
            targetPosition,
            type: smoothLine ? 'smoothstep' : 'default',
          });
          return { id: `${proposal.id}-${edge.id}`, path, isReviewLoop: edge.isReviewLoop };
        })
        .filter((item): item is { id: string; path: string; isReviewLoop: boolean } => item !== null);
      return { proposal, edges };
    });
  }, [nodes, proposals, smoothLine]);

  const handleApply = useCallback(async (proposal: CanvasAgentLeadProposal, dispatch: boolean) => {
    if (applyingId) return;
    setApplyingId(proposal.id);
    try {
      const result = await confirmCanvasAgentLeadProposal(proposal.id, { dispatch, smoothLine });
      if (result) {
        showToast(
          t('已应用主 Agent 编排（新建 {created} 节点 · {edges} 条连线）', {
            created: result.createdNodeIds.length,
            edges: result.addedEdgeCount,
          }),
          'success',
        );
      }
    } catch (error) {
      showToast(error instanceof Error ? error.message : t('应用主 Agent 提案失败'), 'error');
    } finally {
      setApplyingId(null);
    }
  }, [applyingId, showToast, smoothLine, t]);

  const handleDiscard = useCallback((proposalId: string) => {
    removeCanvasAgentLeadProposal(proposalId);
  }, []);

  if (!activeProposal) return null;
  const counts = summarizeProposalCounts(activeProposal);
  const isApplying = applyingId === activeProposal.id;

  return (
    <>
      {/* 画布坐标系内的半透明虚影节点与虚线连线 */}
      <div
        className="lead-proposal-ghost-layer"
        style={{ transform: `translate(${x}px, ${y}px) scale(${zoom})` }}
        aria-hidden="true"
      >
        <svg className="canvas-agent-handoff-svg">
          {ghostVisuals.flatMap(({ edges }) =>
            edges.map((edge) => (
              <path
                key={edge.id}
                d={edge.path}
                className="lead-ghost-edge"
                data-review-loop={edge.isReviewLoop ? 'true' : undefined}
              />
            )),
          )}
        </svg>

        {ghostVisuals.flatMap(({ proposal }) =>
          proposal.ghostNodes.map((ghost) => (
            <div
              key={`${proposal.id}-${ghost.refId}`}
              className={`lead-ghost-node${proposal.id === activeProposal.id ? ' is-focused' : ''}`}
              data-mascot-platform={ghost.platform}
              style={{
                width: ghost.width,
                height: ghost.height,
                transform: `translate3d(${ghost.position.x}px, ${ghost.position.y}px, 0)`,
              }}
            >
              <div className="lead-ghost-node__perch">
                <PlatformMascot platform={ghost.platform} pose="summoning" size={30} />
              </div>
              <div className="lead-ghost-node__header">
                <span className="agent-node__pill">{t('即将新建')}</span>
                {ghost.isReviewer && (
                  <span className="agent-node__pill agent-node__pill--reviewer">{t('审稿')}</span>
                )}
              </div>
              <div className="lead-ghost-node__body">
                <div className="font-medium text-canvas-text truncate">{ghost.label}</div>
                <div className="text-[11px] text-canvas-text-muted truncate">{ghost.roleTitle}</div>
              </div>
            </div>
          )),
        )}
      </div>

      {/* 顶部居中悬浮审批 / 预览控制栏 */}
      <Panel position="top-center" className="lead-proposal-dock nodrag nopan">
        <div className="lead-proposal-bar" role="region" aria-label={t('主 Agent 编排提案')}>
          {proposals.length > 1 && (
            <div className="lead-proposal-bar__tabs">
              {proposals.map((item) => (
                <button
                  key={item.id}
                  type="button"
                  className={`lead-proposal-bar__tab${item.id === activeProposal.id ? ' is-active' : ''}`}
                  onClick={() => setSelectedId(item.id)}
                >
                  <Icon icon="mdi:crown-outline" width={12} />
                  <span className="truncate max-w-[110px]">{item.leadLabel}</span>
                </button>
              ))}
            </div>
          )}

          <div className="lead-proposal-bar__main">
            <div className="flex items-center gap-2 min-w-0 flex-1">
              <PlatformMascot
                platform={activeProposal.leadPlatform}
                pose="summoning"
                size={24}
                isLead
              />
              <div className="min-w-0 flex-1">
                <div className="flex items-center gap-1.5 text-xs font-medium text-canvas-text">
                  <span className="truncate">{activeProposal.leadLabel}</span>
                  <span className="agent-node__pill agent-node__pill--lead">
                    {activeProposal.policy === 'plan' ? t('规划预览') : t('待确认编排')}
                  </span>
                </div>
                <p className="text-[11px] text-canvas-text-muted truncate" title={activeProposal.summary}>
                  {activeProposal.summary}
                </p>
              </div>
            </div>

            <div className="lead-proposal-bar__stats">
              {counts.creates > 0 && <span>+{counts.creates} {t('新建')}</span>}
              {counts.updates > 0 && <span>~{counts.updates} {t('更新')}</span>}
              {counts.connects > 0 && <span>+{counts.connects} {t('连线')}</span>}
              {counts.loops > 0 && <span>↻{counts.loops} {t('审稿环')}</span>}
              {counts.disconnects > 0 && <span>-{counts.disconnects} {t('断线')}</span>}
            </div>

            <div className="flex items-center gap-1.5 shrink-0">
              <button
                type="button"
                className="ui-btn ui-btn--sm ui-btn--ghost"
                aria-expanded={expanded}
                onClick={() => setExpanded((v) => !v)}
              >
                <Icon icon={expanded ? 'mdi:chevron-up' : 'mdi:chevron-down'} width={15} />
                {t('详情')}
              </button>
              {activeProposal.ops.length > 0 && (
                <>
                  <button
                    type="button"
                    className="ui-btn ui-btn--sm ui-btn--secondary"
                    disabled={isApplying}
                    onClick={() => void handleApply(activeProposal, false)}
                  >
                    {t('仅应用到画布')}
                  </button>
                  <button
                    type="button"
                    className="ui-btn ui-btn--sm ui-btn--primary"
                    disabled={isApplying}
                    onClick={() => void handleApply(activeProposal, true)}
                  >
                    <Icon icon="mdi:play" width={14} />
                    {t('应用并启动')}
                  </button>
                </>
              )}
              <button
                type="button"
                className="ui-btn ui-btn--sm ui-btn--ghost"
                disabled={isApplying}
                onClick={() => handleDiscard(activeProposal.id)}
              >
                {t('放弃')}
              </button>
            </div>
          </div>

          {(expanded || activeProposal.blockedReasons.length > 0) && (
            <div className="lead-proposal-bar__details">
              {activeProposal.blockedReasons.length > 0 && (
                <div className="lead-proposal-bar__warnings" role="alert">
                  <Icon icon="lucide:shield-alert" width={14} className="shrink-0 mt-0.5" />
                  <div className="space-y-0.5">
                    {activeProposal.blockedReasons.map((reason, idx) => (
                      <div key={idx}>{reason}</div>
                    ))}
                  </div>
                </div>
              )}
              {expanded && activeProposal.ops.length > 0 && (
                <ul className="lead-proposal-bar__op-list">
                  {activeProposal.ops.map((op, index) => (
                    <li key={index} className="truncate">
                      {op.op === 'create_agent'
                        ? t('新建节点：{label}（{role}）', { label: op.label, role: op.roleTitle })
                        : op.op === 'update_agent'
                          ? t('更新托管节点：{id}', { id: op.nodeId })
                          : op.op === 'connect'
                            ? t('新增连线：{source} → {target}', { source: op.sourceRef, target: op.targetRef })
                            : op.op === 'disconnect'
                              ? t('移除连线：{source} → {target}', { source: op.sourceNodeId, target: op.targetNodeId })
                              : t('配置审稿回环：{reviewer} → {target}（最多 {rounds} 轮）', {
                                reviewer: op.reviewerRef,
                                target: op.targetRef,
                                rounds: op.maxReviewRounds,
                              })}
                    </li>
                  ))}
                </ul>
              )}
            </div>
          )}
        </div>
      </Panel>
    </>
  );
});

function LeadProposalOverlay({ smoothLine = false }: { smoothLine?: boolean }) {
  const snapshot = useSyncExternalStore(
    subscribeCanvasAgentEphemeral,
    getCanvasAgentEphemeralSnapshot,
    getCanvasAgentEphemeralSnapshot,
  );
  if (snapshot.proposals.length === 0) return null;
  return <LeadProposalActiveOverlay proposals={snapshot.proposals} smoothLine={smoothLine} />;
}

export default memo(LeadProposalOverlay);
