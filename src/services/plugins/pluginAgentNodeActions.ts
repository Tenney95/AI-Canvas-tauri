import { invoke, isTauri } from '@tauri-apps/api/core';
import { useAppStore } from '../../store/useAppStore';
import type { NodeType } from '../../types';
import type {
  InstalledPlugin, PluginAgentNodeAction, PluginDialogFieldType, PluginNodeToolManifest, PluginRegistrationStatus,
} from '../../types/plugin';
import { getGenerationNodeType } from '../../utils/nodeGeneration';
import { sanitizeDomainText } from '../chat/subAgentMaterials';
import { captureLegacyCanvasContext, isProjectExpectedContextCurrent } from '../projectExecutionContext';
import { resolvePluginDependencies } from './pluginDependencyService';
import { assertPluginCompatibility } from './pluginHost';
import { parsePluginManifest } from './pluginManifest';
import { normalizePluginToolParameters } from './pluginRuntimeContract';

const digest = /^[a-f0-9]{64}$/u;
export const MAX_PLUGIN_ACTIONS_PER_PAGE = 8;
const plainFields = new Set<string>(['text', 'textarea', 'boolean', 'number', 'select']);
const reserved = new Set(['constructor', 'prototype', '__proto__']);
type Parameters = Record<string, string | number | boolean>;
export type PluginAgentNodeActionInput = Pick<PluginAgentNodeAction,
  'nodeId' | 'pluginId' | 'toolId' | 'sourceDigest' | 'revisionDigest' | 'dependencyFingerprint'>
  & { parameters?: Record<string, unknown> };

function publicText(text: string): string {
  return sanitizeDomainText(text).replace(/\b(?:https?|file|asset|blob|data):[^\s<>"']+/giu, '[已隐藏地址]');
}

export function isAssistantPluginNodeTool(plugin: InstalledPlugin, tool: PluginNodeToolManifest, nodeType: NodeType): boolean {
  const manifest = plugin.manifest;
  if (!plugin.enabled || manifest.id !== plugin.id || manifest.runtime !== 'javascript' || manifest.entry !== 'main.js'
    || publicText(plugin.id) !== plugin.id || publicText(tool.id) !== tool.id
    || !manifest.permissions.includes('node.write') || manifest.permissions.some((permission) => permission !== 'node.read' && permission !== 'node.write')
    || manifest.ui || manifest.network || manifest.resources?.length || !tool.nodeTypes.includes(nodeType)
    || tool.output.mode !== 'update-current' || !tool.output.fields.length || tool.output.generateVideos || tool.resourceAccess
    || tool.pythonExecution || tool.dialog?.ui || tool.dialog?.presentation === 'window') return false;
  if (nodeType === 'ai-shotlist' && tool.output.fields.includes('shotlistRows')
    || getGenerationNodeType(nodeType) === 'ai-video' && tool.output.fields.includes('status') && tool.output.fields.includes('videoUrl')) return false;
  return (tool.dialog?.fields ?? []).every((field) => !reserved.has(field.id) && plainFields.has(field.type)
    && (!/password|secret|token|credential|api.?key|密钥|令牌|密码/iu.test(`${field.id} ${field.label}`)
      || field.defaultValue === undefined && !field.options?.length)
    && (typeof field.defaultValue !== 'string' || publicText(field.defaultValue) === field.defaultValue)
    && (field.options ?? []).every((option) => publicText(option.value) === option.value));
}

function currentTarget(projectId: string, nodeId: string) {
  const state = useAppStore.getState();
  const canvas = captureLegacyCanvasContext(state);
  const node = state.nodes.find((item) => item.id === nodeId);
  if (!canvas || canvas.canvasId !== projectId || !node || publicText(nodeId) !== nodeId || /^(?:[/\\]|[a-z]:[/\\])/iu.test(nodeId)) {
    throw new Error('当前画布没有可公开引用的指定节点');
  }
  return { canvas, node, state };
}

function installedIdentity(plugin: InstalledPlugin, plugins: readonly InstalledPlugin[]) {
  if (!plugin.enabled || !plugin.sourceDigest || !digest.test(plugin.sourceDigest) || !plugin.revisionDigest || !digest.test(plugin.revisionDigest)) {
    throw new Error('插件未启用或缺少活动版本，请重新查询');
  }
  const manifestJson = JSON.stringify(plugin.manifest);
  // 核对表单、输出字段和默认值，仍把安装时的原清单交给原生验证。
  const manifest = parsePluginManifest(manifestJson);
  assertPluginCompatibility(manifest);
  const dependencies = resolvePluginDependencies(plugins, plugin.id);
  if (!dependencies.ready) throw new Error('插件依赖已变化，请重新查询');
  return { manifestJson, fingerprint: dependencies.fingerprint, sourceDigest: plugin.sourceDigest, revisionDigest: plugin.revisionDigest };
}

async function nativeIdentity(pluginId: string, identity: ReturnType<typeof installedIdentity>) {
  if (!isTauri()) throw new Error('核验插件动作需要 Tauri 桌面端');
  let status: PluginRegistrationStatus;
  try { status = await invoke<PluginRegistrationStatus>('get_plugin_registration_status', { pluginId, manifestJson: identity.manifestJson }); }
  catch (error) { throw new Error('未能核实插件活动版本', { cause: error }); }
  if (status?.pluginId !== pluginId || status.exists !== true || status.enabled !== true || status.runtime !== 'javascript'
    || status.healthCode !== 'ready' || status.snapshotVerified !== true || status.manifestVerified !== true
    || status.activeSourceDigest !== identity.sourceDigest || status.activeRevisionDigest !== identity.revisionDigest
    || !status.dependencyFingerprint || !digest.test(status.dependencyFingerprint) || !Array.isArray(status.declaredToolIds)) {
    throw new Error('插件清单、依赖或活动版本未通过原生核验，请重新查询');
  }
  return { dependencyFingerprint: status.dependencyFingerprint, declaredToolIds: status.declaredToolIds };
}

function describeAction(plugin: InstalledPlugin, tool: PluginNodeToolManifest, nodeId: string, nodeType: NodeType,
  identity: ReturnType<typeof installedIdentity>, dependencyFingerprint: string): PluginAgentNodeAction {
  return { nodeId, nodeType, pluginId: plugin.id, pluginName: publicText(plugin.manifest.name), toolId: tool.id, title: publicText(tool.title),
    sourceDigest: identity.sourceDigest, revisionDigest: identity.revisionDigest, dependencyFingerprint,
    inputFields: [...tool.inputFields], outputFields: [...tool.output.fields],
    fields: (tool.dialog?.fields ?? []).map((field) => ({ id: field.id, type: field.type as PluginDialogFieldType,
      label: publicText(field.label), required: field.required === true,
      ...(field.description ? { description: publicText(field.description) } : {}),
      ...(field.defaultValue !== undefined ? { defaultValue: field.defaultValue } : {}),
      ...(field.options ? { options: field.options.map((option) => ({ value: option.value, label: publicText(option.label) })) } : {}),
    })) };
}

export async function listPluginAgentNodeActions({ projectId, nodeId, offset = 0, limit = 4, signal, assertAuthorized }: {
  projectId: string; nodeId: string; offset?: number; limit?: number; signal?: AbortSignal; assertAuthorized?: () => void;
}) {
  if (!Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(limit) || limit < 1 || limit > MAX_PLUGIN_ACTIONS_PER_PAGE) {
    throw new Error('插件动作分页参数无效');
  }
  if (!isTauri()) throw new Error('核验插件动作需要 Tauri 桌面端');
  const { node, canvas, state } = currentTarget(projectId, nodeId);
  const check = () => {
    signal?.throwIfAborted();
    assertAuthorized?.();
    const live = useAppStore.getState();
    if (!isProjectExpectedContextCurrent(canvas, live, { checkCanvasRevision: false })
      || live.installedPlugins !== state.installedPlugins || live.nodes.find((item) => item.id === nodeId)?.data !== node.data) {
      throw new Error('节点或插件列表已变化，请重新查询');
    }
  };
  check();
  const candidates = state.installedPlugins.flatMap((plugin) => {
    try {
      return plugin.manifest.contributes.nodeTools.filter((tool) => isAssistantPluginNodeTool(plugin, tool, node.data.type)).map((tool) => ({ plugin, tool }));
    } catch { return []; }
  });
  const pageCandidates = candidates.slice(offset, offset + limit);
  const actions: PluginAgentNodeAction[] = [];
  for (const plugin of new Set(pageCandidates.map((candidate) => candidate.plugin))) {
    try {
      const identity = installedIdentity(plugin, state.installedPlugins);
      const native = await nativeIdentity(plugin.id, identity);
      if (!plugin.enabled || plugin.sourceDigest !== identity.sourceDigest || plugin.revisionDigest !== identity.revisionDigest
        || JSON.stringify(plugin.manifest) !== identity.manifestJson) throw new Error('插件清单已变化');
      for (const candidate of pageCandidates) {
        if (candidate.plugin === plugin && native.declaredToolIds.includes(candidate.tool.id)) {
          actions.push(describeAction(plugin, candidate.tool, nodeId, node.data.type, identity, native.dependencyFingerprint));
        }
      }
    } catch { /* 不可核验的安装记录没有可执行动作。 */ }
    check();
  }
  check();
  // 游标按候选数推进，整页核验失败也能继续。单页最多八份 64 KiB 清单，完整结果可经 agent_result_read 续读。
  const nextOffset = offset + pageCandidates.length;
  return { candidateCount: candidates.length, nextOffset, hasMore: nextOffset < candidates.length, actions };
}

function resolveParameters(fields: PluginAgentNodeAction['fields'], supplied: PluginAgentNodeActionInput['parameters']): Parameters {
  const input = supplied === undefined ? {} : supplied;
  if (!input || typeof input !== 'object' || ![Object.prototype, null].includes(Object.getPrototypeOf(input))
    || Object.keys(input).some((key) => !fields.some((field) => field.id === key))) throw new Error('插件表单包含未声明的参数');
  const parameters: Parameters = {};
  for (const field of fields) {
    const value = Object.hasOwn(input, field.id) ? input[field.id] : field.defaultValue ?? (field.type === 'boolean' ? false : undefined);
    if (value === undefined || value === '' && !field.required && (field.type === 'text' || field.type === 'textarea' || field.type === 'select')) {
      if (field.required) throw new Error(`请填写插件参数 ${field.id}`);
      continue;
    }
    const valid = field.type === 'number' ? typeof value === 'number' && Number.isFinite(value)
      : field.type === 'boolean' ? typeof value === 'boolean' && (!field.required || value === true)
      : typeof value === 'string' && (!field.required || !!value.trim())
        && (field.type !== 'select' || field.options?.some((option) => option.value === value));
    if (!valid) throw new Error(`插件参数 ${field.id} 与表单类型、必填项或可选值不符`);
    parameters[field.id] = value as string | number | boolean;
  }
  normalizePluginToolParameters(parameters);
  return parameters;
}

export function preparePluginAgentNodeAction(projectId: string, input: PluginAgentNodeActionInput) {
  if (!isTauri() || !digest.test(input.dependencyFingerprint)) throw new Error('请先查询当前节点可用的原生插件动作');
  const { state, node, canvas } = currentTarget(projectId, input.nodeId);
  const plugin = state.installedPlugins.find((item) => item.id === input.pluginId);
  const tool = plugin?.manifest.contributes.nodeTools.find((item) => item.id === input.toolId);
  if (!plugin || !tool || !isAssistantPluginNodeTool(plugin, tool, node.data.type)) throw new Error('此插件动作不可用于当前节点');
  const identity = installedIdentity(plugin, state.installedPlugins);
  if (identity.sourceDigest !== input.sourceDigest || identity.revisionDigest !== input.revisionDigest) throw new Error('插件版本已变化，请重新查询');
  const action = Object.freeze(describeAction(plugin, tool, node.id, node.data.type, identity, input.dependencyFingerprint));
  const parameters = Object.freeze(resolveParameters(action.fields, input.parameters));
  const declaredFields = [...new Set([...tool.inputFields, ...tool.output.fields])];
  const nodeValues = () => JSON.stringify(declaredFields.map((key) => node.data[key]));
  const originalValues = nodeValues();
  const assertCurrent = () => {
    const live = useAppStore.getState();
    const installed = live.installedPlugins.find((item) => item.id === plugin.id);
    const dependencies = resolvePluginDependencies(live.installedPlugins, plugin.id);
    if (!isProjectExpectedContextCurrent(canvas, live) || live.nodes.find((item) => item.id === node.id)?.data !== node.data || nodeValues() !== originalValues
      || !installed?.enabled || installed.sourceDigest !== identity.sourceDigest || installed.revisionDigest !== identity.revisionDigest
      || JSON.stringify(installed.manifest) !== identity.manifestJson || !dependencies.ready || dependencies.fingerprint !== identity.fingerprint) {
      throw new Error('原画布、节点、插件或依赖已变化，请重新提出本次操作');
    }
  };
  const verifyManifest = async () => {
    assertCurrent();
    const native = await nativeIdentity(plugin.id, identity);
    assertCurrent();
    if (native.dependencyFingerprint !== action.dependencyFingerprint || !native.declaredToolIds.includes(tool.id)) {
      throw new Error('原生插件动作或依赖已变化，请重新查询');
    }
  };
  return Object.freeze({ action, parameters, assertCurrent, verifyManifest, projectId, fingerprint: identity.fingerprint });
}

export type PreparedPluginAgentNodeAction = ReturnType<typeof preparePluginAgentNodeAction>;

export async function executePreparedPluginAgentNodeAction(prepared: PreparedPluginAgentNodeAction, signal: AbortSignal, assertAuthorized: () => void) {
  const { executeAssistantPluginNodeAction } = await import('./pluginRuntime');
  const { nodeId, pluginId, toolId, sourceDigest, revisionDigest } = prepared.action;
  return executeAssistantPluginNodeAction({ projectId: prepared.projectId, nodeId, pluginId, toolId, sourceDigest, revisionDigest,
    dependencyFingerprint: prepared.fingerprint, parameters: prepared.parameters, signal, verifyManifest: prepared.verifyManifest,
    assertAuthorized: () => { signal.throwIfAborted(); prepared.assertCurrent(); assertAuthorized(); } });
}
