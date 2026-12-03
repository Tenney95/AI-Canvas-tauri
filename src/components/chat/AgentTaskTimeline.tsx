/**
 * AgentTaskTimeline — Agent 任务时间线与后台控制（P3-E1）。
 *
 * 展示任务目标、状态、进度、可折叠步骤列表、待确认审批和控制操作
 * （暂停 / 继续 / 跳过 / 重新规划 / 停止）。
 * 只展示计划、工具调用、结果和错误摘要，不展示模型隐藏推理过程。
 * 控制均为可键盘操作的按钮，状态用图标 + 文字表达。
 */
import { useEffect, useState } from 'react';
import { Icon } from '@iconify/react';
import {
  AGENT_TERMINAL_STATUSES,
  type AgentApprovalResolution,
  type AgentStep,
  type AgentTask,
  type AgentTaskStatus,
} from '../../types/agent';
import { getAgentRecoveryHint } from '../../services/chat/agentErrorCodes';
import AgentStepCard from './AgentStepCard';
import AgentApprovalCard from './AgentApprovalCard';
import AgentExecutionRationale from './AgentExecutionRationale';
import { AssistantActivityMark } from './AssistantActivity';
import type { MediaModelOption } from '../../services/ai/modelCatalog';
import { useT } from '../../i18n';
import type { TeamArtifactReference, TeamGraphDefinition } from '../../types/agentTeam';
import TeamRunCard from '../shared/agentTeams/TeamRunCard';

export interface AgentTaskControls {
  onResolveApproval: (approvalId: string, resolution: AgentApprovalResolution) => void;
  mediaModelOptions: MediaModelOption[];
  mediaModelAvailability: Record<string, boolean>;
  onPause: (taskId: string) => void;
  onResume: (taskId: string) => void;
  onStop: (taskId: string) => void;
  onSkip: (taskId: string, stepId: string) => void;
  onReplan: (taskId: string) => void;
  onRewind: (taskId: string) => void;
  onReadTeamArtifact?: (taskId: string, artifact: TeamArtifactReference) => Promise<string>;
  onApplyTeamResult?: (taskId: string) => void | Promise<void>;
  onRestoreTeamResult?: (taskId: string) => void | Promise<void>;
  onReconcileTeamResult?: (taskId: string) => void | Promise<void>;
  onAmendTeamTask?: (taskId: string, instruction: string) => void | Promise<void>;
  onEditTeamGraph?: (taskId: string, graph: TeamGraphDefinition, expected: { revision: number; boardRevision: number }) => Promise<void>;
  onResolveDispatch?: (taskId: string, dispatchId: string, decision: 'verified_completed' | 'abandoned') => void | Promise<void>;
}

interface AgentTaskTimelineProps extends AgentTaskControls {
  task: AgentTask;
  activity?: string;
  activityStartedAt?: number;
  animateActivity?: boolean;
}

const STATUS_META: Record<AgentTaskStatus, { label: string; icon: string; className: string; spin?: boolean }> = {
  queued: { label: '排队中', icon: 'mdi:clock-outline', className: 'text-canvas-text-secondary' },
  planning: { label: '规划中', icon: 'mdi:loading', className: 'text-brand-light', spin: true },
  running: { label: '执行中', icon: 'mdi:loading', className: 'text-success-text', spin: true },
  waiting_tool: { label: '调用工具', icon: 'mdi:loading', className: 'text-brand-light', spin: true },
  waiting_approval: { label: '等待确认', icon: 'mdi:shield-alert-outline', className: 'text-warning-light' },
  paused: { label: '已暂停', icon: 'mdi:pause-circle-outline', className: 'text-canvas-text-secondary' },
  completed: { label: '已完成', icon: 'mdi:check-circle-outline', className: 'text-success-text' },
  failed: { label: '失败', icon: 'mdi:alert-circle-outline', className: 'text-danger-light' },
  stopped: { label: '已停止', icon: 'mdi:stop-circle-outline', className: 'text-canvas-text-secondary' },
};

const PAUSE_REASON_LABELS: Record<string, string> = {
  user_paused: '你已暂停',
  model_round_budget_exhausted: '已达模型轮次上限',
  model_output_truncated: '回复达到输出上限，本轮工具未执行，可继续任务',
  delivery_unconfirmed: '尚未确认任务交付',
  tool_call_budget_exhausted: '已达工具调用上限',
  tool_result_budget_exhausted: '工具结果已达上限',
  context_budget_exhausted: '上下文接近模型上限',
  lifetime_budget_exhausted: '已达任务总预算上限',
  context_compression_failed: '上下文压缩失败',
  step_skipped_replan_required: '已跳过步骤，需重新规划',
  replan_requested: '已请求重新规划',
  app_restarted: '应用重启后暂停',
};

const ACTIVE_STATUSES: AgentTaskStatus[] = ['queued', 'planning', 'running', 'waiting_tool', 'waiting_approval'];

const TOOL_ACTIVITY_LABELS: Record<string, string> = {
  web_search: '正在搜索网页',
  web_extract: '正在浏览网页',
  file_list_grants: '正在查看已授权文件',
  file_read_text: '正在读取文件',
  provider_docs_read: '正在读取接口文档',
  skill_load: '正在加载 Skill',
  skill_read_file: '正在读取 Skill 资料',
  mcp_tools_search: '正在发现外部 MCP 工具',
  mcp_tools_describe: '正在读取外部 MCP 参数',
  mcp_read_tool: '正在查询外部 MCP',
  mcp_call_tool: '正在执行外部 MCP 操作',
};

function findActiveStep(task: AgentTask): AgentStep | undefined {
  const selected = task.currentStepId
    ? task.steps.find((step) => step.id === task.currentStepId)
    : undefined;
  if (selected && ['pending', 'running', 'waiting_approval'].includes(selected.status)) {
    return selected;
  }
  for (let index = task.steps.length - 1; index >= 0; index -= 1) {
    const step = task.steps[index];
    if (['pending', 'running', 'waiting_approval'].includes(step.status)) return step;
  }
  return undefined;
}

function getActivityLabel(task: AgentTask, step: AgentStep | undefined, t: (k: string, v?: Record<string, string | number>) => string): string {
  if (task.status === 'waiting_approval' || step?.status === 'waiting_approval') {
    return step ? t('等待确认：{title}', { title: step.title }) : t('等待用户确认');
  }
  if (step?.status === 'pending') return t('准备{title}', { title: step.title });
  if (step?.status === 'running') {
    const label = TOOL_ACTIVITY_LABELS[step.toolCall?.toolId ?? ''];
    return label ? t(label) : t('正在{title}', { title: step.title });
  }
  if (task.status === 'queued') return t('正在等待执行');
  if (task.status === 'planning') {
    return task.steps.some((item) => item.status === 'succeeded')
      ? t('正在分析工具结果')
      : t('正在分析请求');
  }
  if (task.status === 'waiting_tool') return t('正在调用工具');
  if (task.status === 'running') return t('正在整理结果');
  return t(STATUS_META[task.status].label);
}

function getActivityStartedAt(task: AgentTask, step?: AgentStep): number {
  if (step?.toolCall?.startedAt) return step.toolCall.startedAt;
  const eventType = task.status === 'planning' ? 'model_round_start' : 'tool_start';
  for (let index = (task.events?.length ?? 0) - 1; index >= 0; index -= 1) {
    const event = task.events?.[index];
    if (event?.type === eventType) return event.timestamp;
  }
  return task.startedAt ?? task.createdAt;
}

function formatElapsed(startedAt: number, now: number): string {
  const totalSeconds = Math.max(0, Math.floor((now - startedAt) / 1000));
  if (totalSeconds < 60) return `${totalSeconds}s`;
  const minutes = Math.floor(totalSeconds / 60);
  return `${minutes}m ${totalSeconds % 60}s`;
}

function formatDuration(durationMs: number): string {
  if (durationMs < 1000) return `${Math.max(0, Math.round(durationMs))}ms`;
  if (durationMs < 60_000) return `${(durationMs / 1000).toFixed(1)}s`;
  const minutes = Math.floor(durationMs / 60_000);
  const seconds = Math.floor((durationMs % 60_000) / 1000);
  return `${minutes}m ${seconds}s`;
}

interface ControlButtonProps {
  icon: string;
  label: string;
  onClick: () => void;
  tone?: 'default' | 'primary' | 'danger';
}

function ControlButton({ icon, label, onClick, tone = 'default' }: ControlButtonProps) {
  const toneClass = tone === 'primary' ? 'ui-btn--primary' : tone === 'danger' ? 'ui-btn--danger' : 'ui-btn--ghost';
  return (
    <button
      type="button"
      onClick={onClick}
      aria-label={label}
      className={`ui-btn ui-btn--sm ${toneClass}`}
    >
      <Icon icon={icon} width="14" />
      {label}
    </button>
  );
}

export default function AgentTaskTimeline({
  task,
  activity,
  activityStartedAt: overrideStartedAt,
  animateActivity = true,
  onResolveApproval,
  mediaModelOptions,
  mediaModelAvailability,
  onPause,
  onResume,
  onStop,
  onSkip,
  onReplan,
  onRewind,
  onReadTeamArtifact,
  onApplyTeamResult,
  onRestoreTeamResult,
  onReconcileTeamResult,
  onAmendTeamTask,
  onEditTeamGraph,
  onResolveDispatch,
}: AgentTaskTimelineProps) {
  const t = useT();
  const isTerminal = AGENT_TERMINAL_STATUSES.has(task.status);
  const isExpertTask = !!task.parentTaskId;
  const settled = task.status === 'completed' || task.status === 'stopped';
  const disclosurePhase = settled ? 'settled'
    : ['paused', 'failed', 'waiting_approval'].includes(task.status) ? task.status : 'active';
  const disclosureScope = `${task.id}\u0000${disclosurePhase}`;
  const [disclosure, setDisclosure] = useState({ scope: disclosureScope, expanded: !settled });
  // 新任务或新阶段恢复默认展示；同阶段仍允许用户手动重新展开。
  if (disclosure.scope !== disclosureScope) setDisclosure({ scope: disclosureScope, expanded: !settled });
  const expanded = disclosure.scope === disclosureScope ? disclosure.expanded : !settled;
  const [resolving, setResolving] = useState<string | null>(null);
  const [resolutionError, setResolutionError] = useState('');
  const unknownDispatches = (task.dispatches ?? []).filter((dispatch) => !dispatch.recovery
    && (dispatch.phase === 'outcome_unknown' || (dispatch.phase === 'dispatched' && ['paused', 'failed', 'stopped'].includes(task.status))));
  const resolveDispatch = async (dispatchId: string, decision: 'verified_completed' | 'abandoned') => {
    if (!onResolveDispatch || resolving) return;
    setResolving(dispatchId); setResolutionError('');
    try { await onResolveDispatch(task.id, dispatchId, decision); }
    catch (error) { setResolutionError(error instanceof Error ? error.message : t('调用结果未能核实')); }
    finally { setResolving(null); }
  };

  const meta = STATUS_META[task.status];
  const isActive = ACTIVE_STATUSES.includes(task.status);
  const activeStep = findActiveStep(task);
  const activityLabel = activity === 'compressing' ? t('正在压缩上下文') : activity === 'connecting' && !activeStep ? t('正在连接模型') : getActivityLabel(task, activeStep, t);
  const activityDetail = activeStep?.toolCall?.inputSummary ?? activeStep?.approval?.summary;
  const activityStartedAt = activity === 'compressing' ? (overrideStartedAt ?? task.updatedAt) : getActivityStartedAt(task, activeStep);
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!isActive || task.status === 'waiting_approval') return undefined;
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [activeStep?.id, activeStep?.status, isActive, task.status]);
  const doneSteps = task.steps.filter((step) =>
    ['succeeded', 'failed', 'skipped', 'stopped'].includes(step.status),
  ).length;
  const pendingApprovalStep = task.steps.find((step) => step.approval?.status === 'pending');
  const recoveryHint = (task.status === 'paused' || task.status === 'failed')
    ? getAgentRecoveryHint(task.errorCode)
    : undefined;
  const hasCanvasCheckpoint = task.steps.some((step) =>
    step.status === 'succeeded' && !!step.toolCall?.canvasCheckpoint);
  const metrics = task.metrics;
  const totalTokens = metrics ? metrics.inputTokens + metrics.outputTokens : 0;
  const taskDuration = task.startedAt
    ? Math.max(0, (task.completedAt ?? task.updatedAt) - task.startedAt)
    : 0;
  const terminalLabel = task.status === 'completed' ? t('运行记录') : t(meta.label);

  if (task.teamRun) return (
    <>
      <TeamRunCard task={task} onPause={onPause} onResume={onResume} onStop={onStop}
        onReadArtifact={onReadTeamArtifact} onApply={onApplyTeamResult} onRestore={onRestoreTeamResult}
        onReconcile={onReconcileTeamResult} onAmend={onAmendTeamTask}
        onEditGraph={onEditTeamGraph ? (graph, expected) => onEditTeamGraph(task.id, graph, expected) : undefined}
        onResolveDispatch={onResolveDispatch ? (dispatchId, decision) => onResolveDispatch(task.id, dispatchId, decision) : undefined} />
      {pendingApprovalStep && <AgentApprovalCard step={pendingApprovalStep} mediaModelOptions={mediaModelOptions}
        mediaModelAvailability={mediaModelAvailability} onResolve={onResolveApproval} />}
    </>
  );

  return (
    <div className="agent-task-timeline mt-2 max-w-full py-0.5">
      {unknownDispatches.length > 0 && <div className="ui-alert ui-alert--warning mb-2 space-y-2">
        <p>{t('存在结果未知的调用。请先核实，系统不会自动重投。')}</p>
        {unknownDispatches.map((dispatch) => <div key={dispatch.id} className="flex flex-wrap items-center gap-2">
          <span className="text-xs">{dispatch.kind === 'tool' ? t('工具调用') : t('模型调用')}</span>
          {onResolveDispatch && <><button type="button" className="ui-btn ui-btn--sm" disabled={!!resolving || !['paused', 'failed', 'stopped'].includes(task.status)}
            onClick={() => void resolveDispatch(dispatch.id, 'verified_completed')}>{t('已核实完成')}</button>
          <button type="button" className="ui-btn ui-btn--sm" disabled={!!resolving || !['paused', 'failed', 'stopped'].includes(task.status)}
            onClick={() => void resolveDispatch(dispatch.id, 'abandoned')}>{t('放弃本次调用')}</button></>}
        </div>)}
        {resolutionError && <p role="alert">{resolutionError}</p>}
      </div>}
      {/* 当前活动：只展示可验证的任务和工具状态，不展示模型隐藏推理。 */}
      <button
        type="button"
        onClick={() => setDisclosure({ scope: disclosureScope, expanded: !expanded })}
        aria-expanded={expanded}
        className="flex min-h-7 w-full items-center gap-1.5 rounded-md px-0.5 text-left transition-colors hover:bg-canvas-hover/35 focus:outline-none focus-visible:ring-2 focus-visible:ring-indigo-400/40"
      >
        {meta.spin ? (
          <AssistantActivityMark active={animateActivity} />
        ) : (
          <Icon icon={meta.icon} width="14" className={`shrink-0 ${meta.className}`} aria-hidden="true" />
        )}
        <span className="min-w-0 truncate text-[12px] font-medium text-canvas-text-secondary">
          {isActive ? activityLabel : terminalLabel}
        </span>
        {isActive && task.status !== 'waiting_approval' && (
          <span className="shrink-0 text-[10px] tabular-nums text-canvas-text-muted">
            {formatElapsed(activityStartedAt, now)}
          </span>
        )}
        <span className="ml-auto flex shrink-0 items-center gap-1.5 text-[10px] tabular-nums text-canvas-text-muted">
          {task.steps.length > 0 && (
            <span>{t('{count} 步', { count: isTerminal ? task.steps.length : `${doneSteps}/${task.steps.length}` })}</span>
          )}
          {!isActive && taskDuration > 0 && <span>· {formatDuration(taskDuration)}</span>}
          <Icon icon={expanded ? 'mdi:chevron-up' : 'mdi:chevron-down'} width="15" />
        </span>
      </button>

      {isActive && activityDetail && (
        <p className="break-words pl-5 text-[11px] leading-[17px] text-canvas-text-muted">
          {activityDetail}
        </p>
      )}

      {!!task.skillBindings?.length && (
        <div className="mt-1 flex min-w-0 items-start gap-1.5 pl-5 text-[10px] leading-4 text-canvas-text-muted">
          <Icon icon="mdi:book-check-outline" width="13" className="mt-0.5 shrink-0 text-brand-light" />
          <span className="shrink-0">{t('已注入 Skill')}</span>
          <span className="min-w-0 truncate text-canvas-text-secondary">
            {task.skillBindings.map((binding) => binding.name).join('、')}
          </span>
        </div>
      )}

      <AgentExecutionRationale task={task} />

      {expanded && metrics && (metrics.inputTokens > 0 || metrics.outputTokens > 0 || metrics.policyDenied > 0 || metrics.retryCount > 0) && (
        <div className="mt-0.5 flex flex-wrap items-center gap-x-2 pl-5 text-[10px] tabular-nums text-canvas-text-muted">
          {totalTokens > 0 && <span>{totalTokens.toLocaleString()} token</span>}
          {metrics.policyDenied > 0 && <span>{t('{count} 次拒绝', { count: metrics.policyDenied })}</span>}
          {metrics.retryCount > 0 && <span>{t('{count} 次重试', { count: metrics.retryCount })}</span>}
        </div>
      )}

      {task.status === 'paused' && task.pausedReason && (
        <p className="mt-1.5 text-[11px] leading-[17px] text-warning-light">
          {task.pausedReason ? t(PAUSE_REASON_LABELS[task.pausedReason] ?? task.pausedReason) : ''}
        </p>
      )}
      {task.status === 'failed' && task.errorMessage && (
        <p className="mt-1.5 break-words text-[11px] leading-[17px] text-danger-light">{task.errorMessage}</p>
      )}
      {recoveryHint && (
        <p className="mt-1 flex items-start gap-1.5 text-[11px] leading-[17px] text-canvas-text-muted">
          <Icon icon="mdi:lightbulb-on-outline" width="13" className="mt-0.5 shrink-0 text-warning-light" />
          <span className="break-words">{recoveryHint.hint}</span>
        </p>
      )}

      {expanded && task.steps.length > 0 && (
        <div className="mt-1 space-y-0.5">
          {task.steps.map((step) => (
            <AgentStepCard key={step.id} step={step} animateActivity={animateActivity && isActive && task.status !== 'waiting_approval'} />
          ))}
        </div>
      )}
      {pendingApprovalStep && (
        <AgentApprovalCard
          key={pendingApprovalStep.approval?.id}
          step={pendingApprovalStep}
          mediaModelOptions={mediaModelOptions}
          mediaModelAvailability={mediaModelAvailability}
          onResolve={onResolveApproval}
        />
      )}
      {/* 控制操作 */}
          {!isTerminal && !isExpertTask && (
            <div className="mt-2.5 flex flex-wrap items-center gap-1 border-t border-canvas-border/60 pt-2">
              {isActive && task.status !== 'waiting_approval' && (
                <ControlButton icon="mdi:pause" label={t('暂停')} onClick={() => onPause(task.id)} />
              )}
              {task.status === 'paused' && (
                <ControlButton icon="mdi:play" label={t('继续')} tone="primary" onClick={() => onResume(task.id)} />
              )}
              {pendingApprovalStep && (
                <ControlButton
                  icon="mdi:debug-step-over"
                  label={t('跳过此步')}
                  onClick={() => onSkip(task.id, pendingApprovalStep.id)}
                />
              )}
              <ControlButton icon="mdi:refresh" label={t('重新规划')} onClick={() => onReplan(task.id)} />
              <ControlButton icon="mdi:stop" label={t('停止')} tone="danger" onClick={() => onStop(task.id)} />
            </div>
          )}

          {task.status === 'failed' && !isExpertTask && (
            <div className="mt-2.5 flex items-center gap-1 border-t border-canvas-border/60 pt-2">
              <ControlButton icon="mdi:play" label={t('继续')} tone="primary" onClick={() => onResume(task.id)} />
            </div>
          )}
          {!isExpertTask && !isActive && hasCanvasCheckpoint && (
            <div className="mt-2.5 flex items-center gap-1 border-t border-canvas-border/60 pt-2">
              <ControlButton
                icon="mdi:backup-restore"
                label={t('回退任务画布修改')}
                onClick={() => onRewind(task.id)}
              />
            </div>
          )}
    </div>
  );
}
