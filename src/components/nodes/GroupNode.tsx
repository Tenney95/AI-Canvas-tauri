/**
 * GroupNode — 分组节点组件
 *
 * 使用 React Flow 原生 parentId 机制，作为子节点的父节点。
 * 拖拽分组时 React Flow 自动同步所有子节点位置，无卡顿。
 * 支持拖拽右下角调整大小。
 */
import { memo, useRef, useState, useCallback, useEffect } from 'react';
import { NodeResizer, Handle, Position } from '@xyflow/react';
import type { NodeProps } from '@xyflow/react';
import { Icon } from '@iconify/react';
import { useAppStore, type AppState } from '../../store/useAppStore';
import { GROUP_COLOR_PALETTE, type CanvasAgentGroupConfig } from '../../types';
import {
  CANVAS_AGENT_HARD_MAX_CALLS,
  clampCanvasAgentMaxCalls,
  createDefaultCanvasAgentGroupConfig,
  normalizeCanvasAgentData,
  normalizeCanvasAgentGroupConfig,
} from '../../types/canvasAgent';
import {
  runCanvasAgentGroupWorkflow,
  stopCanvasAgentGroup,
} from '../../services/canvasAgent/canvasAgentRuntime';
import { useNodeLocked } from '../../hooks/useNodeLocked';
import AnimatedButton from '../shared/AnimatedButton';
import NumberStepper from '../shared/NumberStepper';
import { batchExecuteNodes, previewBatchImageJobs, type BatchContext } from '../../services/ai/batchExecute';
import { getGroupChildImageKey, type GroupCoverItem } from '../../utils/groupChildImageKey';
import { useT } from '../../i18n';
import ViewportImage from '../shared/ViewportImage';

interface GroupNodeData {
  groupId: string;
  color: string;
  label: string;
  groupCollapsed?: boolean;
  agentGroup?: CanvasAgentGroupConfig;
}

const childCountCache = new WeakMap<AppState['nodes'], Map<string, number>>();
const agentSummaryCache = new WeakMap<AppState['nodes'], Map<string, string>>();

function getGroupChildCount(nodes: AppState['nodes'], groupId: string) {
  let counts = childCountCache.get(nodes);
  if (!counts) {
    counts = new Map<string, number>();
    for (const node of nodes) {
      if (!node.parentId) continue;
      counts.set(node.parentId, (counts.get(node.parentId) ?? 0) + 1);
    }
    childCountCache.set(nodes, counts);
  }
  return counts.get(groupId) ?? 0;
}

function getGroupAgentSummaryKey(nodes: AppState['nodes'], groupId: string): string {
  let map = agentSummaryCache.get(nodes);
  if (!map) {
    const raw = new Map<string, { total: number; leads: number; running: number }>();
    for (const node of nodes) {
      if (!node.parentId) continue;
      if (node.type !== 'ai-agent' && node.data?.type !== 'ai-agent') continue;
      const entry = raw.get(node.parentId) ?? { total: 0, leads: 0, running: 0 };
      entry.total += 1;
      const agent = normalizeCanvasAgentData(node.data?.canvasAgent);
      if (agent.isLead) entry.leads += 1;
      if (node.data?.status === 'loading' || agent.runStatus === 'queued') entry.running += 1;
      raw.set(node.parentId, entry);
    }
    map = new Map<string, string>();
    for (const [gid, stats] of raw) {
      map.set(gid, `${stats.total}:${stats.leads}:${stats.running}`);
    }
    agentSummaryCache.set(nodes, map);
  }
  return map.get(groupId) ?? '0:0:0';
}

/** 从封面索引抽 2-3 项；视频只提供图标，不把其媒体地址交给 img。 */
function pickCovers(childImageKey: string): GroupCoverItem[] {
  const pool: GroupCoverItem[] = childImageKey ? JSON.parse(childImageKey) : [];
  const picked: GroupCoverItem[] = [];
  const count = Math.min(pool.length, 3);
  for (let i = 0; i < count; i++) {
    picked.push(...pool.splice(Math.floor(Math.random() * pool.length), 1));
  }
  return picked;
}

function GroupCoverPhoto({ cover, fan }: { cover: GroupCoverItem; fan: number }) {
  const [failedUrl, setFailedUrl] = useState<string>();
  const imageUrl = cover.kind === 'image' ? cover.url : undefined;
  const showImage = imageUrl && imageUrl !== failedUrl;
  return (
    <div
      className={`canvas-group-folder-photo overflow-hidden bg-canvas-card${showImage ? '' : ' canvas-group-folder-photo--placeholder flex items-start justify-center text-canvas-text-muted'}`}
      style={{ '--fan': fan } as React.CSSProperties}
    >
      {showImage ? (
        <ViewportImage src={imageUrl} alt="" draggable={false} className="h-full w-full object-cover"
          onError={() => setFailedUrl(imageUrl)} />
      ) : (
        <Icon icon={cover.kind === 'video' ? 'mdi:video-outline' : 'mdi:image-outline'}
          width={20} height={20} className="mt-0.5" aria-hidden="true" />
      )}
    </div>
  );
}

function GroupNode({ id, data, selected }: NodeProps) {
  const t = useT();
  const { groupId, color, label, groupCollapsed, agentGroup: rawAgentGroup } = data as unknown as GroupNodeData;
  const renameGroup = useAppStore((s) => s.renameGroup);
  const toggleGroupCollapsed = useAppStore((s) => s.toggleGroupCollapsed);
  const setGroupColor = useAppStore((s) => s.setGroupColor);
  const updateNodeData = useAppStore((s) => s.updateNodeData);
  const commitToHistory = useAppStore((s) => s.commitToHistory);
  const settleGroupMembersOnResizeEnd = useAppStore((s) => s.settleGroupMembersOnResizeEnd);
  const childCount = useAppStore((s) => getGroupChildCount(s.nodes, id));
  const agentSummaryKey = useAppStore((s) => getGroupAgentSummaryKey(s.nodes, id));
  const [agentCount, leadCount, runningAgentCount] = agentSummaryKey.split(':').map(Number);
  const agentGroup = normalizeCanvasAgentGroupConfig(rawAgentGroup);
  const agentGroupEnabled = Boolean(agentGroup?.enabled);
  const showAgentControls = agentCount > 0 || agentGroupEnabled;
  // 锁定的分组同样禁止缩放
  const isNodeLocked = useNodeLocked(id);
  const editingRef = useRef(false);
  const [batchRunning, setBatchRunning] = useState(false);
  const [showAgentConfig, setShowAgentConfig] = useState(false);
  const [goalDraft, setGoalDraft] = useState('');
  const [budgetDraft, setBudgetDraft] = useState(12);
  const agentConfigBtnRef = useRef<HTMLButtonElement>(null);
  const agentConfigPopoverRef = useRef<HTMLDivElement>(null);
  const imageJobs = useAppStore((s) => selected
    ? previewBatchImageJobs(s.nodes.filter((node) => node.parentId === id).map((node) => node.id), s) : 0);
  const [showColors, setShowColors] = useState(false);
  const colorButtonRef = useRef<HTMLButtonElement>(null);
  const colorPaletteRef = useRef<HTMLDivElement>(null);
  const handleResizeEnd = useCallback(() => {
    settleGroupMembersOnResizeEnd(id);
  }, [id, settleGroupMembersOnResizeEnd]);

  useEffect(() => {
    if (!showAgentConfig) return;
    const handleOutside = (event: PointerEvent) => {
      const target = event.target as Node | null;
      if (agentConfigBtnRef.current?.contains(target) || agentConfigPopoverRef.current?.contains(target)) return;
      setShowAgentConfig(false);
    };
    document.addEventListener('pointerdown', handleOutside, true);
    return () => document.removeEventListener('pointerdown', handleOutside, true);
  }, [showAgentConfig]);

  const handleToggleAgentGroup = useCallback((event: React.MouseEvent) => {
    event.stopPropagation();
    const nextEnabled = !agentGroupEnabled;
    const nextConfig = createDefaultCanvasAgentGroupConfig({
      ...(agentGroup ?? {}),
      enabled: nextEnabled,
    });
    updateNodeData(id, { agentGroup: nextConfig });
    if (!nextEnabled) setShowAgentConfig(false);
  }, [agentGroup, agentGroupEnabled, id, updateNodeData]);

  const handleOpenAgentConfig = useCallback((event: React.MouseEvent) => {
    event.stopPropagation();
    if (!showAgentConfig) {
      setGoalDraft(agentGroup?.sharedGoal ?? '');
      setBudgetDraft(clampCanvasAgentMaxCalls(agentGroup?.maxCalls));
    }
    setShowAgentConfig((prev) => !prev);
  }, [agentGroup?.maxCalls, agentGroup?.sharedGoal, showAgentConfig]);

  const handleSaveAgentConfig = useCallback((event: React.MouseEvent) => {
    event.stopPropagation();
    updateNodeData(id, {
      agentGroup: createDefaultCanvasAgentGroupConfig({
        ...(agentGroup ?? {}),
        enabled: true,
        sharedGoal: goalDraft.trim(),
        maxCalls: clampCanvasAgentMaxCalls(budgetDraft),
      }),
    });
    setShowAgentConfig(false);
  }, [agentGroup, budgetDraft, goalDraft, id, updateNodeData]);

  const handleRunAgentGroup = useCallback((event: React.MouseEvent) => {
    event.stopPropagation();
    void runCanvasAgentGroupWorkflow(id).catch(() => {
      // 错误提示由 canvasAgentRuntime 统一展示
    });
  }, [id]);

  const handleStopAgentGroup = useCallback((event: React.MouseEvent) => {
    event.stopPropagation();
    stopCanvasAgentGroup(id);
  }, [id]);

  useEffect(() => {
    if (!showColors) return;
    const handleOutsidePointerDown = (event: PointerEvent) => {
      const target = event.target as Node | null;
      if (colorButtonRef.current?.contains(target) || colorPaletteRef.current?.contains(target)) return;
      setShowColors(false);
    };
    document.addEventListener('pointerdown', handleOutsidePointerDown, true);
    return () => document.removeEventListener('pointerdown', handleOutsidePointerDown, true);
  }, [showColors]);

  // 订阅成字符串，避免每次渲染返回新数组
  const childImageKey = useAppStore((s) => getGroupChildImageKey(s.nodes, id));
  // 组内媒体随机抽 2-3 项当封面；候选变化时重抽
  const [covers, setCovers] = useState<GroupCoverItem[]>(() => pickCovers(childImageKey));
  const [coverKey, setCoverKey] = useState(childImageKey);
  if (coverKey !== childImageKey) {
    // 组内封面候选变化时重抽；随机只在状态迁移时发生，保持渲染纯函数
    setCoverKey(childImageKey);
    setCovers(pickCovers(childImageKey));
  }

  // 折叠/展开的入场动效只在本组件存活期间的切换时播放；可见区虚拟化重挂载时不重播。
  const isCollapsed = !!groupCollapsed;
  const [prevCollapsed, setPrevCollapsed] = useState(isCollapsed);
  const [collapseEntering, setCollapseEntering] = useState(false);
  if (prevCollapsed !== isCollapsed) {
    setPrevCollapsed(isCollapsed);
    setCollapseEntering(true);
  }
  const handleCollapseAnimationEnd = useCallback((event: React.AnimationEvent<HTMLDivElement>) => {
    if (event.target === event.currentTarget) setCollapseEntering(false);
  }, []);

  const executeGroupBatch = useCallback(async () => {
    const state = useAppStore.getState();
    const allNodes = state.nodes;
    const allEdges = state.edges;
    const {
      commitToHistory: commitBatchToHistory,
      showToast,
      currentProjectId,
    } = state;

    // 收集该分组下的所有子节点 ID
    const childIds = allNodes.filter((n) => n.parentId === id).map((n) => n.id);
    if (childIds.length === 0) return;

    setBatchRunning(true);
    const ctx: BatchContext = {
      commitToHistory: commitBatchToHistory,
      currentProjectId,
    };
    const { ok, fail, skipped, partial = 0 } = await batchExecuteNodes(childIds, allNodes, allEdges, ctx);
    setBatchRunning(false);
    if (useAppStore.getState().currentProjectId !== currentProjectId) return;

    const parts: string[] = [];
    if (ok > 0) parts.push(t('{count} 个成功', { count: ok }));
    if (partial > 0) parts.push(t('{count} 个部分成功', { count: partial }));
    if (fail > 0) parts.push(t('{count} 个失败', { count: fail }));
    if (skipped > 0) parts.push(t('已跳过 {count} 个，请核对原任务、上游结果和输入', { count: skipped }));
    if (parts.length > 0) {
      showToast(t('分组批量生成完成：{result}', { result: parts.join('，') }), fail + partial > 0 ? 'error' : undefined);
    }
  }, [id, t]);

  const folderStyle = { '--group-color': color } as React.CSSProperties;
  const colorButton = (
    <AnimatedButton
      ref={colorButtonRef}
      data-tooltip={t('分组颜色')}
      aria-label={t('分组颜色')}
      aria-expanded={showColors}
      onClick={() => setShowColors((value) => !value)}
      className="canvas-group-folder-btn nodrag"
    >
      <Icon icon="material-symbols:palette-outline" width={16} height={16} />
    </AnimatedButton>
  );
  const colorPalette = showColors && (
    <div ref={colorPaletteRef}
      className={`canvas-group-folder-colors nodrag nowheel${groupCollapsed ? '' : ' canvas-group-expanded-colors'}`}
      role="group" aria-label={t('分组颜色')}>
      {GROUP_COLOR_PALETTE.map((swatch) => (
        <button
          key={swatch}
          type="button"
          aria-label={swatch}
          aria-pressed={swatch === color}
          className={`canvas-group-swatch${swatch === color ? ' is-active' : ''}`}
          style={{ background: swatch }}
          onClick={() => setGroupColor(groupId, swatch)}
        />
      ))}
    </div>
  );

  if (groupCollapsed) {
    return (
      <>
        <div
          className={`canvas-group-folder${collapseEntering ? ' is-entering' : ''}`}
          style={folderStyle}
          onAnimationEnd={handleCollapseAnimationEnd}
          onDoubleClick={(e) => {
            if ((e.target as HTMLElement).closest('button')) return;
            toggleGroupCollapsed(id);
          }}
        >
          <div className="canvas-group-folder-tab" />
          {covers.length > 0 ? (
            <div className="canvas-group-folder-photos">
              {covers.map((cover, i) => (
                <GroupCoverPhoto key={cover.id} cover={cover} fan={i - (covers.length - 1) / 2} />
              ))}
            </div>
          ) : (
            <div className="canvas-group-folder-paper" />
          )}
          <div className="canvas-group-folder-body">
            <div className="canvas-group-folder-top">
              <span className="inline-flex items-center gap-1">
                {agentGroupEnabled && <Icon icon="mdi:robot-outline" width={13} />}
                {agentGroupEnabled ? t('协作组 · {count}', { count: agentCount }) : t('{count} 节点', { count: childCount })}
              </span>
              <AnimatedButton
                data-tooltip={t('展开分组')}
                aria-label={t('展开分组')}
                onClick={() => toggleGroupCollapsed(id)}
                className="canvas-group-folder-btn nodrag"
              >
                <Icon icon="material-symbols:arrow-outward-rounded" width={16} height={16} />
              </AnimatedButton>
            </div>
            <div className="canvas-group-folder-bottom">
              <span className="canvas-group-folder-name">{label}</span>
              {colorButton}
            </div>
          </div>
          {colorPalette}
        </div>

        <Handle type="source" position={Position.Left} id="left" className="group-conn-handle" style={{ background: color, borderColor: color }} />
        <Handle type="source" position={Position.Right} id="right" className="group-conn-handle" style={{ background: color, borderColor: color }} />
      </>
    );
  }

  return (
    <>
      <NodeResizer
        isVisible={!isNodeLocked}
        minWidth={200}
        minHeight={120}
        onResizeStart={commitToHistory}
        onResizeEnd={handleResizeEnd}
        handleStyle={{
          width: 10,
          height: 10,
          borderRadius: 5,
          backgroundColor: 'var(--brand)',
          border: '2px solid var(--theme-card)',
        }}
        lineStyle={{
          borderColor: 'var(--brand-alpha-25)',
          borderWidth: 1,
        }}
      />
      <div className="canvas-group-node-wrapper" style={{ color }}>
        <div
          className="canvas-group-title"
          onDoubleClick={(event) => {
            event.stopPropagation();
            if (!(event.target instanceof Element)
              || event.target.closest('button, .canvas-group-folder-colors, .agent-group-popover')) return;
            event.preventDefault();
            event.target.closest<HTMLElement>('[contenteditable]')?.blur();
            toggleGroupCollapsed(id);
          }}
        >
          <span
            contentEditable
            suppressContentEditableWarning
            className="canvas-group-label-text nodrag"
            spellCheck={false}
            onFocus={() => { editingRef.current = true; }}
            onBlur={(e) => {
              editingRef.current = false;
              const text = e.currentTarget.textContent ?? '';
              if (text.trim() && text.trim() !== label) {
                renameGroup(groupId, text.trim());
              } else {
                e.currentTarget.textContent = label;
              }
            }}
            onKeyDown={(e) => {
              if (e.key === 'Enter') {
                e.preventDefault();
                (e.target as HTMLElement).blur();
              }
              if (e.key === 'Escape') {
                (e.target as HTMLElement).textContent = label;
                (e.target as HTMLElement).blur();
              }
            }}
          >
            {label}
          </span>
          <AnimatedButton
            data-tooltip={t('折叠为文件夹')}
            aria-label={t('折叠为文件夹')}
            onClick={() => toggleGroupCollapsed(id)}
            className="canvas-group-collapse-btn nodrag"
          >
            <Icon icon="material-symbols:folder-rounded" width={14} height={14} />
          </AnimatedButton>
          <div className="ml-auto flex items-center gap-2">
            {showAgentControls && (
              <div className="relative flex items-center gap-1 nodrag">
                <button
                  type="button"
                  className={`agent-group-pill${agentGroupEnabled ? ' is-enabled' : ''}`}
                  onClick={handleToggleAgentGroup}
                  title={agentGroupEnabled ? t('已开启 Agent 协作组模式，点击切换') : t('开启 Agent 协作组，支持统一目标、预算与整组运行')}
                >
                  <Icon icon="mdi:robot-outline" width={12} />
                  <span>
                    {agentGroupEnabled
                      ? (runningAgentCount > 0
                        ? t('协作组 · 运行中 {count}', { count: runningAgentCount })
                        : leadCount > 0
                          ? t('协作组 · {count} 成员 / {leads} 主', { count: agentCount, leads: leadCount })
                          : t('协作组 · {count} 成员', { count: agentCount }))
                      : t('协作组')}
                  </span>
                </button>
                {agentGroupEnabled && (
                  <>
                    {runningAgentCount > 0 ? (
                      <AnimatedButton
                        data-tooltip={t('停止协作组')}
                        aria-label={t('停止协作组')}
                        onClick={handleStopAgentGroup}
                        className="canvas-group-folder-btn nodrag text-danger-light"
                      >
                        <Icon icon="mdi:stop" width={15} height={15} />
                      </AnimatedButton>
                    ) : (
                      <AnimatedButton
                        data-tooltip={t('运行全组智能体')}
                        aria-label={t('运行全组智能体')}
                        disabled={agentCount === 0}
                        onClick={handleRunAgentGroup}
                        className="canvas-group-folder-btn nodrag"
                      >
                        <Icon icon="mdi:play" width={15} height={15} />
                      </AnimatedButton>
                    )}
                    <AnimatedButton
                      ref={agentConfigBtnRef}
                      data-tooltip={t('协作组设置')}
                      aria-label={t('协作组设置')}
                      aria-expanded={showAgentConfig}
                      onClick={handleOpenAgentConfig}
                      className="canvas-group-folder-btn nodrag"
                    >
                      <Icon icon="mdi:tune-variant" width={14} height={14} />
                    </AnimatedButton>
                  </>
                )}
                {showAgentConfig && agentGroupEnabled && (
                  <div
                    ref={agentConfigPopoverRef}
                    className="agent-group-popover nodrag nowheel"
                    onClick={(e) => e.stopPropagation()}
                    onKeyDown={(e) => e.stopPropagation()}
                  >
                    <div className="flex items-center justify-between gap-2 text-xs font-medium">
                      <span className="inline-flex items-center gap-1.5">
                        <Icon icon="mdi:robot-outline" width={14} />
                        {t('Agent 协作组设置')}
                      </span>
                      <button
                        type="button"
                        className="ui-btn ui-btn--sm ui-btn--ghost"
                        onClick={handleToggleAgentGroup}
                      >
                        {t('关闭模式')}
                      </button>
                    </div>
                    <div className="ui-field">
                      <label className="ui-label">{t('共享协作目标（自动注入成员上下文）')}</label>
                      <textarea
                        className="ui-textarea min-h-[68px] text-xs"
                        value={goalDraft}
                        maxLength={1200}
                        placeholder={t('例如：保持赛博朋克雨夜美术基调，输出 3 场连贯短剧分镜…')}
                        onChange={(e) => setGoalDraft(e.target.value)}
                      />
                    </div>
                    <div className="flex items-center justify-between gap-2 text-xs">
                      <span className="text-canvas-text-muted">{t('单次运行调用上限')}</span>
                      <NumberStepper
                        size="sm"
                        min={1}
                        max={CANVAS_AGENT_HARD_MAX_CALLS}
                        step={1}
                        value={budgetDraft}
                        aria-label={t('单次运行调用上限')}
                        onChange={(v) => setBudgetDraft(clampCanvasAgentMaxCalls(v))}
                      />
                    </div>
                    <div className="flex justify-end gap-1.5 pt-1">
                      <button
                        type="button"
                        className="ui-btn ui-btn--sm ui-btn--ghost"
                        onClick={() => setShowAgentConfig(false)}
                      >
                        {t('取消')}
                      </button>
                      <button
                        type="button"
                        className="ui-btn ui-btn--sm ui-btn--primary"
                        onClick={handleSaveAgentConfig}
                      >
                        {t('保存')}
                      </button>
                    </div>
                  </div>
                )}
              </div>
            )}
            <div className="relative">
              {colorButton}
              {colorPalette}
            </div>
            <span className="canvas-group-count">{t('{count} 节点', { count: childCount })}</span>
            {selected && (
              <AnimatedButton
                data-tooltip={t('批量生成')}
                disabled={batchRunning}
                onClick={executeGroupBatch}
                aria-label={imageJobs ? t('批量生成，预计 {count} 次图片作业，已生成的批量图片每个节点执行一次', { count: imageJobs }) : t('批量生成')}
                className="min-w-5 h-5 rounded ml-1 px-1 flex items-center justify-center gap-0.5 whitespace-nowrap transition-colors hover:text-green-300 hover:bg-green-500/15 disabled:opacity-30 disabled:cursor-not-allowed"
              >
                <Icon icon="material-symbols:play-arrow-rounded" width={16} height={16} />
                {imageJobs > 0 && <span className="text-xs">{t('预计 {count} 次图片作业', { count: imageJobs })}</span>}
              </AnimatedButton>
            )}
          </div>
        </div>

        {/* Group visual box — fills the group body area */}
        <div
          className={`canvas-group-node-box${collapseEntering ? ' is-entering' : ''}`}
          onAnimationEnd={handleCollapseAnimationEnd}
          style={{
            backgroundColor: `${color}08`,
            borderColor: `${color}20`,
          }}
        >
          <div className="canvas-group-handle" />

          {/* Resize handle hint — bottom-right corner */}
          <div className="canvas-group-resize-hint" />
        </div>
      </div>

      {/* 两侧连线手柄：左=输入（共享给组内全部节点），右=输出（汇总组内全部节点） */}
      <Handle
        type="source"
        position={Position.Left}
        id="left"
        className="group-conn-handle"
        style={{ background: color, borderColor: `${color}` }}
      />
      <Handle
        type="source"
        position={Position.Right}
        id="right"
        className="group-conn-handle"
        style={{ background: color, borderColor: `${color}` }}
      />
    </>
  );
}

export default memo(GroupNode);
