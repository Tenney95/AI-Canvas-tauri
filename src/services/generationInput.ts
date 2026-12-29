/** 单节点与批量调度共用模型、工作流及空提示词准入规则。 */
import type { BaseNodeData } from '../types';
import type { AppState } from '../store/useAppStore';
import { getProjectModelKind, parseProjectModelRef } from './projectSettingsService';
import { isCloudWorkflow } from './workflowExecutionService';
import { findMediaModelOption } from './ai/modelCatalog';
import { getProviderPolicy, resolveProviderCatalogId } from './ai/providerPolicies';
import { enabledRelayLayer, relayLayerMode } from './ai/imageLayerModels';

/** 连续编辑可能还未提交历史，回填前需额外核对文本和本轮输入。 */
export function matchesTextGenerationTarget(source: BaseNodeData | undefined, current: BaseNodeData) {
  return !!source && current.type === source.type && current.role === source.role
    && current.output === source.output && current.prompt === source.prompt
    && current.model === source.model && current.provider === source.provider && current.workflowId === source.workflowId;
}

/** 只检查已有媒体选择，不以节点菜单隐藏状态代替用户的勾选清单。 */
export function mediaSelectionIssue(
  kind: 'image' | 'video' | 'audio',
  model: string,
  provider: string,
  config: AppState['config'],
): string | undefined {
  const invalid = '模型配置已变化，请重新选择';
  if (provider === 'general') {
    const id = model.replace(/^general\//, '');
    const entry = config.generalModels?.find((item) => item.id === id);
    if (!entry) {
      // 同步勾选清单时会直接移除取消勾选的通用模型。旧连接没有清单，仍由原提交入口处理。
      return Object.values(config.providers).some((connection) =>
        connection.selectedModels !== undefined && getProviderPolicy(connection.catalogId).syncGeneralModels)
        ? invalid : undefined;
    }
    if (entry.category !== kind) return invalid;
    const choices = config.providers[entry.providerConfigId]?.selectedModels;
    return choices && !choices.some((item) => item.id === entry.modelId && item.category === kind)
      ? invalid : undefined;
  }

  const connectionId = provider === 'runninghub' ? 'runninghub-model' : provider;
  const connection = config.providers[connectionId];
  if (!connection?.selectedModels) return undefined;
  const raw = model.startsWith(`${provider}/`) ? model.slice(provider.length + 1) : model;
  // 分层作业使用内部标识，用户勾选的是同一连接下的基础图片型号。
  const relay = kind === 'image' ? relayLayerMode(raw) : undefined;
  if (relay) return enabledRelayLayer(relay, resolveProviderCatalogId(connectionId, connection), connection) ? undefined : invalid;
  const exact = connection.selectedModels.find((item) => item.id === raw || item.id === `${provider}/${raw}`);
  if (exact) return exact.categoryManual && exact.category !== kind ? invalid : undefined;

  // 仅在原始标识未命中时查内置目录，保留其别名、旧版型号和自动分类规则。
  const match = findMediaModelOption(`${provider}/${raw}`, [], {
    providers: { [connectionId]: { ...connection, visibleModelCategories: undefined } },
  });
  return match?.mediaKind === kind ? undefined : invalid;
}

export function resolveGenerationSelection(
  data: BaseNodeData,
  state: Pick<AppState, 'currentProjectId' | 'projects' | 'workflows' | 'config'>,
  prompt = data.prompt ?? '',
) {
  const settings = state.projects.find((project) => project.id === state.currentProjectId)?.settings;
  const kind = getProjectModelKind(data.type);
  const defaults = parseProjectModelRef(kind ? settings?.defaultModels?.[kind] : undefined);
  const selected = parseProjectModelRef(data.model);
  const model = data.model || defaults?.model;
  const provider = data.model ? data.provider || selected?.provider : defaults?.provider || data.provider;
  const workflowId = data.workflowId || (!data.model ? defaults?.workflowId : undefined);
  const cloudWorkflow = isCloudWorkflow(state.workflows.find((item) => item.id === workflowId));
  const error = (data.model === '' && !data.workflowId) || !model || !provider ? '未选择模型'
    : !prompt.trim() && !cloudWorkflow && provider !== 'runninghub' ? '提示词为空'
      : !workflowId && kind && kind !== 'text' ? mediaSelectionIssue(kind, model, provider, state.config) : undefined;
  return { model, provider, workflowId, cloudWorkflow, settings, error };
}
