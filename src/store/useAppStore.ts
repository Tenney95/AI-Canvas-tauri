/**
 * useAppStore — 全局状态聚合入口
 *
 * 通过 Zustand slice 模式将状态按职责拆分，各 slice 独立维护：
 *   store.utils.ts     — 工具函数
 *   store.nodes.ts     — 画布节点 / 边
 *   store.ui.ts        — UI 面板状态
 *   store.toast.ts     — 消息提示
 *   store.history.ts   — 撤销 / 重做
 *   store.config.ts    — API 配置
 *   store.workflows.ts — ComfyUI 工作流
 *   store.presets.ts   — 用户预设
 *   store.skills.ts    — 用户上传 Skill
 *   store.agentPackages.ts — 用户上传的全局智能体目录
 *   store.groups.ts    — 节点分组
 *   store.clipboard.ts — 复制 / 粘贴
 *   store.projects.ts  — 项目管理 / 保存加载
 */
import type { StateCreator } from 'zustand';
import { createOrRefreshHotStore } from './store.hotReload';

import type { NodeSlice } from './store.nodes';
import type { UISlice } from './store.ui';
import type { ToastSlice } from './store.toast';
import type { HistorySlice } from './store.history';
import type { HistoryRecordSlice } from './store.historyRecord';
import type { ConfigSlice } from './store.config';
import type { WorkflowSlice } from './store.workflows';
import type { PresetSlice } from './store.presets';
import type { SkillSlice } from './store.skills';
import type { SubAgentSlice } from './store.subAgents';
import type { GroupSlice } from './store.groups';
import type { ClipboardSlice } from './store.clipboard';
import type { ProjectSlice } from './store.projects';
import type { StyleSlice } from './store.styles';
import type { ChatSlice } from './store.chat';
import type { AgentSlice } from './store.agent';
import type { MemorySlice } from './store.memory';
import type { ToolbarSlice } from './store.toolbar';
import type { DramaAssetsSlice } from './store.dramaAssets';
import type { PluginSlice } from './store.plugins';
import type { AgentPackageSlice } from './store.agentPackages';
import type { AppearanceSlice } from './store.appearance';
import type { AssetSyncSlice } from './store.assetSync';

import { createNodeSlice } from './store.nodes';
import { createUISlice } from './store.ui';
import { createToastSlice } from './store.toast';
import { createHistorySlice } from './store.history';
import { createHistoryRecordSlice } from './store.historyRecord';
import { createConfigSlice } from './store.config';
import { createWorkflowSlice } from './store.workflows';
import { createPresetSlice } from './store.presets';
import { createSkillSlice } from './store.skills';
import { createSubAgentSlice } from './store.subAgents';
import { createGroupSlice } from './store.groups';
import { createClipboardSlice } from './store.clipboard';
import { createProjectSlice } from './store.projects';
import { createStyleSlice } from './store.styles';
import { createChatSlice } from './store.chat';
import { createAgentSlice } from './store.agent';
import { createMemorySlice } from './store.memory';
import { createToolbarSlice } from './store.toolbar';
import { createDramaAssetsSlice } from './store.dramaAssets';
import { createPluginSlice } from './store.plugins';
import { createAgentPackageSlice } from './store.agentPackages';
import { createVideoBatchSlice, type VideoBatchSlice } from './store.videoBatch';
import { createAppearanceSlice } from './store.appearance';
import { createAssetSyncSlice } from './store.assetSync';

// ---- Re-export utilities for backward compatibility ----
export { generateId, computeImageNodeDimensions } from './store.utils';

// ---- Composed AppState type ----
export type AppState = NodeSlice
  & UISlice
  & ToastSlice
  & HistorySlice
  & HistoryRecordSlice
  & ConfigSlice
  & WorkflowSlice
  & PresetSlice
  & SkillSlice
  & SubAgentSlice
  & StyleSlice
  & GroupSlice
  & ClipboardSlice
  & ProjectSlice
  & ChatSlice
  & AgentSlice
  & MemorySlice
  & ToolbarSlice
  & DramaAssetsSlice
  & PluginSlice
  & AgentPackageSlice
  & VideoBatchSlice
  & AppearanceSlice
  & AssetSyncSlice;

const imageMoveFenceByStore = new WeakMap<() => AppState, string>();

export function hasLiveNamedImageMove(get: () => AppState): boolean {
  return imageMoveFenceByStore.has(get);
}

export async function withLiveNamedImageMoveFence<T>(get: () => AppState, projectId: string,
  work: (publish: (update: () => void) => void) => Promise<T>): Promise<T | undefined> {
  const context = get().projectExecutionContext;
  if (imageMoveFenceByStore.has(get) || context?.kind !== 'canvas' || context.projectId !== projectId) return undefined;
  imageMoveFenceByStore.set(get, projectId);
  try { return await work((update) => {
    if (imageMoveFenceByStore.get(get) !== projectId) throw new Error('生成图片移动租约已失效');
    imageMoveFenceByStore.delete(get);
    try { update(); }
    finally { imageMoveFenceByStore.set(get, projectId); }
  }); }
  finally { imageMoveFenceByStore.delete(get); }
}

// ---- Store creation via slice composition ----
const createAppState: StateCreator<AppState> = (set, get, api) => {
  const guardedSet = ((next: AppState | Partial<AppState> | ((state: AppState) => AppState | Partial<AppState>), replace?: boolean) => {
    if (!imageMoveFenceByStore.has(get)) {
      if (replace) return set(next as AppState, true);
      return set(next);
    }
    const before = get();
    const patch = typeof next === 'function' ? next(before) : next;
    const graph = ['nodes', 'edges', 'groups', 'history', 'historyIndex', 'currentProjectId', 'projectExecutionContext'] as const;
    // Do not discard edits silently: a caller attempting a competing graph
    // write must observe failure and may retry after the short relocation.
    if (replace || graph.some((key) => Object.hasOwn(patch, key) && patch[key] !== before[key])) {
      throw new Error('生成图片正在移动，请稍后重试');
    }
    return set(patch);
  }) as typeof set;
  api.setState = guardedSet;
  const a = [guardedSet, get, api] as const;
  return {
  ...createNodeSlice(...a),
  ...createUISlice(...a),
  ...createToastSlice(...a),
  ...createHistorySlice(...a),
  ...createHistoryRecordSlice(...a),
  ...createConfigSlice(...a),
  ...createWorkflowSlice(...a),
  ...createPresetSlice(...a),
  ...createSkillSlice(...a),
  ...createSubAgentSlice(...a),
  ...createStyleSlice(...a),
  ...createGroupSlice(...a),
  ...createClipboardSlice(...a),
  ...createProjectSlice(...a),
  ...createChatSlice(...a),
  ...createAgentSlice(...a),
  ...createMemorySlice(...a),
  ...createToolbarSlice(...a),
  ...createDramaAssetsSlice(...a),
  ...createPluginSlice(...a),
  ...createAgentPackageSlice(...a),
  ...createVideoBatchSlice(...a),
  ...createAppearanceSlice(...a),
  ...createAssetSyncSlice(...a),
  };
};

// 仅开发热更新时恢复内存 Store；生产构建与独立窗口仍各自创建正常实例。
export const useAppStore = createOrRefreshHotStore(createAppState,
  import.meta.hot?.data);
