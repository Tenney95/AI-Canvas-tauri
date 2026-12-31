/**
 * AgentNodeDialog — 画布智能体节点配置与协作记录弹窗。
 * 复用 ModalOverlay、Select、ModelSelector、NumberStepper 与 UI Kit 样式体系。
 */
import { memo, useCallback, useEffect, useId, useMemo, useState, useSyncExternalStore } from 'react';
import { Icon } from '@iconify/react';
import type { BaseNodeData } from '../../types';
import {
  CANVAS_AGENT_HARD_MAX_REVIEW_ROUNDS,
  CANVAS_AGENT_ROLE_PRESETS,
  clampCanvasReviewRounds,
  getCanvasAgentPlatformDisplayName,
  getCanvasAgentRolePreset,
  normalizeCanvasAgentData,
  resolveCanvasAgentPlatform,
  type CanvasAgentData,
  type CanvasAgentLeadPolicy,
  type CanvasAgentRoleKind,
} from '../../types/canvasAgent';
import type { TeamExecutionTarget } from '../../types/agentTeam';
import {
  EXTERNAL_AGENT_METADATA,
  isExternalAgentProviderId,
} from '../../types/externalAgent';
import { useAppStore } from '../../store/useAppStore';
import { useT } from '../../i18n';
import { copyText } from '../../services/clipboardService';
import { resolveAssistantModel } from '../../services/ai/assistantStream';
import {
  getAllExternalAgentCatalogs,
  getExternalAgentCatalogSnapshot,
  subscribeExternalAgentCatalog,
} from '../../services/chat/externalAgents/externalAgentService';
import {
  describeCanvasAgentTarget,
  runCanvasAgentWorkflow,
} from '../../services/canvasAgent/canvasAgentRuntime';
import {
  cleanupCanvasAgentNodeWorktree,
  fetchCanvasAgentWorkspaceSnapshot,
  getCanvasAgentWorkspaceSnapshot,
  grantCanvasAgentWorkspace,
  revokeCanvasAgentWorkspace,
  subscribeCanvasAgentWorkspaces,
  supportsIsolatedWorktreeWrite,
} from '../../services/canvasAgent/canvasAgentWorkspaceService';
import { isTauriEnv } from '../../services/fs/core';
import ModalOverlay from '../shared/ModalOverlay';
import PopupCloseButton from '../shared/PopupCloseButton';
import Select from '../shared/Select';
import NumberStepper from '../shared/NumberStepper';
import PlatformMascot from '../shared/mascot/platformMascots';
import ModelSelector from './shared/ModelSelector';

interface AgentNodeDialogProps {
  nodeId: string;
  data: BaseNodeData;
  isOpen: boolean;
  isRunning: boolean;
  onClose: () => void;
  onExitComplete?: () => void;
}

const LEAD_POLICY_OPTIONS: readonly { value: CanvasAgentLeadPolicy; label: string }[] = [
  { value: 'plan', label: '仅规划' },
  { value: 'confirm', label: '确认后改图' },
  { value: 'auto', label: '自动编排' },
];

function AgentNodeDialog({
  nodeId,
  data,
  isOpen,
  isRunning,
  onClose,
  onExitComplete,
}: AgentNodeDialogProps) {
  const t = useT();
  const fieldPrefix = useId();
  const currentProjectId = useAppStore((s) => s.currentProjectId);
  const updateNodeData = useAppStore((s) => s.updateNodeData);
  const showToast = useAppStore((s) => s.showToast);

  const externalAgents = useSyncExternalStore(
    subscribeExternalAgentCatalog,
    getExternalAgentCatalogSnapshot,
    getExternalAgentCatalogSnapshot,
  );
  const workspaceState = useSyncExternalStore(
    subscribeCanvasAgentWorkspaces,
    getCanvasAgentWorkspaceSnapshot,
    getCanvasAgentWorkspaceSnapshot,
  );
  const activeGrant = currentProjectId ? workspaceState.grantsByProject[currentProjectId] : undefined;
  const nodeWorktree = workspaceState.worktreesByNode[nodeId];
  const lastWorkspaceSnapshot = workspaceState.lastSnapshotByNode[nodeId];

  const [tab, setTab] = useState<'config' | 'history'>('config');
  const [draft, setDraft] = useState<CanvasAgentData>(() => normalizeCanvasAgentData(data.canvasAgent));
  const [nodeLabel, setNodeLabel] = useState<string>(() => (data.displayLabel || data.label || '').trim());
  const [workspaceFilesInput, setWorkspaceFilesInput] = useState<string>(() => (
    normalizeCanvasAgentData(data.canvasAgent).workspaceRelativeFiles?.join('\n') ?? ''
  ));
  const [workspaceBusy, setWorkspaceBusy] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [copiedOutput, setCopiedOutput] = useState(false);
  const desktopEnv = isTauriEnv();

  // 打开弹窗时异步同步外部 CLI 状态，避免阻塞首帧渲染
  useEffect(() => {
    if (!isOpen) return;
    let active = true;
    void getAllExternalAgentCatalogs(false).catch(() => {
      if (active) {
        // 外部执行器在纯 Web 模式或尚未登记时不可用，保持静默即可
      }
    });
    return () => { active = false; };
  }, [isOpen]);

  useEffect(() => {
    if (!copiedOutput) return;
    const timer = setTimeout(() => setCopiedOutput(false), 1500);
    return () => clearTimeout(timer);
  }, [copiedOutput]);

  const previewPlatform = resolveCanvasAgentPlatform(draft.executionTarget);
  const targetDesc = describeCanvasAgentTarget(draft);
  const defaultResolved = useMemo(
    () => resolveAssistantModel(currentProjectId),
    [currentProjectId],
  );

  const executorKindValue = useMemo(() => {
    if (!draft.executionTarget) return 'default';
    if (draft.executionTarget.kind === 'text-model') return 'text-model';
    return draft.executionTarget.providerId;
  }, [draft.executionTarget]);

  const selectedExternalDescriptor = useMemo(() => {
    if (draft.executionTarget?.kind !== 'external-agent') return undefined;
    const providerId = draft.executionTarget.providerId;
    return externalAgents.find((item) => item.id === providerId);
  }, [draft.executionTarget, externalAgents]);

  const selectedExternalModel = useMemo(() => {
    if (draft.executionTarget?.kind !== 'external-agent' || !selectedExternalDescriptor) return undefined;
    const targetModelId = draft.executionTarget.modelId;
    return selectedExternalDescriptor.models.find((model) => model.id === targetModelId);
  }, [draft.executionTarget, selectedExternalDescriptor]);

  const executorOptions = useMemo(() => {
    const descriptorById = new Map(externalAgents.map((item) => [item.id, item]));
    return [
      { value: 'default', label: t('跟随项目默认文本模型') },
      { value: 'text-model', label: t('内置 / 自定义文本模型') },
      ...EXTERNAL_AGENT_METADATA.map((meta) => {
        const desc = descriptorById.get(meta.id);
        const ready = Boolean(desc?.available);
        return {
          value: meta.id,
          label: ready ? `${meta.shortName} (${meta.protocolLabel})` : `${meta.shortName} · ${t('未就绪')}`,
          disabled: !ready,
        };
      }),
    ];
  }, [externalAgents, t]);

  const handleRefreshExternal = useCallback(async () => {
    if (refreshing) return;
    setRefreshing(true);
    try {
      await getAllExternalAgentCatalogs(true);
    } catch {
      showToast(t('刷新外部执行器失败，请在设置中检查登记状态'), 'error');
    } finally {
      setRefreshing(false);
    }
  }, [refreshing, showToast, t]);

  const handleApplyPreset = useCallback((kind: CanvasAgentRoleKind) => {
    const preset = getCanvasAgentRolePreset(kind);
    setDraft((prev) => ({
      ...prev,
      roleKind: preset.kind,
      roleTitle: preset.roleTitle,
      systemPrompt: preset.systemPrompt,
      isReviewer: Boolean(preset.isReviewer),
      isLead: Boolean(preset.isLead),
    }));
    setNodeLabel((prev) => (!prev || prev === t('智能体') ? preset.roleTitle : prev));
  }, [t]);

  const handleExecutorChange = useCallback((nextValue: string) => {
    if (nextValue === 'default') {
      setDraft((prev) => {
        const next = { ...prev };
        delete next.executionTarget;
        delete next.effort;
        return next;
      });
      return;
    }
    if (nextValue === 'text-model') {
      setDraft((prev) => ({
        ...prev,
        executionTarget: {
          kind: 'text-model',
          modelId: prev.executionTarget?.kind === 'text-model'
            ? prev.executionTarget.modelId
            : (defaultResolved?.selectionId ?? ''),
        },
        effort: undefined,
      }));
      return;
    }
    if (isExternalAgentProviderId(nextValue)) {
      const descriptor = externalAgents.find((item) => item.id === nextValue);
      const preferredModel = descriptor?.models.find((m) => m.isDefault) ?? descriptor?.models[0];
      setDraft((prev) => ({
        ...prev,
        executionTarget: {
          kind: 'external-agent',
          providerId: nextValue,
          modelId: preferredModel?.id ?? '',
        },
        effort: preferredModel?.defaultReasoningEffort,
      }));
    }
  }, [defaultResolved?.selectionId, externalAgents]);

  const commitDraft = useCallback((): boolean => {
    if (draft.executionTarget?.kind === 'external-agent' && !draft.executionTarget.modelId.trim()) {
      showToast(t('请为所选外部执行器选择一个可用模型'), 'error');
      return false;
    }
    const workspaceRelativeFiles = workspaceFilesInput
      .split(/[\r\n,]+/)
      .map((item) => item.trim())
      .filter(Boolean);
    const normalized = normalizeCanvasAgentData({
      ...draft,
      workspaceRelativeFiles,
      maxReviewRounds: clampCanvasReviewRounds(draft.maxReviewRounds),
    });
    const finalLabel = nodeLabel.trim() || normalized.roleTitle || t('智能体');
    updateNodeData(nodeId, {
      label: finalLabel,
      ...(data.displayLabel ? { displayLabel: finalLabel } : {}),
      canvasAgent: normalized,
    });
    return true;
  }, [data.displayLabel, draft, nodeId, nodeLabel, showToast, t, updateNodeData, workspaceFilesInput]);

  const handleGrantWorkspace = useCallback(async (allowWrite: boolean) => {
    if (!currentProjectId || workspaceBusy) return;
    setWorkspaceBusy(true);
    try {
      const granted = await grantCanvasAgentWorkspace(currentProjectId, allowWrite);
      if (granted) {
        showToast(
          granted.allowWorktreeWrite
            ? t('已授权工作区「{name}」（隔离 Git Worktree 写入）', { name: granted.displayName })
            : t('已只读授权工作区「{name}」', { name: granted.displayName }),
          'success',
        );
      }
    } catch (error) {
      showToast(error instanceof Error ? error.message : t('授权本地工作区失败'), 'error');
    } finally {
      setWorkspaceBusy(false);
    }
  }, [currentProjectId, showToast, t, workspaceBusy]);

  const handleRevokeWorkspace = useCallback(async () => {
    if (!currentProjectId || workspaceBusy) return;
    setWorkspaceBusy(true);
    try {
      await revokeCanvasAgentWorkspace(currentProjectId);
      showToast(t('已吊销本地工作区授权并清理托管 Worktree'), 'info');
    } finally {
      setWorkspaceBusy(false);
    }
  }, [currentProjectId, showToast, t, workspaceBusy]);

  const handleCleanupWorktree = useCallback(async () => {
    if (!currentProjectId || workspaceBusy) return;
    setWorkspaceBusy(true);
    try {
      await cleanupCanvasAgentNodeWorktree(currentProjectId, nodeId);
      showToast(t('已清理当前节点的隔离 Git Worktree'), 'info');
    } catch (error) {
      showToast(error instanceof Error ? error.message : t('清理隔离 Git Worktree 失败'), 'error');
    } finally {
      setWorkspaceBusy(false);
    }
  }, [currentProjectId, nodeId, showToast, t, workspaceBusy]);

  const handleRefreshWorkspaceDiff = useCallback(async () => {
    if (!currentProjectId || workspaceBusy || !activeGrant) return;
    setWorkspaceBusy(true);
    try {
      await fetchCanvasAgentWorkspaceSnapshot(currentProjectId, {
        nodeId,
        worktreeId: nodeWorktree?.worktreeId,
      });
      setTab('history');
    } catch (error) {
      showToast(error instanceof Error ? error.message : t('读取工作区变更摘要失败'), 'error');
    } finally {
      setWorkspaceBusy(false);
    }
  }, [activeGrant, currentProjectId, nodeId, nodeWorktree?.worktreeId, showToast, t, workspaceBusy]);

  const handleSave = useCallback(() => {
    if (!commitDraft()) return;
    onClose();
  }, [commitDraft, onClose]);

  const handleSaveAndRun = useCallback((mode: 'single' | 'chain') => {
    if (!commitDraft()) return;
    onClose();
    void runCanvasAgentWorkflow(nodeId, { mode }).catch(() => {
      // 错误提示与节点状态已由 canvasAgentRuntime 统一处理
    });
  }, [commitDraft, nodeId, onClose]);

  const handleCopyOutput = useCallback(async () => {
    const output = data.output?.trim();
    if (!output) return;
    const ok = await copyText(output);
    if (ok) setCopiedOutput(true);
    else showToast(t('复制失败，请手动复制'), 'error');
  }, [data.output, showToast, t]);

  const handleClearOutput = useCallback(() => {
    updateNodeData(nodeId, {
      output: '',
      status: 'idle',
      error: undefined,
      canvasAgent: {
        ...normalizeCanvasAgentData(data.canvasAgent),
        runStatus: 'idle',
        lastVerdict: undefined,
        lastHandoffNote: undefined,
      },
    });
  }, [data.canvasAgent, nodeId, updateNodeData]);

  const history = draft.history ?? [];

  return (
    <div
      className="contents"
      onClick={(e) => e.stopPropagation()}
      onDoubleClick={(e) => e.stopPropagation()}
      onKeyDown={(e) => e.stopPropagation()}
    >
      <ModalOverlay
        isOpen={isOpen}
        onClose={onClose}
        onExitComplete={onExitComplete}
        ariaLabel={t('配置画布智能体')}
        className="w-full max-w-2xl max-h-[86vh] mx-2"
        zIndex={260}
        draggable
      >
        <header className="ui-card__header shrink-0" data-modal-drag-handle>
          <div className="flex items-center gap-2 min-w-0 flex-1">
            <PlatformMascot
              platform={previewPlatform}
              pose={draft.isLead ? 'summoning' : draft.isReviewer ? 'approved' : 'idle'}
              size={28}
              isLead={draft.isLead}
            />
            <div className="min-w-0">
              <h2 className="ui-card__title truncate">{nodeLabel || draft.roleTitle || t('智能体')}</h2>
              <p className="text-[11px] text-canvas-text-muted truncate">
                {getCanvasAgentPlatformDisplayName(previewPlatform)} · {targetDesc.modelLabel}
              </p>
            </div>
          </div>
          <div className="ui-segmented ui-segmented--sm shrink-0" role="tablist" aria-label={t('配置分页')}>
            <button
              type="button"
              role="tab"
              aria-selected={tab === 'config'}
              className={`ui-segmented__item${tab === 'config' ? ' is-active' : ''}`}
              onClick={() => setTab('config')}
            >
              {t('角色与模型')}
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={tab === 'history'}
              className={`ui-segmented__item${tab === 'history' ? ' is-active' : ''}`}
              onClick={() => setTab('history')}
            >
              {t('输出与交接')}
              {history.length > 0 && <span className="ml-1 opacity-70">{history.length}</span>}
            </button>
          </div>
          <PopupCloseButton onClick={onClose} />
        </header>

        <div className="ui-scroll min-h-0 flex-auto space-y-3 p-3 text-xs text-canvas-text">
          {tab === 'config' ? (
            <>
              {/* 角色预设快速切换 */}
              <div className="ui-field">
                <span className="ui-label">{t('角色预设')}</span>
                <div className="flex flex-wrap gap-1.5">
                  {CANVAS_AGENT_ROLE_PRESETS.map((preset) => (
                    <button
                      key={preset.kind}
                      type="button"
                      className={`ui-chip gap-1.5 py-1.5${draft.roleKind === preset.kind ? ' is-active' : ''}`}
                      aria-pressed={draft.roleKind === preset.kind}
                      onClick={() => handleApplyPreset(preset.kind)}
                    >
                      {preset.isLead && <Icon icon="mdi:crown-outline" width={13} />}
                      {preset.isReviewer && <Icon icon="mdi:clipboard-check-outline" width={13} />}
                      <span>{t(preset.label)}</span>
                    </button>
                  ))}
                </div>
              </div>

              {/* 节点名称与角色头衔 */}
              <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                <div className="ui-field">
                  <label className="ui-label" htmlFor={`${fieldPrefix}-label`}>{t('节点名称')}</label>
                  <input
                    id={`${fieldPrefix}-label`}
                    type="text"
                    className="ui-input ui-input--sm"
                    value={nodeLabel}
                    maxLength={48}
                    placeholder={t('例如：主策划 / 审稿人')}
                    onChange={(e) => setNodeLabel(e.target.value)}
                  />
                </div>
                <div className="ui-field">
                  <label className="ui-label" htmlFor={`${fieldPrefix}-role`}>{t('角色定位')}</label>
                  <input
                    id={`${fieldPrefix}-role`}
                    type="text"
                    className="ui-input ui-input--sm"
                    value={draft.roleTitle}
                    maxLength={48}
                    placeholder={t('例如：编剧 / 视觉导演')}
                    onChange={(e) => setDraft((prev) => ({
                      ...prev,
                      roleKind: 'custom',
                      roleTitle: e.target.value,
                    }))}
                  />
                </div>
              </div>

              {/* 执行器与模型绑定 */}
              <div className="ui-card p-2.5 space-y-2">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span className="ui-label">{t('绑定平台与模型')}</span>
                  <button
                    type="button"
                    className="ui-btn ui-btn--sm ui-btn--ghost"
                    disabled={refreshing}
                    onClick={() => void handleRefreshExternal()}
                  >
                    <Icon icon="mdi:refresh" width={14} className={refreshing ? 'animate-spin' : ''} />
                    {refreshing ? t('正在刷新执行器…') : t('刷新外部执行器')}
                  </button>
                </div>

                <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                  <div className="ui-field min-w-0">
                    <label className="ui-label" htmlFor={`${fieldPrefix}-executor`}>{t('执行平台')}</label>
                    <Select
                      id={`${fieldPrefix}-executor`}
                      size="sm"
                      className="w-full"
                      value={executorKindValue}
                      options={executorOptions}
                      onChange={handleExecutorChange}
                    />
                  </div>

                  <div className="ui-field min-w-0">
                    <span className="ui-label">{t('具体模型')}</span>
                    {draft.executionTarget?.kind === 'external-agent' ? (
                      <Select
                        size="sm"
                        className="w-full"
                        aria-label={t('选择外部模型')}
                        value={draft.executionTarget.modelId}
                        disabled={!selectedExternalDescriptor?.available}
                        placeholder={t('选择外部模型')}
                        options={[
                          { value: '', label: t('选择外部模型'), disabled: true },
                          ...(selectedExternalDescriptor?.models ?? []).map((model) => ({
                            value: model.id,
                            label: model.name,
                          })),
                          ...(draft.executionTarget.modelId
                            && !selectedExternalDescriptor?.models.some((m) => m.id === draft.executionTarget?.modelId)
                            ? [{ value: draft.executionTarget.modelId, label: draft.executionTarget.modelId, disabled: true }]
                            : []),
                        ]}
                        onChange={(modelId) => {
                          if (!modelId) return;
                          const matched = selectedExternalDescriptor?.models.find((m) => m.id === modelId);
                          setDraft((prev) => ({
                            ...prev,
                            executionTarget: prev.executionTarget?.kind === 'external-agent'
                              ? { ...prev.executionTarget, modelId }
                              : prev.executionTarget,
                            effort: matched?.defaultReasoningEffort,
                          }));
                        }}
                      />
                    ) : draft.executionTarget?.kind === 'text-model' ? (
                      <ModelSelector
                        size="sm"
                        nodeType="ai-text"
                        persistPreference={false}
                        selectedModel={draft.executionTarget.modelId}
                        onSelect={(model) => setDraft((prev) => ({
                          ...prev,
                          executionTarget: { kind: 'text-model', modelId: model.value } as TeamExecutionTarget,
                        }))}
                      />
                    ) : (
                      <div className="h-[var(--ui-control-h-sm)] px-2.5 rounded-[var(--ui-radius-md)] border border-canvas-border bg-canvas-bg/50 flex items-center text-[11px] text-canvas-text-muted truncate">
                        {defaultResolved
                          ? `${t('当前默认')}：${defaultResolved.modelName}`
                          : t('尚未配置默认文本模型，可在设置中配置或选择外部 CLI')}
                      </div>
                    )}
                  </div>
                </div>

                {draft.executionTarget?.kind === 'external-agent'
                  && selectedExternalModel?.reasoningEfforts
                  && selectedExternalModel.reasoningEfforts.length > 0 && (
                    <div className="ui-field max-w-xs">
                      <label className="ui-label" htmlFor={`${fieldPrefix}-effort`}>{t('思考强度')}</label>
                      <Select
                        id={`${fieldPrefix}-effort`}
                        size="sm"
                        className="w-full"
                        value={draft.effort ?? selectedExternalModel.defaultReasoningEffort ?? ''}
                        options={[
                          { value: '', label: t('默认') },
                          ...selectedExternalModel.reasoningEfforts.map((effort) => ({
                            value: effort,
                            label: effort,
                          })),
                        ]}
                        onChange={(value) => setDraft((prev) => ({
                          ...prev,
                          effort: value || undefined,
                        }))}
                      />
                    </div>
                  )}

                <p className="ui-hint">
                  {t('外部 CLI 执行器需先在「设置 → 外部 Agent」中完成登记与启用；节点吉祥物会自动切换为对应平台形象。')}
                </p>
              </div>

              {/* 角色设定与任务要求 */}
              <div className="ui-field">
                <label className="ui-label" htmlFor={`${fieldPrefix}-sys`}>{t('角色系统提示词')}</label>
                <textarea
                  id={`${fieldPrefix}-sys`}
                  className="ui-textarea min-h-[84px] text-xs leading-relaxed"
                  value={draft.systemPrompt}
                  onChange={(e) => setDraft((prev) => ({ ...prev, systemPrompt: e.target.value }))}
                  placeholder={t('定义该 Agent 的专业视角、输出结构与质量标准…')}
                />
              </div>

              <div className="ui-field">
                <label className="ui-label" htmlFor={`${fieldPrefix}-task`}>{t('当前任务指令（可选）')}</label>
                <textarea
                  id={`${fieldPrefix}-task`}
                  className="ui-textarea min-h-[64px] text-xs leading-relaxed"
                  value={draft.taskPrompt ?? ''}
                  onChange={(e) => setDraft((prev) => ({ ...prev, taskPrompt: e.target.value }))}
                  placeholder={t('上游连入的文本、分镜、媒体说明或其他 Agent 输出会自动注入上下文，可在此补充本步具体要求…')}
                />
              </div>

              {/* 审稿回环与主 Agent 设置 */}
              <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                <div className="ui-card p-2.5 space-y-2">
                  <div className="flex items-center justify-between gap-2">
                    <span id={`${fieldPrefix}-reviewer-label`} className="flex items-center gap-1.5 font-medium text-canvas-text">
                      <Icon icon="mdi:clipboard-check-outline" width={15} className="text-info-light" />
                      {t('审稿把关节点')}
                    </span>
                    <button
                      type="button"
                      role="switch"
                      className="ui-switch"
                      aria-labelledby={`${fieldPrefix}-reviewer-label`}
                      aria-checked={Boolean(draft.isReviewer)}
                      onClick={() => setDraft((prev) => ({ ...prev, isReviewer: !prev.isReviewer }))}
                    />
                  </div>
                  {draft.isReviewer && (
                    <div className="flex items-center justify-between gap-2 pt-1">
                      <span className="text-canvas-text-muted">{t('最大打回轮次')}</span>
                      <NumberStepper
                        size="sm"
                        min={1}
                        max={CANVAS_AGENT_HARD_MAX_REVIEW_ROUNDS}
                        step={1}
                        value={clampCanvasReviewRounds(draft.maxReviewRounds)}
                        aria-label={t('最大打回轮次')}
                        onChange={(value) => setDraft((prev) => ({
                          ...prev,
                          maxReviewRounds: clampCanvasReviewRounds(value),
                        }))}
                      />
                    </div>
                  )}
                  <p className="ui-hint">
                    {t('连回上游节点时，判定 VERDICT: REVISE 会自动打回修订，达到上限后交由人工复核。')}
                  </p>
                </div>

                <div className="ui-card p-2.5 space-y-2">
                  <div className="flex items-center justify-between gap-2">
                    <span id={`${fieldPrefix}-lead-label`} className="flex items-center gap-1.5 font-medium text-canvas-text">
                      <Icon icon="mdi:crown-outline" width={15} className="text-amber-400" />
                      {t('设为主 Agent')}
                    </span>
                    <button
                      type="button"
                      role="switch"
                      className="ui-switch"
                      aria-labelledby={`${fieldPrefix}-lead-label`}
                      aria-checked={Boolean(draft.isLead)}
                      onClick={() => setDraft((prev) => ({ ...prev, isLead: !prev.isLead }))}
                    />
                  </div>
                  {draft.isLead && (
                    <div className="ui-segmented ui-segmented--sm w-full" role="group" aria-label={t('主 Agent 改图策略')}>
                      {LEAD_POLICY_OPTIONS.map((opt) => (
                        <button
                          key={opt.value}
                          type="button"
                          className={`ui-segmented__item flex-1${(draft.leadPolicy ?? 'confirm') === opt.value ? ' is-active' : ''}`}
                          onClick={() => setDraft((prev) => ({ ...prev, leadPolicy: opt.value }))}
                        >
                          {t(opt.label)}
                        </button>
                      ))}
                    </div>
                  )}
                  <p className="ui-hint">
                    {t('画布可同时设置多个主 Agent；运行时按策略提出新建/修改托管节点与连线提案，整批支持 Ctrl+Z 撤销。')}
                  </p>
                </div>
              </div>

              {/* 阶段 3：执行模式与本地工作区授权 */}
              <div className="ui-card p-2.5 space-y-2">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span className="flex items-center gap-1.5 font-medium text-canvas-text">
                    <Icon icon="lucide:folder-git-2" width={15} className="text-emerald-400" />
                    {t('执行模式与本地工作区')}
                  </span>
                  <div className="ui-segmented ui-segmented--sm" role="group" aria-label={t('执行模式')}>
                    <button
                      type="button"
                      className={`ui-segmented__item${draft.mode === 'creative' ? ' is-active' : ''}`}
                      onClick={() => setDraft((prev) => ({ ...prev, mode: 'creative' }))}
                    >
                      {t('创意协作流')}
                    </button>
                    <button
                      type="button"
                      className={`ui-segmented__item${draft.mode === 'workspace' ? ' is-active' : ''}`}
                      onClick={() => setDraft((prev) => ({ ...prev, mode: 'workspace' }))}
                    >
                      {t('本地工作区')}
                    </button>
                  </div>
                </div>

                {draft.mode === 'workspace' ? (
                  !desktopEnv ? (
                    <p className="ui-hint">{t('本地工作区授权与隔离 Git Worktree 仅在 Tauri 桌面版可用。')}</p>
                  ) : (
                    <div className="space-y-2 pt-1">
                      {activeGrant ? (
                        <div className="rounded-lg border border-canvas-border bg-canvas-bg/40 p-2 space-y-2">
                          <div className="flex flex-wrap items-center justify-between gap-2">
                            <div className="flex items-center gap-1.5 min-w-0">
                              <Icon icon={activeGrant.isGitRepo ? 'lucide:git-branch' : 'lucide:folder'} width={14} className="text-emerald-400 shrink-0" />
                              <span className="font-medium truncate">{activeGrant.displayName}</span>
                              {activeGrant.branch && (
                                <span className="agent-node__pill">{activeGrant.branch}</span>
                              )}
                              <span className={`agent-node__pill${activeGrant.allowWorktreeWrite ? ' agent-node__pill--workspace' : ''}`}>
                                {activeGrant.allowWorktreeWrite ? t('隔离 Worktree 写入') : t('白名单只读')}
                              </span>
                            </div>
                            <div className="flex items-center gap-1">
                              <button
                                type="button"
                                className="ui-btn ui-btn--sm ui-btn--ghost"
                                disabled={workspaceBusy}
                                onClick={() => void handleRefreshWorkspaceDiff()}
                              >
                                <Icon icon="lucide:file-diff" width={13} />
                                {t('查看变更')}
                              </button>
                              <button
                                type="button"
                                className="ui-btn ui-btn--sm ui-btn--ghost"
                                disabled={workspaceBusy}
                                onClick={() => void handleRevokeWorkspace()}
                              >
                                {t('吊销授权')}
                              </button>
                            </div>
                          </div>

                          {activeGrant.allowWorktreeWrite && activeGrant.isGitRepo && (
                            <div className="space-y-1.5">
                              <div className="flex items-center justify-between gap-2">
                                <span id={`${fieldPrefix}-worktree-label`} className="text-canvas-text-secondary">
                                  {t('在隔离 Git Worktree 中运行此节点')}
                                </span>
                                <button
                                  type="button"
                                  role="switch"
                                  className="ui-switch"
                                  aria-labelledby={`${fieldPrefix}-worktree-label`}
                                  aria-checked={draft.workspaceUseWorktree !== false}
                                  onClick={() => setDraft((prev) => ({
                                    ...prev,
                                    workspaceUseWorktree: prev.workspaceUseWorktree === false,
                                  }))}
                                />
                              </div>
                              {!supportsIsolatedWorktreeWrite(draft.executionTarget) && (
                                <p className="ui-hint">
                                  {t('当前执行平台将使用只读代码快照参与协作；选择 Claude Code 或 Codex 时可在隔离 Worktree 内受控修改文件并输出 Git Diff。')}
                                </p>
                              )}
                              {nodeWorktree && (
                                <div className="flex flex-wrap items-center justify-between gap-2 text-[11px] text-canvas-text-muted pt-1 border-t border-canvas-border/60">
                                  <span className="truncate">
                                    {t('隔离分支：{branch}', { branch: nodeWorktree.branchName })}
                                    {lastWorkspaceSnapshot ? ` · ${t('{count} 处变更', { count: lastWorkspaceSnapshot.changedFileCount })}` : ''}
                                  </span>
                                  <button
                                    type="button"
                                    className="ui-btn ui-btn--sm ui-btn--ghost"
                                    disabled={workspaceBusy}
                                    onClick={() => void handleCleanupWorktree()}
                                  >
                                    {t('清理 Worktree')}
                                  </button>
                                </div>
                              )}
                            </div>
                          )}
                        </div>
                      ) : (
                        <div className="flex flex-wrap items-center gap-1.5">
                          <button
                            type="button"
                            className="ui-btn ui-btn--sm ui-btn--secondary"
                            disabled={workspaceBusy || !currentProjectId}
                            onClick={() => void handleGrantWorkspace(false)}
                          >
                            <Icon icon="lucide:folder-search" width={14} />
                            {t('只读授权目录')}
                          </button>
                          <button
                            type="button"
                            className="ui-btn ui-btn--sm ui-btn--secondary"
                            disabled={workspaceBusy || !currentProjectId}
                            onClick={() => void handleGrantWorkspace(true)}
                          >
                            <Icon icon="lucide:git-branch-plus" width={14} />
                            {t('授权隔离 Worktree 写入')}
                          </button>
                        </div>
                      )}

                      <div className="ui-field">
                        <label className="ui-label" htmlFor={`${fieldPrefix}-ws-files`}>
                          {t('重点注入的相对路径文件（可选，最多 6 个，每行一个）')}
                        </label>
                        <textarea
                          id={`${fieldPrefix}-ws-files`}
                          className="ui-textarea min-h-[48px] text-xs font-mono"
                          value={workspaceFilesInput}
                          onChange={(e) => setWorkspaceFilesInput(e.target.value)}
                          placeholder={t('例如：src/App.tsx')}
                        />
                      </div>

                      <p className="ui-hint">
                        {t('目录授权仅保存在本次运行内存中，不写入项目文件；自动过滤 .env 与密钥文件，切项目或重启自动失效。')}
                      </p>
                    </div>
                  )
                ) : (
                  <p className="ui-hint">
                    {t('创意协作流模式无需本地目录权限，支持全部 10 款外部 CLI 与内置文本模型自由串联。')}
                  </p>
                )}
              </div>
            </>
          ) : (
            <div className="space-y-3">
              {/* 当前输出 */}
              <div className="ui-card p-2.5 space-y-2">
                <div className="flex items-center justify-between gap-2">
                  <span className="ui-label">{t('当前输出')}</span>
                  <div className="flex items-center gap-1">
                    <button
                      type="button"
                      className="ui-btn ui-btn--sm ui-btn--ghost"
                      disabled={!data.output?.trim()}
                      onClick={() => void handleCopyOutput()}
                    >
                      <Icon icon={copiedOutput ? 'mdi:check' : 'mdi:content-copy'} width={14} />
                      {copiedOutput ? t('已复制') : t('复制')}
                    </button>
                    <button
                      type="button"
                      className="ui-btn ui-btn--sm ui-btn--ghost"
                      disabled={!data.output?.trim() || isRunning}
                      onClick={handleClearOutput}
                    >
                      <Icon icon="mdi:eraser" width={14} />
                      {t('清空')}
                    </button>
                  </div>
                </div>
                {data.output?.trim() ? (
                  <pre className="whitespace-pre-wrap break-words rounded-lg bg-canvas-bg/60 p-2.5 text-xs leading-relaxed text-canvas-text max-h-60 overflow-y-auto font-sans">
                    {data.output}
                  </pre>
                ) : (
                  <p className="ui-hint">{t('尚未产出内容。点击下方「保存并运行」开始执行。')}</p>
                )}
              </div>

              {/* 阶段 3：隔离 Worktree / Git 变更摘要预览 */}
              {lastWorkspaceSnapshot && lastWorkspaceSnapshot.isGitRepo && (
                <div className="ui-card p-2.5 space-y-1.5">
                  <div className="flex items-center justify-between gap-2">
                    <span className="ui-label">
                      {t('工作区 Git 变更（{branch} · {count} 处）', {
                        branch: lastWorkspaceSnapshot.branch || 'HEAD',
                        count: lastWorkspaceSnapshot.changedFileCount,
                      })}
                    </span>
                    <button
                      type="button"
                      className="ui-btn ui-btn--sm ui-btn--ghost"
                      disabled={workspaceBusy}
                      onClick={() => void handleRefreshWorkspaceDiff()}
                    >
                      <Icon icon="mdi:refresh" width={13} />
                      {t('刷新')}
                    </button>
                  </div>
                  {lastWorkspaceSnapshot.gitStatus ? (
                    <pre className="whitespace-pre-wrap break-words rounded-lg bg-canvas-bg/60 p-2 text-[11px] font-mono text-canvas-text max-h-28 overflow-y-auto">
                      {lastWorkspaceSnapshot.gitStatus}
                    </pre>
                  ) : (
                    <p className="ui-hint">{t('工作区暂无未提交变更。')}</p>
                  )}
                  {lastWorkspaceSnapshot.gitDiffExcerpt && (
                    <pre className="whitespace-pre-wrap break-words rounded-lg bg-canvas-bg/60 p-2 text-[11px] font-mono text-canvas-text-secondary max-h-48 overflow-y-auto">
                      {lastWorkspaceSnapshot.gitDiffExcerpt}
                    </pre>
                  )}
                </div>
              )}

              {/* 交接记录 */}
              <div className="space-y-1.5">
                <span className="ui-label">{t('协作交接记录')}</span>
                {history.length === 0 ? (
                  <p className="ui-hint">{t('暂无交接历史。')}</p>
                ) : (
                  <ul className="ui-list">
                    {[...history].reverse().map((entry) => (
                      <li key={entry.id} className="ui-list__item flex-col items-start gap-1">
                        <div className="flex w-full items-center justify-between gap-2 text-[11px]">
                          <span className="flex items-center gap-1.5 font-medium text-canvas-text">
                            <span>{t('第 {round} 轮', { round: entry.round })}</span>
                            {entry.verdict === 'pass' && (
                              <span className="px-1.5 py-0.5 rounded bg-emerald-500/15 text-emerald-400 text-[10px]">PASS</span>
                            )}
                            {entry.verdict === 'revise' && (
                              <span className="px-1.5 py-0.5 rounded bg-amber-500/15 text-amber-400 text-[10px]">REVISE</span>
                            )}
                          </span>
                          <span className="text-canvas-text-muted tabular-nums">
                            {new Date(entry.timestamp).toLocaleTimeString()}
                          </span>
                        </div>
                        <p className="text-xs text-canvas-text">{entry.summary}</p>
                        {entry.outputExcerpt && (
                          <p className="text-[11px] text-canvas-text-muted line-clamp-2">{entry.outputExcerpt}</p>
                        )}
                      </li>
                    ))}
                  </ul>
                )}
              </div>
            </div>
          )}
        </div>

        <footer className="ui-card__footer shrink-0">
          <div className="ui-card__footer-actions w-full justify-between">
            <div className="flex items-center gap-1.5">
              <button
                type="button"
                className="ui-btn ui-btn--sm ui-btn--secondary"
                disabled={isRunning}
                onClick={() => handleSaveAndRun('single')}
              >
                <Icon icon="mdi:play" width={14} />
                {t('保存并运行')}
              </button>
              <button
                type="button"
                className="ui-btn ui-btn--sm ui-btn--secondary"
                disabled={isRunning}
                onClick={() => handleSaveAndRun('chain')}
              >
                <Icon icon="mdi:ray-start-arrow" width={14} />
                {t('沿链协作')}
              </button>
            </div>
            <div className="flex items-center gap-1.5">
              <button type="button" className="ui-btn ui-btn--sm ui-btn--ghost" onClick={onClose}>
                {t('取消')}
              </button>
              <button type="button" className="ui-btn ui-btn--sm ui-btn--primary" onClick={handleSave}>
                {t('保存')}
              </button>
            </div>
          </div>
        </footer>
      </ModalOverlay>
    </div>
  );
}

export default memo(AgentNodeDialog);
