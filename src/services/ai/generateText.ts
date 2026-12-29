/**
 * ai/generateText — 文本生成入口
 */
import { useAppStore } from '../../store/useAppStore';
import { t } from '../../i18n';
import { CODEX_EXTERNAL_PROVIDER_ID } from '../../types/externalAgent';
import { isCodexTextRef } from './codexTextModel';
import { DEFAULT_BASE_URLS } from '../../constants/api';
import type { AIGenerateParams, MediaReference, ProtocolJsonValue, TextGenerationResult } from '../../types/aiTypes';
import {
  assertProviderAvailableForSubmission,
  extractModelName,
  parseGeneralTextResponse,
  resolveGeneralModel,
  resolveGeneralModelConnection,
} from './helpers';
import { parseResponseError } from './httpUtils';
import { corsSafeFetch } from './httpTransport';
import { resolvePromptToChatContent, resolvePromptWithMediaRefs } from './promptResolver';
import { parseWorkflowInputMentions } from './providers/runninghubWorkflowInputs';
import { resolveChatContentImageDataUrls, resolveContentImageUrls, VLM_MAX_IMAGES } from './imageUtils';
import { getProviderPolicy, resolveProviderCatalogId } from './providerPolicies';
import { findSelectedTextModel, selectedTextInputModalities } from './modelCatalog';
import { redactVolcengineError } from './providers/volcengineError';
import { collectConnectedReferenceMedia, getMediaReferenceUrls, mergeMediaReferences } from './connectedReferenceMedia';
import { executeModelProtocol, resolveModelExecutionProfile } from './modelProtocol';
import {
  buildChatApiRequest,
  getChatBudgetOptions,
  parseChatApiResponse,
  resolveChatApiProtocol,
  resolveNativeTextChatProtocol,
  type ChatApiMessage,
} from './chatApiProtocol';
import type { ChatApiProtocol, ProviderModelSelection } from '../../types';
import { resolvePluginModelProtocol } from './pluginModelProtocol';
import { hasVisionInputCapability, resolveTextModelContextSpec } from './textModelCapabilities';
import { expandMiniMaxH3Prompt } from './minimaxH3Prompt';
import { GEMINI_INLINE_VIDEO_REQUEST_LIMIT, prepareNativeTextVideoInput, resolveNativeTextVideoInput, TextVideoInputError } from './textVideoInput';

// aiService 内部仍保留 runninghubwf 的默认 URL
(DEFAULT_BASE_URLS as Record<string, string>).runninghubwf = 'https://api.runninghub.cn';

interface TextVideoInput {
  reference: MediaReference;
  assertCurrent: () => void;
  prepareFrameFallback: (signal: AbortSignal) => Promise<{ imageUrl: string; context: string }>;
}

function assertImageInputEnabled(modalities: ProviderModelSelection['inputModalities'], videoInput?: TextVideoInput) {
  // 旧连接未声明输入能力时仍允许直接传图，只拦截明确的仅文本配置。
  if (modalities === undefined || modalities.includes('image')) return;
  const message = t('当前模型未启用图片输入，请移除图片或选择支持图片输入的文本模型');
  if (videoInput) throw new TextVideoInputError(message);
  throw new Error(message);
}

export async function generateText(params: AIGenerateParams, videoInput?: TextVideoInput): Promise<string> {
  return (await generateTextResult(params, videoInput)).text;
}

async function generateCodexText(params: AIGenerateParams, prompt: string, videoInput?: TextVideoInput) {
  if (params.provider !== CODEX_EXTERNAL_PROVIDER_ID || !isCodexTextRef(params.model) || params.workflowId) {
    throw new TextVideoInputError(t('请刷新 Codex 连接并重新选择模型'));
  }
  const source = useAppStore.getState();
  const scope = params.codexScope ?? { projectId: source.currentProjectId };
  const nodeId = scope.nodeId ?? params.nodeId;
  const node = nodeId ? source.nodes.find((entry) => entry.id === nodeId) : undefined;
  if (nodeId && (!node || (params.nodeId && params.nodeId !== nodeId) || scope.projectId !== source.currentProjectId)) {
    throw new DOMException('画布或输入已变化', 'AbortError');
  }
  const revision = nodeId ? source.getCurrentRevision() : undefined;
  const guard = new AbortController();
  const signal = params.signal ? AbortSignal.any([params.signal, guard.signal]) : guard.signal;
  // 排队或异步核验执行器时若切换项目或删除了目标节点，也要阻止旧请求启动。
  const unsubscribe = useAppStore.subscribe((state, previous) => {
    if (state.currentProjectId !== source.currentProjectId || (node && state.nodes !== previous.nodes
      && !state.nodes.some((entry) => entry.id === node.id && entry.data.type === node.data.type))) guard.abort();
  });
  try {
    const { assertCodexTextOnly, executeCodexText, resolveCodexTextPrompt } = await import('./codexTextExecution');
    signal.throwIfAborted();
    assertCodexTextOnly(!!videoInput || !!params.imageUrls?.length
      || collectConnectedReferenceMedia(params.nodeId).references.length > 0);
    // 分集、剧本等正文已由调用方冻结。字面标记不能引用当前打开的另一张画布。
    const text = scope.objectType && !nodeId
      ? prompt
      : await resolveCodexTextPrompt(prompt, { signal, projectId: scope.projectId });
    return await executeCodexText({
      model: params.model, prompt: text, scope: { ...scope, nodeId }, signal,
      assertCurrent: () => {
        if (nodeId && useAppStore.getState().getCurrentRevision() !== revision) {
          throw new DOMException('画布或输入已变化', 'AbortError');
        }
      },
    });
  } finally {
    unsubscribe();
  }
}

/** 节点交付入口保留 ComfyUI 回执；普通文本消费者仍使用 generateText。 */
export async function generateTextResult(params: AIGenerateParams, videoInput?: TextVideoInput): Promise<TextGenerationResult> {
  params.signal?.throwIfAborted();
  const { model, provider } = params;
  const config = useAppStore.getState().config;
  const rawPrompt = expandMiniMaxH3Prompt(params.prompt);

  if (provider === CODEX_EXTERNAL_PROVIDER_ID || isCodexTextRef(model)) {
    return { text: await generateCodexText(params, rawPrompt, videoInput) };
  }

  if (provider === 'muse') {
    const { MUSE_TEXT_MODEL } = await import('./museModels');
    if (!config.providers.muse || (config.providers.muse.catalogId ?? 'muse') !== 'muse'
      || model.replace(/^muse\//, '') !== MUSE_TEXT_MODEL) throw new Error('请在 API Key 设置中启用 Muse 对话模型');
    if (params.workflowId) throw new Error('Muse 文本模型不能作为本地工作流执行');
    const source = useAppStore.getState(), sourceRevision = source.getCurrentRevision();
    const sourceNode = source.nodes.find((node) => node.id === params.nodeId);
    const assertCurrent = () => {
      params.signal?.throwIfAborted();
      if (!params.nodeId) return;
      const current = useAppStore.getState();
      if (current.currentProjectId !== source.currentProjectId || current.getCurrentRevision() !== sourceRevision
        || !sourceNode || !current.nodes.some((node) => node.id === params.nodeId && node.data.type === sourceNode.data.type)) {
        throw new Error('原文本节点或输入已变化，未继续发送 Muse 请求');
      }
    };
    const media = await resolvePromptWithMediaRefs(rawPrompt);
    assertCurrent();
    const connected = collectConnectedReferenceMedia(params.nodeId).references;
    const references = mergeMediaReferences(media.references,
      videoInput ? connected.filter((reference) => reference.kind === 'image') : connected);
    if (references.some((reference) => reference.kind !== 'image')) throw new Error('Muse 文本问答仅支持文本与图片，不支持视频或音频引用');
    if (references.length || params.imageUrls?.length || videoInput) {
      assertImageInputEnabled(selectedTextInputModalities(config.providers.muse.selectedModels, provider, MUSE_TEXT_MODEL), videoInput);
    }
    const frames = await videoInput?.prepareFrameFallback(params.signal ?? new AbortController().signal);
    const images = [...new Set([...getMediaReferenceUrls(references, 'image', 'local'), ...(params.imageUrls ?? []), ...(frames ? [frames.imageUrl] : [])])];
    videoInput?.assertCurrent();
    const { streamMuseText } = await import('./museTextService');
    const text = frames ? `${media.prompt}\n\n${frames.context}` : media.prompt;
    return { text: await streamMuseText({ messages: [{ role: 'user', content: [
      { type: 'text', text }, ...images.map((url) => ({ type: 'image_url', image_url: { url } })),
    ] }], signal: params.signal, assertCurrent: () => { assertCurrent(); videoInput?.assertCurrent(); } }) };
  }

  if (provider === 'comfyui' && (params.workflowId || !config.providers[provider])) {
    if (videoInput) throw new TextVideoInputError('请选择支持视频或图片输入的模型生成预演');
    const sourceState = useAppStore.getState();
    const sourceRevision = sourceState.getCurrentRevision();
    const workflowId = params.workflowId ?? (model.startsWith('comfyui/') && model !== 'comfyui/workflow'
      ? model.slice('comfyui/'.length) : undefined);
    const workflow = sourceState.workflows.find((item) => item.id === workflowId);
    const assertSourceCurrent = () => {
      params.signal?.throwIfAborted();
      const current = useAppStore.getState();
      if (current.currentProjectId !== sourceState.currentProjectId || current.getCurrentRevision() !== sourceRevision
        || current.workflows.find((item) => item.id === workflowId) !== workflow
        || (params.nodeId && !current.nodes.some((node) => node.id === params.nodeId && node.data.type === 'ai-text'))) {
        throw new Error('画布或文本输入已变化，未提交 ComfyUI 任务');
      }
    };
    if (!workflow || (workflow.adapterType && workflow.adapterType !== 'comfyui') || workflow.category !== 'ai-text') {
      throw new Error('请先导入并选择本地 ComfyUI 文本工作流');
    }
    const slots = rawPrompt.includes('@wf{') ? parseWorkflowInputMentions(rawPrompt, 'inline') : undefined;
    const media = await resolvePromptWithMediaRefs(slots?.prompt ?? rawPrompt);
    assertSourceCurrent();
    let workflowInputs = params.workflowInputs;
    if (slots) {
      workflowInputs = { ...workflowInputs };
      for (const slot of slots.assignments) {
        const value = slot.value.trim();
        // 指定的画布素材复用正文解析出的地址，避免同一张图的远端原图和本地副本各占一槽。
        const nodeMention = /^@\{([^:}]+):[^}]*\}$/.exec(value);
        let reference = nodeMention && media.references.find((item) =>
          item.kind === slot.type && item.sourceNodeId === nodeMention[1]);
        if (slot.type !== 'prompt' && !reference && /^@(?:asset|drama|image)?\{[^}]+\}$/.test(value)) {
          const bound = await resolvePromptWithMediaRefs(value, { signal: params.signal });
          assertSourceCurrent();
          reference = bound.references.find((item) => item.kind === slot.type);
        }
        workflowInputs[slot.key] = reference?.url ?? slot.value;
      }
    }
    const references = mergeMediaReferences(media.references, collectConnectedReferenceMedia(params.nodeId).references);
    const { executeComfyUITextGenerate } = await import('../comfyWorkflow/comfyWorkflowService');
    assertSourceCurrent();
    return executeComfyUITextGenerate({ ...params, workflowId, workflowInputs, prompt: media.prompt }, params.signal,
      [...new Set([...getMediaReferenceUrls(references, 'image', 'local'), ...(params.imageUrls ?? [])])], {
        videoUrls: getMediaReferenceUrls(references, 'video', 'local'),
        audioUrls: getMediaReferenceUrls(references, 'audio', 'local'),
      });
  }

  let baseUrl: string;
  let apiKey: string;
  let modelName = '';
  let generalModel: ReturnType<typeof resolveGeneralModel> = undefined;
  let chatApiProtocol: ChatApiProtocol;
  let providerConfigId = provider;

  // ── 通用模型 ──
  if (provider === 'general') {
    const gm = resolveGeneralModel(model);
    if (!gm || gm.category !== 'text') throw new Error(t('文本模型配置已变化，请重新选择'));
    const connection = resolveGeneralModelConnection(model);
    if (!connection) throw new Error(`通用模型 "${gm.name}" 的连接配置不存在`);
    if (!connection.baseUrl) throw new Error(`通用模型 "${gm.name}" 未配置接口地址`);
    apiKey = connection.apiKey;
    providerConfigId = connection.providerConfigId;
    baseUrl = connection.baseUrl;
    modelName = gm.modelId;
    generalModel = gm;
    chatApiProtocol = resolveChatApiProtocol(connection.provider.chatApiProtocol);
  } else if (provider === 'localllm') {
    // 已合并到通用模型，此处保留兼容旧数据
    throw new Error('本地大模型已迁移到「通用模型」，请重新选择模型\n请在「设置 → API Key」中添加通用模型');
  } else {
    const providerConfig = config.providers[provider];
    assertProviderAvailableForSubmission(provider, providerConfig);
    apiKey = providerConfig?.apiKey || '';
    if (!apiKey) {
      throw new Error(`未配置 ${provider} 的 API Key\n请在「设置 → API Key」中配置`);
    }
    baseUrl = providerConfig?.baseUrl || DEFAULT_BASE_URLS[provider] || '';
    chatApiProtocol = resolveChatApiProtocol(providerConfig?.chatApiProtocol);
  }

  if (!baseUrl) {
    throw new Error(`未配置 ${provider === 'general' ? resolveGeneralModel(model)?.name || '通用模型' : provider} 的服务地址\n请在「设置 → API Key」中添加`);
  }

  if (provider !== 'general') {
    modelName = extractModelName(model, provider);
  }

  // 通用模型按连接中的原始 ID 核对，内置模型沿用目录别名和自动分类。隐藏节点菜单不撤销勾选。
  const connection = config.providers[providerConfigId];
  const selections = connection?.selectedModels;
  const selected = generalModel
    ? selections?.find((item) => item.id === modelName)
    : findSelectedTextModel(selections, providerConfigId, modelName);
  // 两个 ID 均在同一目录独立列出时，相近拼写不能替代旧节点的勾选，也不能借用其识图开关。
  const selectedId = selected && extractModelName(selected.id, providerConfigId);
  const listed = (id: string) => connection?.catalogModels?.some((item) => extractModelName(item.id, providerConfigId) === id);
  const distinctAlias = !generalModel && selectedId !== undefined && selectedId !== modelName && listed(modelName) && listed(selectedId);
  if (selections !== undefined && (!selected || distinctAlias || (selected.category !== 'text' && (generalModel || selected.categoryManual)))) {
    throw new Error(t('文本模型配置已变化，请重新选择'));
  }

  const providerCatalogId = resolveProviderCatalogId(providerConfigId, config.providers[providerConfigId]);
  const usesVolcengineTos = getProviderPolicy(providerCatalogId).upload === 'volcengine-tos';
  const assertVideoCurrent = () => {
    if (!videoInput) return;
    videoInput.assertCurrent();
    const current = useAppStore.getState().config;
    if (current.providers[providerConfigId] !== config.providers[providerConfigId]
      || (generalModel && current.generalModels?.find((item) => item.id === generalModel?.id) !== generalModel)) {
      throw new DOMException('视频预演连接已变更', 'AbortError');
    }
  };
  const controller = new AbortController();
  const cancel = () => controller.abort(params.signal?.reason);
  if (params.signal?.aborted) cancel();
  else params.signal?.addEventListener('abort', cancel, { once: true });
  let lease: Awaited<ReturnType<typeof resolvePluginModelProtocol>> | undefined;
  try {
    controller.signal.throwIfAborted();
    if (generalModel?.executionProfile?.preset === 'plugin') {
      lease = await resolvePluginModelProtocol(generalModel.executionProfile, () => useAppStore.getState().installedPlugins, controller);
      chatApiProtocol = lease.adapter;
    }
    const signal = lease?.signal ?? controller.signal;
    signal.throwIfAborted();
    const catalogId = config.providers[providerConfigId]?.catalogId;
    const nativeTextProtocol = resolveNativeTextChatProtocol(generalModel?.executionProfile, catalogId);
    if (nativeTextProtocol) chatApiProtocol = nativeTextProtocol;
    const profile = generalModel?.executionProfile;
    const videoProtocol = profile?.preset === 'openai-chat' ? 'openai-compatible' : chatApiProtocol;
    const nativeVideo = videoInput && (!profile || !!nativeTextProtocol || profile.preset === 'openai-chat')
      ? resolveNativeTextVideoInput({ protocol: videoProtocol, providerCatalogId, modelId: modelName, baseUrl })
      : undefined;
    if (nativeVideo === 'ark') chatApiProtocol = 'openai-compatible';
    if (videoInput && !nativeVideo && profile?.preset === 'custom') {
      throw new TextVideoInputError('请选择支持视频或图片输入的模型生成预演');
    }
    const inputModalities = generalModel ? generalModel.inputModalities : selected?.inputModalities;
    if (videoInput && !nativeVideo && !hasVisionInputCapability({ modelId: modelName, inputModalities })) {
      throw new TextVideoInputError('请选择支持视频或图片输入的模型生成预演');
    }
    assertVideoCurrent();
    const resolvedPrompt = await resolvePromptToChatContent(rawPrompt, { signal });
    lease?.assertActive();
    signal.throwIfAborted();
    if (!resolvedPrompt.textContent.trim()) throw new Error('提示词不能为空');
    if (params.imageUrls?.length || typeof resolvedPrompt.content !== 'string') {
      assertImageInputEnabled(inputModalities, videoInput);
    }

    if (videoInput && !nativeVideo && !usesVolcengineTos) {
      const attachedImages = typeof resolvedPrompt.content === 'string' ? 0
        : resolvedPrompt.content.filter((part) => part.type === 'image_url').length;
      if (attachedImages + (params.imageUrls?.length ?? 0) >= VLM_MAX_IMAGES) {
        throw new TextVideoInputError('预演视频拼图需要占用一张参考图，请减少图片引用');
      }
    }
    const frames = videoInput && !nativeVideo ? await videoInput.prepareFrameFallback(signal) : undefined;
    assertVideoCurrent();
    const textContent = frames ? `${resolvedPrompt.textContent}\n\n${frames.context}` : resolvedPrompt.textContent;
    const additionalImages = [...(params.imageUrls ?? []), ...(frames ? [frames.imageUrl] : [])];
    const content = resolvedPrompt.content;

    // 调用方直接给的图片（截帧、节点自身产物等）接在 @ 引用之后。
    const contentWithImages = additionalImages.length
      ? [
          ...(typeof content === 'string' ? [{ type: 'text', text: content }] : content),
          ...additionalImages.map((url) => ({ type: 'image_url', image_url: { url } })),
          ...(frames ? [{ type: 'text', text: frames.context }] : []),
        ]
      : content;
    // 方舟使用私有 TOS，其他文本/VLM 连接使用受限 Base64。
    const resolvedContent = usesVolcengineTos
      ? await resolveContentImageUrls(contentWithImages, providerConfigId, signal)
      : await resolveChatContentImageDataUrls(contentWithImages, signal);
    signal.throwIfAborted();
    assertVideoCurrent();
    const videoUrl = videoInput && nativeVideo
      ? await prepareNativeTextVideoInput(nativeVideo, videoInput.reference, { providerConfigId, baseUrl, signal })
      : undefined;
    assertVideoCurrent();
    const messageContent = videoUrl ? [
      ...(typeof resolvedContent === 'string' ? [{ type: 'text', text: resolvedContent }] : resolvedContent),
      { type: 'video_url', video_url: { url: videoUrl } },
    ] : resolvedContent;
    const messages: ChatApiMessage[] = [{ role: 'user', content: messageContent }];
    const mergeSystemMessages = config.providers[providerConfigId]?.mergeSystemMessages === true;

    if (generalModel?.executionProfile && generalModel.executionProfile.preset !== 'plugin' && !nativeTextProtocol && !nativeVideo) {
      const protocol = resolveModelExecutionProfile(generalModel.executionProfile);
      if (!protocol) throw new Error(`通用模型 "${generalModel.name}" 未配置调用协议`);
      const result = await executeModelProtocol({
        signal,
        apiKey,
        baseUrl,
        protocol,
        mergeSystemMessages,
        ...(usesVolcengineTos || videoInput ? { sensitive: true } : {}),
        ...(videoInput ? { beforeSubmit: assertVideoCurrent } : {}),
        variables: {
          model: modelName,
          prompt: textContent,
          messages: messages as unknown as ProtocolJsonValue,
          stream: false,
        },
      });
      if (!result.text) throw new Error('模型返回结果为空');
      return { text: result.text };
    }

    // 未配置模型级协议时按连接协议执行；旧连接缺省仍是 OpenAI Chat Completions。
    const magpie = generalModel && catalogId === 'magpie' && !lease
      ? { outputDeclared: generalModel.catalogMaxOutputTokens !== undefined } : undefined;
    const budget = !lease && (magpie || chatApiProtocol === 'anthropic-compatible')
      ? resolveTextModelContextSpec(generalModel ?? {
        modelId: modelName, contextWindow: selected?.category === 'text' ? selected.contextWindow : undefined,
      }) : undefined;
    const request = buildChatApiRequest({
      protocol: chatApiProtocol,
      apiKey,
      baseUrl,
      model: modelName,
      messages,
      mergeSystemMessages,
      stream: false,
      ...getChatBudgetOptions(chatApiProtocol, budget, magpie),
      signal,
    });
    if (nativeVideo === 'gemini' && typeof request.init.body === 'string'
      && new TextEncoder().encode(request.init.body).byteLength > GEMINI_INLINE_VIDEO_REQUEST_LIMIT) {
      throw new TextVideoInputError('预演视频和图片超过 Gemini 请求大小上限，请减少参考素材');
    }
    // 不设超时（仅 ComfyUI 才设超时）
    await lease?.assertCurrent();
    signal.throwIfAborted();
    assertVideoCurrent();
    const response = await (usesVolcengineTos || videoInput ? corsSafeFetch(request.url, request.init, { sensitive: true })
      : corsSafeFetch(request.url, request.init));

    if (!response.ok) {
      if (videoInput) {
        await response.body?.cancel().catch(() => undefined);
        throw new TextVideoInputError('模型拒绝了预演视频请求，请检查模型能力和素材限制');
      }
      await parseResponseError(response, `API 请求失败 (${response.status})`);
    }

    const json = await response.json();
    await lease?.assertCurrent();
    signal.throwIfAborted();
    const parsed = parseChatApiResponse(json, chatApiProtocol);
    // OpenAI 兼容通用模型保留既有宽松响应提取，原生协议只接受各自规范结构。
    const replyText = parsed.text || (
      provider === 'general' && chatApiProtocol === 'openai-compatible'
        ? parseGeneralTextResponse(json)
        : ''
    );
    if (!replyText) {
      throw new Error('模型返回结果为空');
    }
    return { text: replyText };
  } catch (error) {
    if (videoInput) controller.signal.throwIfAborted();
    if (videoInput && !(error instanceof TextVideoInputError)
      && !(error instanceof Error && error.name === 'AbortError')) {
      throw new TextVideoInputError('视频预演请求失败，请检查模型连接和引用素材');
    }
    throw usesVolcengineTos ? redactVolcengineError(error, apiKey) : error;
  } finally {
    lease?.release();
    params.signal?.removeEventListener('abort', cancel);
  }
}
