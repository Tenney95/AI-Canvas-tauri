/**
 * AgentNode — 画布多智能体协作节点。
 * 复用统一卡片骨架（.node-wrapper / NodeLabel / NodeToolbarShell / Handle + GooeyBtn / ResizeHandle），
 * 右上沿驻场对应平台轻量 SVG 吉祥物，在消息交接时展示互动短气泡与姿态反馈。
 */
import { memo, useCallback, useEffect, useMemo, useState, useSyncExternalStore } from 'react';
import { Handle, Position } from '@xyflow/react';
import { Icon } from '@iconify/react';
import type { BaseNodeData } from '../../types';
import {
  normalizeCanvasAgentData,
  resolveCanvasAgentPlatform,
  type CanvasAgentMascotPose,
  type CanvasAgentRunStatus,
} from '../../types/canvasAgent';
import { useAppStore } from '../../store/useAppStore';
import { useT } from '../../i18n';
import { useCompletionFlash } from '../../hooks/useCompletionFlash';
import { copyText } from '../../services/clipboardService';
import {
  describeCanvasAgentTarget,
  runCanvasAgentWorkflow,
  stopCanvasAgentNode,
} from '../../services/canvasAgent/canvasAgentRuntime';
import {
  getCanvasAgentEphemeralSnapshot,
  subscribeCanvasAgentEphemeral,
} from '../../services/canvasAgent/canvasAgentHandoffStore';
import {
  getCanvasAgentWorkspaceSnapshot,
  subscribeCanvasAgentWorkspaces,
} from '../../services/canvasAgent/canvasAgentWorkspaceService';
import AnimatedButton from '../shared/AnimatedButton';
import PlatformMascot from '../shared/mascot/platformMascots';
import NodeLabel from './shared/NodeLabel';
import NodeError from './shared/NodeError';
import NodeToolbarShell from './shared/NodeToolbarShell';
import GooeyBtn from './shared/GooeyBtn';
import ResizeHandle from './shared/ResizeHandle';
import { useNodeRename } from './shared/useNodeRename';
import AgentNodeDialog from './AgentNodeDialog';

function resolveMascotPose(
  bubblePose: CanvasAgentMascotPose | undefined,
  runStatus: CanvasAgentRunStatus,
  isRunning: boolean,
): CanvasAgentMascotPose {
  if (bubblePose) return bubblePose;
  if (runStatus === 'streaming') return 'streaming';
  if (runStatus === 'thinking' || isRunning) return 'thinking';
  if (runStatus === 'queued') return 'queued';
  if (runStatus === 'approved') return 'approved';
  if (runStatus === 'revising') return 'revising';
  if (runStatus === 'error') return 'error';
  return 'idle';
}

function AgentNode({ id, data, selected }: { id: string; data: BaseNodeData; selected?: boolean }) {
  const t = useT();
  const justCompleted = useCompletionFlash(data.status);
  const updateNodeData = useAppStore((s) => s.updateNodeData);
  const updateNodeDataTransient = useAppStore((s) => s.updateNodeDataTransient);
  const commitToHistory = useAppStore((s) => s.commitToHistory);
  const showToast = useAppStore((s) => s.showToast);
  const currentProjectId = useAppStore((s) => s.currentProjectId);
  const isSingleSelection = useAppStore((s) => s.selectedNodeIds.length <= 1);

  const ephemeral = useSyncExternalStore(
    subscribeCanvasAgentEphemeral,
    getCanvasAgentEphemeralSnapshot,
    getCanvasAgentEphemeralSnapshot,
  );
  const workspaceState = useSyncExternalStore(
    subscribeCanvasAgentWorkspaces,
    getCanvasAgentWorkspaceSnapshot,
    getCanvasAgentWorkspaceSnapshot,
  );
  const bubble = ephemeral.bubbles[id];
  const isRunTracked = ephemeral.activeRunNodeIds.has(id);
  const hasPendingProposal = ephemeral.proposals.some((item) => item.leadNodeId === id);

  const agent = useMemo(() => normalizeCanvasAgentData(data.canvasAgent), [data.canvasAgent]);
  const activeWorkspaceGrant = currentProjectId ? workspaceState.grantsByProject[currentProjectId] : undefined;
  const activeNodeWorktree = workspaceState.worktreesByNode[id];
  const platform = resolveCanvasAgentPlatform(agent.executionTarget);
  const targetDesc = useMemo(() => describeCanvasAgentTarget(agent), [agent]);
  const effectiveStatus: CanvasAgentRunStatus = data.status === 'loading'
    ? (agent.runStatus === 'streaming' ? 'streaming' : 'thinking')
    : data.status === 'error'
      ? 'error'
      : (!isRunTracked && (agent.runStatus === 'thinking' || agent.runStatus === 'streaming' || agent.runStatus === 'queued'))
        ? 'idle'
        : (agent.runStatus ?? 'idle');
  const isRunning = isRunTracked || data.status === 'loading' || effectiveStatus === 'queued';
  const mascotPose = resolveMascotPose(
    bubble?.pose ?? (hasPendingProposal ? 'summoning' : undefined),
    effectiveStatus,
    isRunning,
  );

  const [dialogState, setDialogState] = useState<'closed' | 'open' | 'closing'>('closed');
  const [copied, setCopied] = useState(false);

  useEffect(() => {
    if (!copied) return;
    const timer = setTimeout(() => setCopied(false), 1500);
    return () => clearTimeout(timer);
  }, [copied]);

  const nodeWidth = (data.nodeWidth as number) || 320;
  const nodeHeight = (data.nodeHeight as number) || 224;
  const output = data.output ?? '';
  const { displayLabel, handleRename } = useNodeRename(id, data, agent.roleTitle || t('智能体'));

  const handleResize = useCallback(
    (newWidth: number, newHeight: number) => {
      updateNodeDataTransient(id, { nodeWidth: newWidth, nodeHeight: newHeight } as Partial<BaseNodeData>);
    },
    [id, updateNodeDataTransient],
  );

  const handleOpenConfig = useCallback((e?: React.MouseEvent) => {
    e?.stopPropagation();
    setDialogState('open');
  }, []);

  const handleRun = useCallback((mode: 'single' | 'chain', e?: React.MouseEvent) => {
    e?.stopPropagation();
    void runCanvasAgentWorkflow(id, { mode }).catch(() => {
      // 运行失败状态与 Toast 由 canvasAgentRuntime 统一处理
    });
  }, [id]);

  const handleStop = useCallback((e?: React.MouseEvent) => {
    e?.stopPropagation();
    stopCanvasAgentNode(id);
  }, [id]);

  const handleToggleLead = useCallback((e: React.MouseEvent) => {
    e.stopPropagation();
    const nextLead = !agent.isLead;
    updateNodeData(id, {
      canvasAgent: { ...agent, isLead: nextLead },
    });
    showToast(nextLead ? t('已设为主 Agent（运行时可按策略动态编排子 Agent 与连线）') : t('已取消主 Agent 标记'), 'info');
  }, [agent, id, showToast, t, updateNodeData]);

  const handleToggleReviewer = useCallback((e: React.MouseEvent) => {
    e.stopPropagation();
    const nextReviewer = !agent.isReviewer;
    updateNodeData(id, {
      canvasAgent: { ...agent, isReviewer: nextReviewer },
    });
    showToast(nextReviewer ? t('已开启审稿把关模式') : t('已关闭审稿把关模式'), 'info');
  }, [agent, id, showToast, t, updateNodeData]);

  const handleCopy = useCallback(async (e: React.MouseEvent) => {
    e.stopPropagation();
    if (!output.trim()) {
      showToast(t('暂无输出可复制'), 'error');
      return;
    }
    const ok = await copyText(output);
    if (ok) setCopied(true);
    else showToast(t('复制失败，请手动复制'), 'error');
  }, [output, showToast, t]);

  const statusText = useMemo(() => {
    switch (effectiveStatus) {
      case 'queued':
        return t('等待上游交接…');
      case 'thinking':
        return t('思考中…');
      case 'streaming':
        return t('生成输出中…');
      case 'approved':
        return agent.lastRound ? t('第 {round} 轮 · 通过', { round: agent.lastRound }) : t('审稿通过');
      case 'revising':
        return agent.lastRound ? t('第 {round} 轮 · 待修订', { round: agent.lastRound }) : t('已退回修改');
      case 'error':
        return t('执行中断');
      default:
        return output ? t('{count} 字', { count: output.length.toLocaleString() }) : t('就绪');
    }
  }, [agent.lastRound, effectiveStatus, output, t]);

  return (
    <>
      <div className="node-wrapper agent-node-wrapper relative" style={{ width: nodeWidth }}>
        <NodeToolbarShell visible={selected && isSingleSelection}>
          <div className="node-floating-toolbar img-toolbar nodrag">
            <div className="img-toolbar-main nodrag">
              <div className="img-toolbar-zone nodrag">
                {isRunning ? (
                  <AnimatedButton
                    type="button"
                    className="ftb-btn icon-only"
                    data-tooltip={t('停止运行')}
                    aria-label={t('停止运行')}
                    onClick={handleStop}
                  >
                    <Icon icon="mdi:stop" width={14} height={14} />
                  </AnimatedButton>
                ) : (
                  <>
                    <AnimatedButton
                      type="button"
                      className="ftb-btn icon-only"
                      data-tooltip={t('运行此节点')}
                      aria-label={t('运行此节点')}
                      onClick={(e) => handleRun('single', e)}
                    >
                      <Icon icon="mdi:play" width={14} height={14} />
                    </AnimatedButton>
                    <AnimatedButton
                      type="button"
                      className="ftb-btn icon-only"
                      data-tooltip={t('沿链协作运行')}
                      aria-label={t('沿链协作运行')}
                      onClick={(e) => handleRun('chain', e)}
                    >
                      <Icon icon="mdi:ray-start-arrow" width={14} height={14} />
                    </AnimatedButton>
                  </>
                )}
              </div>
              <span className="ftb-divider" aria-hidden="true" />
              <div className="img-toolbar-zone nodrag">
                <AnimatedButton
                  type="button"
                  className={`ftb-btn icon-only${agent.isLead ? ' agent-node__toolbar-lead' : ''}`}
                  data-tooltip={agent.isLead ? t('取消主 Agent') : t('设为主 Agent')}
                  aria-label={agent.isLead ? t('取消主 Agent') : t('设为主 Agent')}
                  aria-pressed={Boolean(agent.isLead)}
                  onClick={handleToggleLead}
                >
                  <Icon icon="mdi:crown-outline" width={14} height={14} />
                </AnimatedButton>
                <AnimatedButton
                  type="button"
                  className={`ftb-btn icon-only${agent.isReviewer ? ' agent-node__toolbar-active' : ''}`}
                  data-tooltip={agent.isReviewer ? t('关闭审稿模式') : t('设为审稿节点')}
                  aria-label={agent.isReviewer ? t('关闭审稿模式') : t('设为审稿节点')}
                  aria-pressed={Boolean(agent.isReviewer)}
                  onClick={handleToggleReviewer}
                >
                  <Icon icon="mdi:clipboard-check-outline" width={14} height={14} />
                </AnimatedButton>
                <AnimatedButton
                  type="button"
                  className="ftb-btn icon-only"
                  data-tooltip={copied ? t('已复制') : t('复制输出')}
                  aria-label={copied ? t('已复制') : t('复制输出')}
                  onClick={handleCopy}
                >
                  <Icon icon={copied ? 'mdi:check' : 'mdi:content-copy'} width={14} height={14} />
                </AnimatedButton>
                <AnimatedButton
                  type="button"
                  className="ftb-btn icon-only"
                  data-tooltip={t('配置智能体')}
                  aria-label={t('配置智能体')}
                  onClick={handleOpenConfig}
                >
                  <Icon icon="mdi:tune-variant" width={14} height={14} />
                </AnimatedButton>
              </div>
            </div>
          </div>
        </NodeToolbarShell>

        <NodeLabel
          kind="ai-agent"
          label={displayLabel}
          displayId={data.displayId as number | undefined}
          nodeId={id}
          onRename={handleRename}
        />

        <div
          className={`node agent-node ${selected ? 'selected' : ''} ${data.status === 'loading' ? 'loading' : ''} ${justCompleted ? 'just-completed' : ''}`}
          style={{ height: nodeHeight }}
          data-mascot-platform={platform}
          data-agent-status={effectiveStatus}
        >
          {/* 吉祥物互动短气泡（仅消息交接或状态变更时短暂显示） */}
          {bubble && (
            <div
              className="agent-node__bubble"
              data-tone={bubble.tone}
              data-mascot-platform={platform}
              role="status"
            >
              {bubble.text}
            </div>
          )}

          {/* 右上沿驻场平台吉祥物 */}
          <div className="agent-node__mascot-perch">
            <PlatformMascot
              platform={platform}
              pose={mascotPose}
              size={34}
              isLead={Boolean(agent.isLead)}
            />
          </div>

          <div className="agent-node__surface">
            {/* 顶部身份信息条 */}
            <div className="agent-node__meta">
              <button
                type="button"
                className="agent-node__pill nodrag"
                onClick={handleOpenConfig}
                title={t('点击切换平台与模型')}
              >
                {targetDesc.platformLabel}
              </button>
              {agent.isLead && (
                <span className="agent-node__pill agent-node__pill--lead" title={t('主 Agent')}>
                  <Icon icon="mdi:crown-outline" width={11} />
                  {hasPendingProposal ? t('待确认') : t('主')}
                </span>
              )}
              {agent.isReviewer && (
                <span className="agent-node__pill agent-node__pill--reviewer" title={t('审稿节点')}>
                  {t('审稿')}
                </span>
              )}
              {agent.mode === 'workspace' && (
                <span
                  className={`agent-node__pill${activeWorkspaceGrant ? ' agent-node__pill--workspace' : ''}`}
                  title={activeWorkspaceGrant
                    ? `${activeWorkspaceGrant.displayName}${activeNodeWorktree ? ` · ${activeNodeWorktree.branchName}` : ''}`
                    : t('工作区模式（待授权本地目录）')}
                >
                  <Icon icon={activeNodeWorktree ? 'lucide:git-branch' : 'lucide:folder-code'} width={11} />
                  {activeWorkspaceGrant ? activeWorkspaceGrant.displayName : t('待授权')}
                </span>
              )}
              <span className="agent-node__model" title={`${agent.roleTitle} · ${targetDesc.modelLabel}`}>
                {agent.roleTitle} · {targetDesc.modelLabel}
              </span>
            </div>

            {/* 中部输出或任务预览 */}
            <div
              className="agent-node__body nowheel"
              onDoubleClick={handleOpenConfig}
              title={t('双击配置角色与模型')}
            >
              {output ? (
                <p className="agent-node__output">{output}</p>
              ) : isRunning ? (
                <div className="agent-node__empty">
                  <div className="flex items-center gap-2 text-canvas-text">
                    <div className="spinner" />
                    <span>{statusText}</span>
                  </div>
                  {agent.taskPrompt && (
                    <span className="line-clamp-2 opacity-80">{agent.taskPrompt}</span>
                  )}
                </div>
              ) : (
                <div className="agent-node__empty">
                  {agent.taskPrompt ? (
                    <span className="text-canvas-text/90 line-clamp-3">{agent.taskPrompt}</span>
                  ) : (
                    <span>{t('双击配置角色、外部 CLI 或模型')}</span>
                  )}
                  <span className="text-[10px] opacity-75">
                    {t('支持连线串联多 Agent、审稿打回与下游生成节点')}
                  </span>
                </div>
              )}
            </div>

            {/* 底部状态栏与快捷运行控制 */}
            <div className="agent-node__footer">
              <span className="agent-node__status" title={agent.lastHandoffNote || statusText}>
                <span className="agent-node__status-dot" data-status={effectiveStatus} />
                <span className="truncate">{statusText}</span>
              </span>
              <div className="agent-node__actions nodrag">
                {isRunning ? (
                  <button
                    type="button"
                    className="agent-node__action-btn agent-node__action-btn--danger"
                    onClick={handleStop}
                    aria-label={t('停止运行')}
                    data-tooltip={t('停止运行')}
                  >
                    <Icon icon="mdi:stop" width={13} />
                  </button>
                ) : (
                  <>
                    <button
                      type="button"
                      className="agent-node__action-btn agent-node__action-btn--primary"
                      onClick={(e) => handleRun('single', e)}
                      aria-label={t('运行此节点')}
                      data-tooltip={t('运行此节点')}
                    >
                      <Icon icon="mdi:play" width={13} />
                    </button>
                    <button
                      type="button"
                      className="agent-node__action-btn"
                      onClick={(e) => handleRun('chain', e)}
                      aria-label={t('沿链协作运行')}
                      data-tooltip={t('沿链协作运行')}
                    >
                      <Icon icon="mdi:ray-start-arrow" width={13} />
                    </button>
                  </>
                )}
              </div>
            </div>
          </div>

          {data.error && <NodeError nodeId={id} message={data.error} />}

          <Handle type="source" position={Position.Left} id="left" className="node-handle handle-source handle-text">
            <GooeyBtn className="gooey-btn-left" hue={245} />
          </Handle>
          <Handle type="source" position={Position.Right} id="right" className="node-handle handle-source handle-text">
            <GooeyBtn className="gooey-btn-right" hue={245} />
          </Handle>
        </div>

        <ResizeHandle
          nodeId={id}
          currentWidth={nodeWidth}
          currentHeight={nodeHeight}
          minWidth={240}
          minHeight={164}
          onResizeStart={commitToHistory}
          onResizeEnd={commitToHistory}
          onResize={handleResize}
        />
      </div>

      {dialogState !== 'closed' && (
        <AgentNodeDialog
          nodeId={id}
          data={data}
          isOpen={dialogState === 'open'}
          isRunning={isRunning}
          onClose={() => setDialogState('closing')}
          onExitComplete={() => setDialogState('closed')}
        />
      )}
    </>
  );
}

export default memo(AgentNode);
