/**
 * presetAction.ts — 快捷指令/预设按钮的查找与点击处理
 */
import type { NodeType, UserPreset, BaseNodeData, GeneralModelCategory, ImagePostProcess } from '../../../../types';
import { CATEGORY_TO_NODE_TYPES } from '../../../../types';
import { t } from '../../../../i18n';
import type { Node, Edge } from '@xyflow/react';
import { getSlashCommands, fillTemplate } from '../slashCommands';
import { generateId, useAppStore } from '../../../../store/useAppStore';
import { derivedNodePlacement } from '../../../../store/store.utils';
import { defaultModelGroups, getConfiguredModelGroups, isProviderCategoryVisible } from '../../../../services/ai/modelCatalog';
import { getModelPreferenceType, readNodeModelPreference } from '../../../../services/modelPreferenceService';
import { isCodexTextRef } from '../../../../services/ai/codexTextModel';
import { CODEX_EXTERNAL_PROVIDER_ID } from '../../../../types/externalAgent';
import { getGenerationNodeType } from '../../../../utils/nodeGeneration';
import { executeGenerationWithImagePromptChoice as executeGeneration } from '../../../../services/imagePromptOverflowService';
import { requestPresetSequence } from '../../../../services/presetSequenceService';
import { presetCloudWorkflowId } from '../../../../services/workflowExecutionService';

/** 已绑定节点优先。项目指定的 Codex 不写入本机普通模型偏好。 */
export function resolveEffectiveModel(nodeType: string, nodeData?: BaseNodeData): { model: string; provider: string } | null {
  nodeType = getGenerationNodeType(nodeType as NodeType);
  // 1) 节点数据
  if (nodeData?.model && nodeData?.provider) {
    return { model: nodeData.model, provider: nodeData.provider };
  }
  const store = useAppStore.getState();
  if (nodeType === 'ai-text' || nodeType === 'ai-shotlist') {
    const model = nodeData?.model || store.projects?.find((item) => item.id === store.currentProjectId)?.settings?.defaultModels?.text;
    if (model && isCodexTextRef(model)) return { model, provider: CODEX_EXTERNAL_PROVIDER_ID };
  }
  // 2) 只按完整引用恢复通用模型，同名型号可能来自不同连接。
  const generalModels = store.config?.generalModels || [];
  const preferred = readNodeModelPreference(nodeType as NodeType);
  const preferenceType = getModelPreferenceType(nodeType as NodeType);
  if (preferred?.provider === 'general') {
    const choice = generalModels.find((gm) => `general/${gm.id}` === preferred.model);
    if (choice && CATEGORY_TO_NODE_TYPES[choice.category]?.includes(preferenceType)
      && isProviderCategoryVisible(store.config, choice.providerConfigId, choice.category)) {
      return preferred;
    }
  } else if (preferred) {
    for (const group of defaultModelGroups) {
      const m = group.models.find((m) => m.value === preferred.model && m.nodeTypes.includes(nodeType as NodeType));
      if (m) return { model: m.value, provider: m.provider };
    }
    // 拉取目录后新增的型号只存在于当前节点可选项中。
    const configured = getConfiguredModelGroups(store.config, preferenceType);
    if (configured.some((group) => group.models.some((m) => m.value === preferred.model && m.provider === preferred.provider))) {
      return preferred;
    }
  }
  // 3) config generalModels
  const matched = generalModels.find((gm) =>
    CATEGORY_TO_NODE_TYPES[gm.category as GeneralModelCategory]?.includes(nodeType as NodeType),
  );
  // 通用模型统一用 general/<id> 引用，provider 固定 general；给 modelId + category 会解析不到连接
  if (matched) return { model: `general/${matched.id}`, provider: 'general' };
  return null;
}

export interface ResolvedPreset {
  label: string;
  icon: string;
  filledPrompt: string;
  shouldTrigger: boolean;
  postProcess?: ImagePostProcess;
  override?: {
    model?: string;
    provider?: string;
    imageSize?: string;
    aspectRatio?: string;
  };
}

/**
 * 根据 key 返回快捷指令/预设的显示信息（标签 + 图标），不做 prompt 填充
 */
export function resolvePresetDef(
  key: string,
  nodeType: NodeType,
  userPresets: UserPreset[],
): { label: string; icon: string } | null {
  const commands = getSlashCommands(nodeType);
  const walk = (items: typeof commands): { id: string; title: string; icon: string } | null => {
    for (const item of items) {
      if (item.id === key) return { id: item.id, title: item.title, icon: item.icon };
      if (item.children) {
        const found = walk(item.children);
        if (found) return found;
      }
    }
    return null;
  };
  const builtin = walk(commands);
  if (builtin) return { label: t(builtin.title), icon: builtin.icon };

  const preset = userPresets.find((p) => p.id === key && p.nodeType === nodeType);
  if (preset) return { label: preset.name, icon: preset.icon || 'mdi:star' };

  return null;
}

/**
 * 根据 key 查找内置快捷指令或用户预设，返回填充后的 prompt
 */
export function resolvePresetAction(
  key: string,
  nodeType: NodeType,
  currentPrompt: string,
  userPresets: UserPreset[],
): ResolvedPreset | null {
  const commands = getSlashCommands(nodeType);
  const allFlat: { id: string; title: string; icon: string; promptTemplate: string; imageSize?: string; aspectRatio?: string; postProcess?: ImagePostProcess }[] = [];
  const walk = (items: typeof commands) => {
    for (const item of items) {
      if (item.promptTemplate) {
        allFlat.push(item as typeof allFlat[number]);
      }
      if (item.children) walk(item.children);
    }
  };
  walk(commands);
  const builtin = allFlat.find((c) => c.id === key);
  if (builtin) {
    return {
      label: builtin.title,
      icon: builtin.icon,
      filledPrompt: fillTemplate(builtin.promptTemplate!, currentPrompt),
      shouldTrigger: true,
      postProcess: builtin.postProcess,
      override: builtin.imageSize || builtin.aspectRatio ? {
        imageSize: builtin.imageSize,
        aspectRatio: builtin.aspectRatio,
      } : undefined,
    };
  }

  const preset = userPresets.find((p) => p.id === key && p.nodeType === nodeType);
  if (preset) {
    const filled = fillTemplate(preset.promptTemplate, currentPrompt);
    return {
      label: preset.name,
      icon: preset.icon || 'mdi:star',
      filledPrompt: preset.triggerMode === 'direct' ? filled : (currentPrompt ? `${currentPrompt}\n${filled}` : filled),
      shouldTrigger: preset.triggerMode === 'direct',
      override: {
        model: preset.model,
        provider: preset.provider,
        imageSize: preset.imageSize,
        aspectRatio: preset.aspectRatio,
      },
    };
  }

  return null;
}

// ── 默认尺寸 ──
const DEFAULT_DIMENSIONS: Record<string, { width: number; height: number }> = {
  'ai-image':    { width: 280, height: 158 },
  'ai-video':    { width: 280, height: 160 },
  'ai-text':     { width: 280, height: 160 },
  'ai-audio':    { width: 260, height: 140 },
  'ai-panorama': { width: 280, height: 158 },
};

/** 根据 aspectRatio 计算节点尺寸（与 AINodeDialog onChangeAspectRatio 一致） */
function computeDimensionsFromAspectRatio(
  aspectRatio: string | undefined,
  nodeType: string,
): { nodeWidth: number; nodeHeight: number } {
  const fallback = DEFAULT_DIMENSIONS[nodeType] ?? { width: 280, height: 158 };
  if (!aspectRatio) return { nodeWidth: fallback.width, nodeHeight: fallback.height };

  const parts = aspectRatio.split(':');
  if (parts.length !== 2) return { nodeWidth: fallback.width, nodeHeight: fallback.height };
  const w = Number(parts[0]);
  const h = Number(parts[1]);
  if (!w || !h) return { nodeWidth: fallback.width, nodeHeight: fallback.height };

  const maxDimension = 280;
  if (w >= h) {
    return { nodeWidth: maxDimension, nodeHeight: Math.max(120, Math.round(maxDimension * (h / w))) };
  }
  return { nodeHeight: maxDimension, nodeWidth: Math.max(160, Math.round(maxDimension * (w / h))) };
}

/**
 * 为快捷指令创建新节点 + 连线（用于 Toolbar 触发生成到新节点）
 * - role 固定为 generator（不继承 source 角色）
 * - prompt 中注入 @{sourceId:label} 引用源节点
 * - 返回 { node, edge }，调用方用 addNodeWithEdge 一次性加入
 */
export function createPresetNode(
  sourceNode: { id: string; position: { x: number; y: number }; parentId?: string; data: BaseNodeData },
  resolved: ResolvedPreset,
): { node: Node<BaseNodeData>; edge: Edge } {
  const nodeType = getGenerationNodeType(sourceNode.data.type);
  const { nodeWidth, nodeHeight } = computeDimensionsFromAspectRatio(resolved.override?.aspectRatio, nodeType);

  const sourceLabel = sourceNode.data.label || sourceNode.data.fileName || sourceNode.id;
  const mentionRef = `@{${sourceNode.id}:${sourceLabel}}`;
  const promptWithMention = `${mentionRef}\n${resolved.filledPrompt}`;

  const newNodeId = generateId();

  const effectiveModel = resolveEffectiveModel(nodeType, sourceNode.data);

  const provider = resolved.override?.provider || effectiveModel?.provider || sourceNode.data.provider;
  const model = resolved.override?.model || effectiveModel?.model || sourceNode.data.model;
  const workflowId = provider === 'comfyui' ? sourceNode.data.workflowId
    : model === sourceNode.data.model && provider === sourceNode.data.provider
      ? presetCloudWorkflowId(nodeType, sourceNode.data, useAppStore.getState().workflows)
      : undefined;

  // 不 spread sourceNode.data — 不继承 role / output / 媒体文件等
  const newData: BaseNodeData = {
    type: nodeType as NodeType,
    label: resolved.label,
    prompt: promptWithMention,
    role: 'generator',
    status: 'idle',
    model,
    provider,
    // 只复制执行标识。旧 workflowInputs 会覆盖新步骤的参考素材和提示词。
    ...(workflowId ? { workflowId } : {}),
    imageSize: resolved.override?.imageSize ?? sourceNode.data.imageSize,
    aspectRatio: resolved.override?.aspectRatio ?? sourceNode.data.aspectRatio,
    nodeWidth,
    nodeHeight,
  };

  const node: Node<BaseNodeData> = {
    id: newNodeId,
    type: nodeType,
    ...derivedNodePlacement(sourceNode, 60),
    data: newData,
  };

  const edge: Edge = {
    id: generateId(),
    source: sourceNode.id,
    target: newNodeId,
    sourceHandle: 'right',
    targetHandle: 'left',
  };

  return { node, edge };
}

/** 音视频工具栏共用的预设执行入口；点击时读取最新状态，保留源节点引用。 */
export function executeToolbarPreset(key: string, nodeType: NodeType, nodeId: string): void {
  const state = useAppStore.getState();
  const sourceNode = state.nodes.find((node) => node.id === nodeId);
  if (!sourceNode) return;
  if (requestPresetSequence(key, nodeType, nodeId, state.userPresets)) return;

  const resolved = resolvePresetAction(key, nodeType, sourceNode.data.prompt ?? '', state.userPresets);
  if (!resolved) return;
  const { node, edge } = createPresetNode(sourceNode, resolved);
  state.addNodeWithEdge(node, edge);
  void executeGeneration(node.id, node.data.prompt, resolved.postProcess, node.data);
}
