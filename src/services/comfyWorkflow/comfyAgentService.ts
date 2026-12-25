/**
 * 内部助手使用的 ComfyUI 动态工作流边界。
 *
 * 只从 ComfyUI API 发现模型和节点；助手生成的工作流必须先按当前实例的
 * /object_info 完整校验，换取绑定服务器和执行上下文的短期 validationId。
 */
import { generateId, useAppStore } from '../../store/useAppStore';
import type { WorkflowCategory, WorkflowDefinition, WorkflowIONodeType } from '../../types';
import type { CanvasContext } from '../../types/project';
import type {
  MediaDeliveryMode,
  MediaGenerationResult,
  MediaKind,
} from '../../types/media';
import { isTauriEnv } from '../fileService';
import type { MediaTaskReceipt } from '../../types/aiTypes';
import { persistMediaResult } from '../ai/mediaResultPersistence';
import { sameMediaReceipt } from '../ai/mediaTaskReceipt';
import { getPendingTasksForProject, pauseMediaTask, removeFailedMediaTask, savePendingTask, updatePendingTask } from '../ai/polling/pendingTaskLedger';
import { comfyFetch, pollComfyHistory } from './comfyPolling';
import { maybeAutoReleaseComfyMemory } from './comfyMemory';
import { COMFY_AUDIO_OUTPUT_KINDS, resolveComfyOutputUrl, type ComfyOutputKind } from './comfyOutputs';
import { cancelComfyPrompt, promptComfyUIWorkflow } from './comfyWorkflowService';
import { extractComfyUIIONodes, sanitizeWorkflowFileName } from '../comfyUIWindowService';
import { assertComfyResponse } from './comfyQuery';
import { listConfiguredComfyServers, resolveComfyServerSelection, type ComfyServerSelection } from './comfyServers';
import { assertProjectExpectedContextCurrent, isProjectExpectedContextCurrent } from '../projectExecutionContext';

type ComfyWorkflow = Record<string, ComfyWorkflowNode>;

interface ComfyWorkflowNode {
  class_type: string;
  inputs: Record<string, unknown>;
  _meta?: unknown;
}

interface ComfyNodeInfo {
  input?: {
    required?: Record<string, unknown>;
    optional?: Record<string, unknown>;
    hidden?: Record<string, unknown>;
  };
  output?: unknown[];
  output_name?: unknown[];
  output_node?: boolean;
  display_name?: string;
  description?: string;
  category?: string;
  python_module?: string;
}

type ComfyObjectInfo = Record<string, ComfyNodeInfo>;

export interface ComfyDiscoveryOptions {
  resource: 'servers' | 'models' | 'nodes';
  serverId?: string;
  query?: string;
  nodeClasses?: string[];
  limit?: number;
}

export interface ComfyWorkflowValidationSummary extends ComfyServerSelection {
  validationId: string;
  kind: MediaKind;
  nodeCount: number;
  outputNodeCount: number;
  nodeClasses: string[];
  customNodeClasses: string[];
  modelNames: string[];
  expiresAt: number;
}

export interface ComfyMcpScope {
  sessionId: string;
  canvas: CanvasContext;
}

interface ComfyWorkflowOwner {
  taskId: string;
  projectId: string;
  mcp?: ComfyMcpScope;
}

interface ValidatedWorkflowEntry extends ComfyWorkflowValidationSummary, ComfyWorkflowOwner {
  baseUrl: string;
  kind: MediaKind;
  workflow: ComfyWorkflow;
}

export interface ComfyWorkflowSaveOfferSummary extends ComfyServerSelection {
  saveOfferId: string;
  suggestedName: string;
  kind: MediaKind;
  modelNames: string[];
  expiresAt: number;
}

interface ComfyWorkflowSaveOfferEntry extends ComfyWorkflowSaveOfferSummary {
  projectId: string;
  conversationId: string;
  baseUrl: string;
  workflow: ComfyWorkflow;
}

export interface ComfyDynamicExecutionResult {
  artifact: MediaGenerationResult;
  saveOffer: ComfyWorkflowSaveOfferSummary;
}

const API_CACHE_TTL = 30_000;
const VALIDATION_TTL = 10 * 60_000;
const SAVE_OFFER_TTL = 60 * 60_000;
const MAX_WORKFLOW_BYTES = 512_000;
const MAX_WORKFLOW_NODES = 400;
const MAX_DISCOVERY_ITEMS = 200;
const MAX_COMBO_PREVIEW = 100;

interface ApiCacheEntry<T> { fetchedAt: number; value: Promise<T> }
const objectInfoCache = new Map<string, ApiCacheEntry<ComfyObjectInfo>>();
const modelCatalogCache = new Map<string, ApiCacheEntry<Record<string, string[]>>>();
const validatedWorkflows = new Map<string, ValidatedWorkflowEntry>();
const workflowSaveOffers = new Map<string, ComfyWorkflowSaveOfferEntry>();

function isServerSelectionCurrent(target: ComfyServerSelection & { baseUrl: string }): boolean {
  try {
    return resolveComfyServerSelection(target.serverId).baseUrl === target.baseUrl;
  } catch {
    return false;
  }
}

function assertServerSelectionCurrent(target: ComfyServerSelection & { baseUrl: string }): void {
  if (!isServerSelectionCurrent(target)) {
    throw new Error('ComfyUI 服务器已删除或地址已变化，请重新选择服务器并校验工作流');
  }
}

function cachedApiRequest<T>(cache: Map<string, ApiCacheEntry<T>>, baseUrl: string, read: () => Promise<T>): Promise<T> {
  const now = Date.now();
  for (const [key, entry] of cache) {
    if (now - entry.fetchedAt >= API_CACHE_TTL) cache.delete(key);
  }
  const existing = cache.get(baseUrl);
  if (existing) return existing.value;
  // 少量地址缓存，避免长期切换服务器保留无限量节点清单。
  if (cache.size >= 16) cache.delete(cache.keys().next().value!);
  const value = read().catch((error: unknown) => {
    if (cache.get(baseUrl)?.value === value) cache.delete(baseUrl);
    throw error;
  });
  cache.set(baseUrl, { fetchedAt: now, value });
  return value;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

async function readJson(response: Response, action: string): Promise<unknown> {
  await assertComfyResponse(response, action);
  return response.json();
}

async function getObjectInfo(baseUrl: string): Promise<ComfyObjectInfo> {
  return cachedApiRequest(objectInfoCache, baseUrl, async () => {
    const payload = await readJson(
      await comfyFetch(`${baseUrl}/object_info`),
      '读取 ComfyUI 节点清单',
    );
    if (!isRecord(payload)) throw new Error('ComfyUI 节点清单格式无效');
    return payload as ComfyObjectInfo;
  });
}

function inferModelsFromObjectInfo(info: ComfyObjectInfo): Record<string, string[]> {
  const result: Record<string, Set<string>> = {};
  for (const node of Object.values(info)) {
    const groups = [node.input?.required, node.input?.optional];
    for (const group of groups) {
      for (const [inputName, declaration] of Object.entries(group ?? {})) {
        if (!/(model|ckpt|checkpoint|unet|vae|lora|clip|controlnet|upscale)/i.test(inputName)) continue;
        if (!Array.isArray(declaration) || !Array.isArray(declaration[0])) continue;
        const folder = inputName.replace(/_name$/i, '').toLowerCase();
        const target = result[folder] ??= new Set<string>();
        for (const value of declaration[0]) {
          if (typeof value === 'string' && value.trim()) target.add(value);
        }
      }
    }
  }
  return Object.fromEntries(
    Object.entries(result).map(([folder, values]) => [folder, [...values].sort()]),
  );
}

async function getModelCatalog(baseUrl: string): Promise<Record<string, string[]>> {
  return cachedApiRequest(modelCatalogCache, baseUrl, async () => {
    try {
      const foldersPayload = await readJson(
        await comfyFetch(`${baseUrl}/models`),
        '读取 ComfyUI 模型分类',
      );
      if (!Array.isArray(foldersPayload)) throw new Error('模型分类格式无效');
      const folders = foldersPayload.filter((item): item is string => typeof item === 'string').slice(0, 100);
      const entries = await Promise.all(folders.map(async (folder) => {
        try {
          const payload = await readJson(
            await comfyFetch(`${baseUrl}/models/${encodeURIComponent(folder)}`),
            `读取 ${folder} 模型`,
          );
          const models = Array.isArray(payload)
            ? payload.filter((item): item is string => typeof item === 'string')
            : [];
          return [folder, models] as const;
        } catch {
          return [folder, []] as const;
        }
      }));
      const catalog = Object.fromEntries(entries) as Record<string, string[]>;
      if (Object.values(catalog).some((models) => models.length > 0)) return catalog;
    } catch {
      // 旧版没有 /models；下面从 /object_info 的 combo 输入回退发现。
    }
    return inferModelsFromObjectInfo(await getObjectInfo(baseUrl));
  });
}

function previewDeclaration(value: unknown): unknown {
  if (!Array.isArray(value)) return value;
  const [type, config] = value;
  return [
    Array.isArray(type)
      ? { options: type.slice(0, MAX_COMBO_PREVIEW), total: type.length }
      : type,
    isRecord(config) ? config : undefined,
  ].filter((item) => item !== undefined);
}

function summarizeNodeInfo(classType: string, node: ComfyNodeInfo) {
  const mapGroup = (group: Record<string, unknown> | undefined) => Object.fromEntries(
    Object.entries(group ?? {}).map(([name, declaration]) => [name, previewDeclaration(declaration)]),
  );
  return {
    classType,
    displayName: node.display_name || classType,
    category: node.category,
    description: node.description?.slice(0, 500),
    pythonModule: node.python_module,
    outputNode: node.output_node === true,
    inputs: {
      required: mapGroup(node.input?.required),
      optional: mapGroup(node.input?.optional),
    },
    outputs: node.output ?? [],
    outputNames: node.output_name ?? [],
  };
}

export async function discoverComfyUI(options: ComfyDiscoveryOptions): Promise<Record<string, unknown>> {
  if (options.resource === 'servers') {
    return { source: 'ComfyUI 设置', servers: listConfiguredComfyServers() };
  }
  const target = resolveComfyServerSelection(options.serverId);
  const { baseUrl, serverId, serverName } = target;
  const query = options.query?.trim().toLowerCase() || '';
  const limit = Math.min(Math.max(options.limit ?? 50, 1), MAX_DISCOVERY_ITEMS);
  if (options.resource === 'models') {
    const catalog = await getModelCatalog(baseUrl);
    assertServerSelectionCurrent(target);
    const folders = Object.entries(catalog).map(([folder, models]) => ({
      folder,
      models: models.filter((model) => !query || model.toLowerCase().includes(query)).slice(0, limit),
      total: models.length,
    })).filter((entry) => !query || entry.models.length > 0);
    return { source: 'ComfyUI API', serverId, serverName, folders, folderCount: folders.length };
  }

  const info = await getObjectInfo(baseUrl);
  assertServerSelectionCurrent(target);
  const exact = new Set(options.nodeClasses ?? []);
  const nodes = Object.entries(info)
    .filter(([classType, node]) => (
      exact.size > 0
        ? exact.has(classType)
        : !query || [classType, node.display_name, node.category, node.python_module]
          .some((value) => value?.toLowerCase().includes(query))
    ))
    .slice(0, limit)
    .map(([classType, node]) => summarizeNodeInfo(classType, node));
  return {
    source: 'ComfyUI /object_info',
    serverId,
    serverName,
    nodes,
    returned: nodes.length,
    totalRegistered: Object.keys(info).length,
  };
}

function parseWorkflow(value: unknown): ComfyWorkflow {
  const serialized = JSON.stringify(value);
  if (!serialized || serialized.length > MAX_WORKFLOW_BYTES) {
    throw new Error(`工作流 JSON 不能超过 ${Math.round(MAX_WORKFLOW_BYTES / 1024)} KB`);
  }
  if (!isRecord(value)) throw new Error('工作流必须是 ComfyUI API 格式对象');
  const entries = Object.entries(value);
  if (entries.length === 0) throw new Error('工作流不能为空');
  if (entries.length > MAX_WORKFLOW_NODES) throw new Error(`工作流最多允许 ${MAX_WORKFLOW_NODES} 个节点`);
  const workflow: ComfyWorkflow = {};
  for (const [nodeId, rawNode] of entries) {
    if (!/^[-\w:.]+$/.test(nodeId) || !isRecord(rawNode)) throw new Error(`节点 #${nodeId} 格式无效`);
    if (typeof rawNode.class_type !== 'string' || !isRecord(rawNode.inputs)) {
      throw new Error(`节点 #${nodeId} 缺少 class_type 或 inputs`);
    }
    workflow[nodeId] = {
      class_type: rawNode.class_type,
      inputs: structuredClone(rawNode.inputs),
      ...(rawNode._meta === undefined ? {} : { _meta: structuredClone(rawNode._meta) }),
    };
  }
  return workflow;
}

function comboOptions(declaration: unknown): unknown[] | null {
  return Array.isArray(declaration) && Array.isArray(declaration[0]) ? declaration[0] : null;
}

function isConnection(value: unknown): value is [string, number] {
  return Array.isArray(value)
    && value.length === 2
    && typeof value[0] === 'string'
    && Number.isInteger(value[1]);
}

function isCustomNode(info: ComfyNodeInfo): boolean {
  const moduleName = info.python_module ?? '';
  return !!moduleName && moduleName !== 'nodes' && !moduleName.startsWith('comfy_extras.');
}

function collectModelName(inputName: string, value: unknown, options: unknown[] | null): string | null {
  if (typeof value !== 'string' || !options?.includes(value)) return null;
  return /(model|ckpt|checkpoint|unet|vae|lora|clip|controlnet|upscale)/i.test(inputName)
    ? value
    : null;
}

function cleanupExpiredValidations(): void {
  const now = Date.now();
  for (const [id, entry] of validatedWorkflows) {
    if (entry.expiresAt <= now) validatedWorkflows.delete(id);
  }
  for (const [id, entry] of workflowSaveOffers) {
    if (entry.expiresAt <= now) workflowSaveOffers.delete(id);
  }
}

export async function validateComfyUIWorkflow(args: ComfyWorkflowOwner & {
  workflow: unknown;
  kind: MediaKind;
  serverId?: string;
}): Promise<ComfyWorkflowValidationSummary> {
  cleanupExpiredValidations();
  const mcp = args.mcp && structuredClone(args.mcp);
  if (mcp) assertProjectExpectedContextCurrent(mcp.canvas, useAppStore.getState(), { checkCanvasRevision: false });
  const target = resolveComfyServerSelection(args.serverId);
  const { baseUrl, serverId, serverName } = target;
  const workflow = parseWorkflow(args.workflow);
  const info = await getObjectInfo(baseUrl);
  assertServerSelectionCurrent(target);
  const errors: string[] = [];
  const classTypes = new Set<string>();
  const customClasses = new Set<string>();
  const modelNames = new Set<string>();
  let outputNodeCount = 0;

  for (const [nodeId, node] of Object.entries(workflow)) {
    const definition = info[node.class_type];
    if (!definition) {
      errors.push(`节点 #${nodeId} 使用了当前 ComfyUI 未注册的类型 ${node.class_type}`);
      continue;
    }
    classTypes.add(node.class_type);
    if (isCustomNode(definition)) customClasses.add(node.class_type);
    if (definition.output_node === true) outputNodeCount += 1;

    for (const requiredName of Object.keys(definition.input?.required ?? {})) {
      if (!(requiredName in node.inputs)) errors.push(`节点 #${nodeId} 缺少必填输入 ${requiredName}`);
    }
    const declarations = {
      ...(definition.input?.required ?? {}),
      ...(definition.input?.optional ?? {}),
    };
    for (const [inputName, inputValue] of Object.entries(node.inputs)) {
      if (isConnection(inputValue)) {
        const [sourceId] = inputValue;
        if (!workflow[sourceId]) errors.push(`节点 #${nodeId}.${inputName} 引用了不存在的节点 #${sourceId}`);
        continue;
      }
      const options = comboOptions(declarations[inputName]);
      if (options && !options.some((option) => Object.is(option, inputValue))) {
        errors.push(`节点 #${nodeId}.${inputName} 不是当前 ComfyUI 允许的选项`);
      }
      const modelName = collectModelName(inputName, inputValue, options);
      if (modelName) modelNames.add(modelName);
    }
  }
  if (outputNodeCount === 0) errors.push('工作流没有 ComfyUI 标记的输出节点');
  if (errors.length > 0) throw new Error(errors.slice(0, 12).join('；'));

  if (mcp) assertProjectExpectedContextCurrent(mcp.canvas, useAppStore.getState(), { checkCanvasRevision: false });
  const validationId = `comfy-validation-${crypto.randomUUID()}`;
  const summary: ComfyWorkflowValidationSummary = {
    validationId,
    serverId,
    serverName,
    kind: args.kind,
    nodeCount: Object.keys(workflow).length,
    outputNodeCount,
    nodeClasses: [...classTypes].sort(),
    customNodeClasses: [...customClasses].sort(),
    modelNames: [...modelNames].sort(),
    expiresAt: Date.now() + VALIDATION_TTL,
  };
  validatedWorkflows.set(validationId, {
    ...summary,
    taskId: args.taskId,
    projectId: args.projectId,
    ...(mcp ? { mcp } : {}),
    baseUrl,
    kind: args.kind,
    workflow,
  });
  return summary;
}

function findValidatedWorkflow(validationId: string, owner: ComfyWorkflowOwner): ValidatedWorkflowEntry | undefined {
  cleanupExpiredValidations();
  const entry = validatedWorkflows.get(validationId);
  if (!entry || entry.projectId !== owner.projectId) return;
  if (!entry.mcp || !owner.mcp) return !entry.mcp && !owner.mcp && entry.taskId === owner.taskId ? entry : undefined;
  const { canvas, sessionId } = owner.mcp;
  if (entry.mcp.sessionId === sessionId && canvas.canvasId === owner.projectId
    && isProjectExpectedContextCurrent(entry.mcp.canvas, canvas, { checkCanvasRevision: false })
    && isProjectExpectedContextCurrent(canvas, useAppStore.getState(), { checkCanvasRevision: false })) return entry;
}

export function getValidatedComfyWorkflowSummary(validationId: string, taskId: string, projectId: string,
  mcp?: ComfyMcpScope): ComfyWorkflowValidationSummary | null {
  const entry = findValidatedWorkflow(validationId, { taskId, projectId, mcp });
  if (!entry || !isServerSelectionCurrent(entry)) return null;
  const { kind, serverId, serverName, nodeCount, outputNodeCount, expiresAt } = entry;
  return { validationId, kind, serverId, serverName, nodeCount, outputNodeCount, expiresAt,
    nodeClasses: [...entry.nodeClasses], customNodeClasses: [...entry.customNodeClasses], modelNames: [...entry.modelNames] };
}

function outputKinds(kind: MediaKind): ComfyOutputKind[] {
  if (kind === 'video') return ['video'];
  if (kind === 'audio') return [...COMFY_AUDIO_OUTPUT_KINDS, 'image'];
  return ['image'];
}

function inferDimensions(workflow: ComfyWorkflow): { width?: number; height?: number } {
  for (const node of Object.values(workflow)) {
    const { width, height } = node.inputs;
    if (typeof width === 'number' && typeof height === 'number' && width > 0 && height > 0) {
      return { width, height };
    }
  }
  return {};
}

const WORKFLOW_CATEGORIES: Record<MediaKind, WorkflowCategory> = {
  image: 'ai-image',
  video: 'ai-video',
  audio: 'ai-audio',
};

function workflowNameFrom(entry: ValidatedWorkflowEntry): string {
  const model = entry.modelNames[0]?.split(/[\\/]/).pop()?.replace(/\.[^.]+$/, '').trim();
  const kind = entry.kind === 'image' ? '图像' : entry.kind === 'video' ? '视频' : '音频';
  return model ? `${model}-${kind}工作流` : `ComfyUI-${kind}工作流`;
}

function createSaveOffer(
  entry: ValidatedWorkflowEntry,
  conversationId: string,
): ComfyWorkflowSaveOfferSummary {
  const saveOfferId = `comfy-save-${crypto.randomUUID()}`;
  const summary: ComfyWorkflowSaveOfferSummary = {
    saveOfferId,
    serverId: entry.serverId,
    serverName: entry.serverName,
    suggestedName: workflowNameFrom(entry),
    kind: entry.kind,
    modelNames: [...entry.modelNames],
    expiresAt: Date.now() + SAVE_OFFER_TTL,
  };
  workflowSaveOffers.set(saveOfferId, {
    ...summary,
    projectId: entry.projectId,
    conversationId,
    baseUrl: entry.baseUrl,
    workflow: structuredClone(entry.workflow),
  });
  return summary;
}

export function getComfyWorkflowSaveOfferSummary(
  saveOfferId: string,
  conversationId: string,
  projectId: string,
): ComfyWorkflowSaveOfferSummary | null {
  cleanupExpiredValidations();
  const offer = workflowSaveOffers.get(saveOfferId);
  if (!offer || offer.conversationId !== conversationId || offer.projectId !== projectId || !isServerSelectionCurrent(offer)) return null;
  const { suggestedName, kind, serverId, serverName, modelNames, expiresAt } = offer;
  return { saveOfferId, suggestedName, kind, serverId, serverName, modelNames, expiresAt };
}

export async function saveCompletedComfyUIWorkflow(args: {
  saveOfferId: string;
  conversationId: string;
  projectId: string;
  name: string;
}): Promise<Pick<WorkflowDefinition, 'id' | 'name' | 'category'>> {
  cleanupExpiredValidations();
  const offer = workflowSaveOffers.get(args.saveOfferId);
  if (!offer || offer.conversationId !== args.conversationId || offer.projectId !== args.projectId) {
    throw new Error('工作流保存凭证已失效或不属于当前对话，请重新执行工作流');
  }
  assertServerSelectionCurrent(offer);
  const name = args.name.trim();
  if (!name) throw new Error('工作流名称不能为空');
  const fileContent = JSON.stringify(offer.workflow, null, 2);
  const ioNodes = extractComfyUIIONodes(fileContent);
  const defaultNodes: Partial<Record<WorkflowIONodeType, string>> = {};
  for (const ioNode of ioNodes) defaultNodes[ioNode.type] ??= ioNode.nodeId;
  const now = Date.now();
  const workflow: WorkflowDefinition = {
    id: `wf-${generateId()}`,
    name,
    category: WORKFLOW_CATEGORIES[offer.kind],
    serverId: offer.serverId,
    fileName: sanitizeWorkflowFileName(name),
    fileContent,
    ioNodes,
    defaultNodes: Object.keys(defaultNodes).length > 0 ? defaultNodes : undefined,
    createdAt: now,
    updatedAt: now,
  };
  await useAppStore.getState().addWorkflow(workflow);
  workflowSaveOffers.delete(args.saveOfferId);
  return { id: workflow.id, name: workflow.name, category: workflow.category };
}

interface ComfyExecutionRequest extends ComfyWorkflowOwner {
  validationId: string;
  conversationId: string;
  signal?: AbortSignal;
}

export async function executeValidatedNativeComfyUIWorkflow(args: ComfyExecutionRequest & {
  prepare: (digest: string) => Promise<{ nodeId: string; signal: AbortSignal; beforeSubmit: () => void | Promise<void> }>;
}): Promise<{ operationId: string; saveOffer: ComfyWorkflowSaveOfferSummary }> {
  const entry = findValidatedWorkflow(args.validationId, args);
  if (!entry || args.mcp?.canvas.modelGeneration !== 1) throw new Error('工作流校验已失效，请在当前 MCP 画布重新校验');
  assertServerSelectionCurrent(entry);
  args.signal?.throwIfAborted();
  validatedWorkflows.delete(args.validationId);

  let sending = false;
  let rejected = false;
  try {
    const { submitNativeWorkflowTask, nativeWorkflowDigest } = await import('../ai/nativeMedia/nativeWorkflowTasks');
    const { kind, workflow, serverId, baseUrl } = entry;
    const digest = await nativeWorkflowDigest(['comfyui-dynamic-v1', serverId, kind, workflow]);
    const preparation = await args.prepare(digest);
    await submitNativeWorkflowTask({
      ...preparation,
      descriptor: { adapter: 'comfyui', dynamic: true, connectionId: 'comfyui', providerBase: baseUrl, category: kind, serverId, digest },
      requestMaterial: { prompt: workflow },
      isDefinitiveFailure: () => !sending || rejected,
      submit: async (_index, signal, received) => ({
        taskId: await promptComfyUIWorkflow(baseUrl, workflow, signal, undefined, preparation.beforeSubmit, () => {
          if (entry.expiresAt <= Date.now()) throw new Error('工作流校验已过期，请重新校验');
          assertServerSelectionCurrent(entry);
        }, undefined, { sending: () => { sending = true; }, rejected: () => { rejected = true; }, received }),
      }),
    });
    throw new Error('未取得 ComfyUI 原任务回执');
  } catch (error) {
    if (error instanceof Error && error.name === 'NativeMediaTaskDelivered' && 'nativeOperationId' in error
      && typeof error.nativeOperationId === 'string') {
      return { operationId: error.nativeOperationId, saveOffer: createSaveOffer(entry, args.conversationId) };
    }
    if ((!sending || rejected) && entry.expiresAt > Date.now()) validatedWorkflows.set(args.validationId, entry);
    throw error;
  }
}

export async function executeValidatedComfyUIWorkflow(args: ComfyExecutionRequest & {
  prompt: string;
  deliveryMode: MediaDeliveryMode;
  target?: { nodeId?: string; messageId: string; assertCurrent: () => void };
}): Promise<ComfyDynamicExecutionResult> {
  const entry = findValidatedWorkflow(args.validationId, args);
  if (!entry || args.mcp?.canvas.modelGeneration) {
    throw new Error('工作流校验已失效或不属于当前任务，请重新发现并校验');
  }
  assertServerSelectionCurrent(entry);
  if (args.signal?.aborted) throw new DOMException('请求已取消', 'AbortError');

  args.target?.assertCurrent();
  // 在首次异步等待前领取凭证，响应丢失或并发调用均不能再次提交。
  validatedWorkflows.delete(args.validationId);
  const modelId = entry.modelNames.join(', ') || 'comfyui/dynamic-workflow';
  let receipt: MediaTaskReceipt | undefined;
  let sending = false;
  let rejected = false;
  let completed = false;
  let promptId = '';
  const assertCurrent = () => {
    args.signal?.throwIfAborted();
    args.target?.assertCurrent();
    if (receipt && !getPendingTasksForProject(args.projectId).some((task) => sameMediaReceipt(receipt, task))) {
      throw new Error('ComfyUI 原任务已变化，未写入当前对话');
    }
  };
  try {
    const target = args.target;
    if (target) {
      receipt = savePendingTask({
        projectId: args.projectId, nodeId: target.nodeId ?? `media-message-${target.messageId}-${generateId()}`,
        nodeType: `ai-${entry.kind}`, provider: 'comfyui', baseUrl: entry.baseUrl,
        taskId: '', taskType: 'comfyui', submitted: false,
        mediaContext: {
          projectId: args.projectId, messageId: target.messageId, conversationId: args.conversationId,
          canvasNodeId: target.nodeId, deliveryMode: target.nodeId ? 'node+message' : 'message', modelId,
        },
      });
    }
    promptId = await promptComfyUIWorkflow(entry.baseUrl, entry.workflow, args.signal, undefined, undefined, () => {
      assertCurrent();
      assertServerSelectionCurrent(entry);
    }, receipt, {
      sending: () => { sending = true; },
      rejected: () => { rejected = true; },
      received: async (id) => { promptId = id; },
    });
    if (receipt) receipt = { ...receipt, taskId: promptId };
    assertCurrent();
    const output = await pollComfyHistory(
      entry.baseUrl,
      promptId,
      'ComfyUI 动态工作流执行超时（1 小时）',
      (outputs) => resolveComfyOutputUrl(entry.baseUrl, outputs, outputKinds(entry.kind)),
      args.signal,
    );
    completed = true;
    if (receipt && !updatePendingTask(receipt.nodeId, {
      comfyRecoveryState: 'save_pending', comfyOutputFile: output.file, mediaRecoveryState: 'delivery_pending',
    }, promptId, receipt.attemptId, receipt.projectId)) throw new Error('ComfyUI 原任务已变化，未覆盖新结果');
    await maybeAutoReleaseComfyMemory(
      entry.baseUrl,
      useAppStore.getState().config.comfyMemoryPolicy ?? 'smart',
    ).catch(() => {});
    assertCurrent();

    const id = `media-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
    let url = output.url;
    let sourceUrl = output.url;
    let filePath: string | undefined;
    let persistence: MediaGenerationResult['persistence'] = 'skipped';
    let persistError: string | undefined;
    if (isTauriEnv()) {
      try {
        const persisted = await persistMediaResult(output, {
          projectId: args.projectId, nodeType: entry.kind, label: `助手-ComfyUI-${id}`,
          transfer: { signal: args.signal, assertCurrent },
        });
        if (!persisted.filePath) throw new Error('ComfyUI 已生成内容，但保存失败');
        url = persisted.mediaUrl;
        sourceUrl = persisted.sourceUrl;
        filePath = persisted.filePath;
        persistence = 'saved';
      } catch (error) {
        persistence = 'failed';
        persistError = error instanceof Error ? error.message : 'ComfyUI 已生成内容，但保存失败';
      }
    }
    assertCurrent();
    const artifact: MediaGenerationResult = {
      id, taskReceipt: receipt,
      kind: entry.kind,
      deliveryMode: args.deliveryMode,
      url,
      sourceUrl,
      filePath,
      persistence,
      persistError,
      prompt: args.prompt,
      modelId,
      provider: 'comfyui',
      ...inferDimensions(entry.workflow),
      createdAt: Date.now(),
    };
    return { artifact, saveOffer: createSaveOffer(entry, args.conversationId) };
  } catch (error) {
    const aborted = args.signal?.aborted || (error instanceof DOMException && error.name === 'AbortError');
    if (receipt) {
      if (!sending || rejected) removeFailedMediaTask(receipt);
      else pauseMediaTask(receipt, error, completed ? 'delivery_pending' : promptId ? 'query_interrupted' : 'submit_unknown');
    }
    if (!sending || rejected) {
      if (entry.expiresAt > Date.now()) validatedWorkflows.set(args.validationId, entry);
    } else if (!promptId && !aborted) {
      throw new Error('ComfyUI 提交结果未知，请先核对原服务器的队列和历史，再决定是否生成。', { cause: error });
    } else if (promptId && aborted && !completed) {
      await cancelComfyPrompt(entry.baseUrl, promptId).catch(() => false);
    } else if (promptId && !completed) {
      await maybeAutoReleaseComfyMemory(
        entry.baseUrl,
        useAppStore.getState().config.comfyMemoryPolicy ?? 'smart',
      ).catch(() => {});
    }
    throw error;
  }
}

export function clearComfyAgentCachesForTests(): void {
  objectInfoCache.clear();
  modelCatalogCache.clear();
  validatedWorkflows.clear();
  workflowSaveOffers.clear();
}
