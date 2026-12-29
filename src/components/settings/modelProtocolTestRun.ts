/**
 * modelProtocolTestRun — 构造模型协议试运行场景并校验真实请求变量。
 */
import type { ProviderModelSelection } from '../../types';
import type { MediaReference, ModelProtocolPresetId, NormalizedModelExecutionProtocol, ProtocolJsonValue } from '../../types/aiTypes';
import { collectModelProtocolTemplatePaths, parseModelExecutionProtocol, type ModelProtocolVariables } from '../../services/ai/modelProtocol';
import { readModelProtocolPathValues } from '../../services/ai/modelProtocolResponse';
import { renderTemplate } from '../../services/ai/modelProtocolTemplate';
import type { PluginModelProtocolReference } from '../../types/plugin';
import { parsePluginProtocolReference } from '../../services/plugins/pluginProtocolPresetService';
import { assertConfiguredImageReferences, resolveConfiguredImageParameters } from '../../services/ai/modelCapabilityValidation';
import { assertImagePromptLength, imagePromptCharacterLimit } from '../../services/ai/imagePromptLimits';
import { buildGoogleImageParts, readGoogleImagePartsReferenceUrls, resolveImageTemplateDimensions } from '../../services/ai/imageModelTemplates';
import { assertImageOutputInput, pickImageOutputParameters, resolveConfiguredImageOutput, resolveImageOutputCapability } from '../../services/ai/imageOutputParameters';
import { klingImageReferenceValue, klingKeyframeVariables, resolveKlingInlineReferences } from '../../services/ai/providers/klingImageResponse';
import type { ChatApiMessage } from '../../services/ai/chatApiProtocol';
import { resolveCanonicalVideoRequest } from '../../services/ai/videoRequestResolver';
import { sandVariables, type SandVariant } from '../../services/ai/providers/sandVideoContract';
import { compileMagiGatewayRequest, type magiVideoGateway } from '../../services/ai/providers/magiVideoGateways';
import { assertBeatapiImageReferences, assertBeatapiVideoInput, beatapiVideoVariables, isBeatapiTask } from '../../services/ai/providers/beatapiModelManifest';
import { assertImagineArtFrames, assertImagineArtImageUrls, imagineArtResolution } from '../../services/ai/providers/imagineartModelManifest';
import { assertReplicateVideoInput, replicateVideoVariables } from '../../services/ai/providers/replicateModelManifest';

export type ProtocolChoice = ModelProtocolPresetId | 'legacy';

export function pluginProtocolChoice(reference: PluginModelProtocolReference): string {
  const ref = parsePluginProtocolReference({ pluginId: reference.pluginId, presetId: reference.presetId });
  return `plugin:${ref.pluginId}/${ref.presetId}`;
}

export function parsePluginProtocolChoice(value: string): PluginModelProtocolReference | undefined {
  if (!value.startsWith('plugin:')) return undefined;
  const [pluginId, presetId, extra] = value.slice(7).split('/');
  if (extra !== undefined) throw new Error('插件预设选择无效');
  return parsePluginProtocolReference({ pluginId, presetId });
}

/** 真实试跑保留输入消息和多图；不能再只提取 prompt 导致参考素材丢失。 */
export function nativeProtocolTestMessages(variables: ModelProtocolVariables): ChatApiMessage[] {
  if (variables.messages === undefined) return [{ role: 'user', content: typeof variables.prompt === 'string' ? variables.prompt : '介绍这个模型' }];
  if (!Array.isArray(variables.messages) || !variables.messages.length) throw new Error('试跑 messages 必须是非空消息数组');
  for (const message of variables.messages) {
    if (!message || typeof message !== 'object' || Array.isArray(message)
      || !['system', 'user', 'assistant', 'tool'].includes(String(message.role))
      || !(typeof message.content === 'string' || Array.isArray(message.content))) throw new Error('试跑消息格式无效');
    if (Array.isArray(message.content)) for (const part of message.content) {
      if (!part || typeof part !== 'object' || Array.isArray(part)
        || !(part.type === 'text' && typeof part.text === 'string'
          || part.type === 'image_url' && part.image_url && typeof part.image_url === 'object' && !Array.isArray(part.image_url)
            && typeof part.image_url.url === 'string')) throw new Error('试跑消息内容仅支持 text 和 image_url');
    }
  }
  return variables.messages as unknown as ChatApiMessage[];
}

export type VideoTestScenario = 'text' | 'keyframe' | 'reference';
export interface VideoTestReferences {
  firstImage: string;
  lastImage: string;
  images: string;
  videos: string;
  audios: string;
}

export function defaultVideoTestScenario(model: ProviderModelSelection): VideoTestScenario {
  const capability = model.videoCapability;
  if (capability?.requiresReference || capability?.operations?.length && !capability.operations.includes('text-to-video')) {
    return capability?.operations?.includes('video-to-video') ? 'reference' : 'keyframe';
  }
  return 'text';
}

/** 真实试跑只接受用户提供的公网素材；本地文件应通过节点的素材准备链路使用。 */
function realMediaUrl(value: string): string {
  let url: URL;
  try { url = new URL(value.trim()); } catch {
    throw new Error('请填写真实的 HTTP(S) 素材地址，不能使用示例地址或本地路径');
  }
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password
    || /(^|\.)(example|invalid|test|localhost)$/.test(url.hostname) || url.hostname === 'example.com'
    || url.hostname.endsWith('.example.com')) {
    throw new Error('请填写真实的 HTTP(S) 素材地址，不能使用示例地址或本地路径');
  }
  return url.href;
}

export function videoTestReferences(scenario: VideoTestScenario, input: VideoTestReferences, allowMiddleFrames = false): MediaReference[] {
  const references: MediaReference[] = [];
  const append = (text: string, kind: MediaReference['kind'], role: MediaReference['role']) => {
    for (const value of text.split(/\r?\n/).map((item) => item.trim()).filter(Boolean)) {
      references.push({ kind, role, origin: 'connection', url: realMediaUrl(value) });
    }
  };
  if (scenario === 'keyframe') {
    if (!input.firstImage.trim()) throw new Error('首尾帧试跑需要填写首帧图片地址');
    if ([input.firstImage, input.lastImage].some((value) => value.trim().includes('\n'))) {
      throw new Error('首帧和尾帧各接受一个图片地址');
    }
    append(input.firstImage, 'image', 'first_frame');
    if (allowMiddleFrames) append(input.images, 'image', 'reference');
    append(input.lastImage, 'image', 'last_frame');
  } else if (scenario === 'reference') {
    append(input.images, 'image', 'reference');
    append(input.videos, 'video', 'reference');
    append(input.audios, 'audio', 'reference_audio');
    if (!references.length) throw new Error('多参考试跑需要至少一份真实参考素材');
  }
  return references;
}

/** 预览数据不能直接带入付费请求，尤其不能把占位链接误当成真实素材。 */
export function assertRealProtocolTestVariables(value: ProtocolJsonValue): void {
  if (typeof value === 'string') {
    if (/https?:\/\/[^\s"<>]*\.(?:example|invalid|test)(?:[/:?#]|$)/i.test(value)
      || value.includes('data:image/png;base64,iVBORw0KGgo=')) {
      throw new Error('试跑变量包含示例素材，请换成真实素材后再试跑');
    }
  } else if (Array.isArray(value)) value.forEach(assertRealProtocolTestVariables);
  else if (value && typeof value === 'object') Object.values(value).forEach(assertRealProtocolTestVariables);
}

/** 延迟加载现有视频变量构造器，参数及素材角色与节点共用同一套规则。 */
export async function buildVideoTestVariables(
  model: ProviderModelSelection,
  scenario: VideoTestScenario,
  input: VideoTestReferences,
  overrides: ModelProtocolVariables,
  klingFrameMode?: 'single' | 'keyframes',
  sand?: SandVariant,
  gateway?: NonNullable<ReturnType<typeof magiVideoGateway>>,
  catalogId?: string,
): Promise<ModelProtocolVariables> {
  const references = videoTestReferences(scenario, input, klingFrameMode === 'keyframes');
  if (catalogId === 'imagineart') {
    assertImagineArtFrames(model.id, references);
    assertImagineArtImageUrls(model.id, references.map(({ url }) => url), 'request');
  }
  for (const key of ['duration', 'seedanceDuration', 'fps', 'videoFps', 'frames', 'videoFrames', 'videoResolution']) {
    if (overrides[key] !== undefined && (typeof overrides[key] !== 'number' || !Number.isFinite(overrides[key]))) {
      throw new Error('试跑的视频数值参数必须是有限数值，请检查时长、帧率、帧数和长边像素');
    }
  }
  const stringValue = (...keys: string[]) => keys.map((key) => overrides[key]).find((value): value is string => typeof value === 'string');
  const numberValue = (...keys: string[]) => keys.map((key) => overrides[key]).find((value): value is number => typeof value === 'number');
  const prompt = typeof overrides.prompt === 'string' ? overrides.prompt : '';
  const resolution = stringValue('seedanceResolution', 'resolution');
  const { generateAudio, disableAudio } = overrides;
  if (generateAudio !== undefined && typeof generateAudio !== 'boolean'
    || disableAudio !== undefined && typeof disableAudio !== 'boolean') {
    throw new Error('视频试跑的 generateAudio 和 disableAudio 必须是布尔值');
  }
  if (generateAudio !== undefined && disableAudio === generateAudio) {
    throw new Error('视频试跑的音轨设置冲突，请只填写 generateAudio 或 disableAudio');
  }
  const params = {
    model: model.id, provider: model.provider, prompt,
    seedanceResolution: catalogId === 'imagineart' ? imagineArtResolution(model.id, resolution) : resolution,
    seedanceRatio: stringValue('aspectRatio', 'seedanceRatio'),
    seedanceDuration: numberValue('duration', 'seedanceDuration'),
    videoFps: numberValue('fps', 'videoFps'),
    videoFrames: numberValue('frames', 'videoFrames'),
    videoResolution: numberValue('videoResolution'),
    generateAudio: generateAudio ?? (disableAudio === true ? false : undefined),
  };
  if (sand) return sandVariables(resolveCanonicalVideoRequest(params, { references, capability: model.videoCapability }), sand);
  if (catalogId === 'replicate') assertReplicateVideoInput(model.id, references, prompt, params.seedanceDuration);
  if (gateway) return compileMagiGatewayRequest(gateway,
    resolveCanonicalVideoRequest(params, { references, capability: model.videoCapability })).variables;
  const builders = await import('../../services/ai/generateVideo');
  if (catalogId === 'beatapi' && isBeatapiTask(model.id, 'video')) {
    const request = resolveCanonicalVideoRequest(params, { references, capability: model.videoCapability });
    assertBeatapiVideoInput(request);
    return beatapiVideoVariables(request, builders.buildCanonicalVideoProtocolVariables(request));
  }
  const variables = builders.buildGeneralVideoProtocolVariables(model.id, params, {
    prompt, references,
    imageUrls: references.filter((reference) => reference.kind === 'image').map((reference) => reference.url),
    videoUrls: references.filter((reference) => reference.kind === 'video').map((reference) => reference.url),
    audioUrls: references.filter((reference) => reference.kind === 'audio').map((reference) => reference.url),
    operation: references.some((reference) => reference.kind === 'video') ? 'video-to-video'
      : references.length ? 'image-to-video' : 'text-to-video',
  }, model.videoCapability);
  // 素材与衍生参数只由当前场景及共享构造器决定，不能被 JSON 中另一种模式的旧变量覆盖。
  if (catalogId === 'replicate') return { ...overrides, ...replicateVideoVariables(model.id, variables) };
  return { ...overrides, ...(klingFrameMode ? klingKeyframeVariables(variables, klingFrameMode) : variables) };
}

function trialImageUrls(overrides: ModelProtocolVariables): string[] {
  const urls = overrides.imageUrls ?? [];
  if (!Array.isArray(urls) || !urls.every((url) => typeof url === 'string')) throw new Error('试跑参考图需要使用 imageUrls 字符串数组');
  return urls;
}

const trialImageRoots = ['imageUrls', 'referenceUrls', 'inlineReferences', 'googleImageParts'];

/** 别名可重复指向同一批素材。按原始下标选择图片，保留数组中用户明确重复的项。 */
function trialImageReferenceCount(input: ModelProtocolVariables, paths: string[], declared: string[]): number {
  const conflict = '试跑参考图来源不一致，请核对各字段的图片和顺序';
  let references: string[] | undefined;
  for (const name of trialImageRoots) {
    const mapped = paths.filter((path) => path === name || path.startsWith(name + '.'));
    if (!mapped.length || input[name] === undefined) continue;
    const values = name === 'googleImageParts' ? readGoogleImagePartsReferenceUrls(input[name]) : input[name];
    if (!Array.isArray(values)) throw new Error(`试跑参考图需要使用 ${name} 数组`);
    const entireList = mapped.includes(name);
    const indices = new Set(mapped.map((path) => path.split('.')[1]));
    const selected: string[] = [];
    for (const [index, value] of values.entries()) {
      if (!entireList && !indices.has(String(index))) continue;
      if (name === 'googleImageParts' && value === undefined) continue;
      if (typeof value !== 'string' || !value.trim()) throw new Error(`试跑参考图需要使用 ${name} 字符串数组`);
      selected.push(value);
    }
    if (references && (references.length !== selected.length || references.some((value, index) => value !== selected[index]))) {
      throw new Error(conflict);
    }
    references = selected;
  }
  // Google 原生块可由 imageUrls 生成，手填的两个数组别名不会自动补全。
  const original = trialImageUrls(input);
  if (original.length && !declared.some((path) => path.split('.')[0] === 'imageUrls')
    && paths.some((path) => ['inlineReferences', 'referenceUrls'].includes(path.split('.')[0]))
    && (!references || original.length !== references.length || original.some((url, index) => url !== references[index]))) {
    throw new Error(conflict);
  }
  return references?.length ?? (declared.length ? 0 : original.length);
}

/** 复用实际请求体的条件展开。文件上传参与张数校验，只有普通字段才可能把 Base64 作为文本发出。 */
function trialImageTransport(submit: NormalizedModelExecutionProtocol['submit'], variables: ModelProtocolVariables) {
  const fields = new Set(collectModelProtocolTemplatePaths(JSON.stringify([submit.path, submit.query, submit.headers])));
  const paths = new Set(fields);
  if (submit.method !== 'GET' && submit.body !== undefined) {
    renderTemplate(submit.body, variables, {
      conditionalDirectives: true,
      multipart: submit.bodyEncoding === 'multipart' ? 'body' : undefined,
      onTransport(template, _context, kind) {
        for (const path of collectModelProtocolTemplatePaths(template)) {
          paths.add(path);
          if (kind === 'field') fields.add(path);
        }
      },
    });
  }
  return { paths: [...paths], fields };
}

function assertTrialImageEncoding(input: ModelProtocolVariables, fields: Set<string>) {
  for (const path of fields) {
    if (!['imageUrls', 'referenceUrls', 'inlineReferences'].includes(path.split('.')[0])) continue;
    const values = readModelProtocolPathValues(input, path).flat();
    if (values.some((value) => typeof value === 'string' && /^data:/i.test(value.trimStart()))) {
      throw new Error('该图片模型不支持 Base64 参考图，请改用图片网址或文件上传');
    }
  }
}

export async function buildImageTestVariables(
  model: ProviderModelSelection,
  input: ModelProtocolVariables,
  kling: boolean,
  signal?: AbortSignal,
  catalogId?: string,
  submit?: NormalizedModelExecutionProtocol['submit'],
): Promise<ModelProtocolVariables> {
  const stringValue = (value: ProtocolJsonValue | undefined) => typeof value === 'string' ? value : undefined;
  const imageOutput = model.imageCapability ? resolveConfiguredImageOutput(model.imageCapability, pickImageOutputParameters(input)) : {};
  const capability = resolveImageOutputCapability(model.imageCapability, imageOutput.imageOutputFormat);
  const source = submit ? JSON.stringify(submit) : '';
  const declared = collectModelProtocolTemplatePaths(source)
    .filter((path) => trialImageRoots.includes(path.split('.')[0]));
  const usesGoogleParts = declared.some((path) => path.split('.')[0] === 'googleImageParts');
  // 自动生成的首块是提示词，先按试跑输入生成完整数组，再使用协议中的原始下标核对参考图。
  const prompt = typeof input.prompt === 'string' ? input.prompt : '';
  const overrides = usesGoogleParts && input.googleImageParts === undefined
    ? { ...input, googleImageParts: buildGoogleImageParts(prompt, trialImageUrls(input)) } : input;
  // 静态模板沿用原来的校验顺序。条件项可以依赖张数、尺寸等派生变量，须等参数补齐再展开。
  const dynamic = submit?.method === 'GET' || source.includes('"$value":');
  const assertReferences = (paths: string[]) => {
    if (!capability) return;
    const count = trialImageReferenceCount(overrides, paths, declared);
    assertImageOutputInput(model.imageCapability, imageOutput, { imageCount: count, aspectRatio: stringValue(input.aspectRatio) });
    assertConfiguredImageReferences(capability, count);
  };
  if (!dynamic || !declared.length) assertReferences(declared);
  if (catalogId === 'beatapi' && isBeatapiTask(model.id, 'image')) {
    assertBeatapiImageReferences(model.id, trialImageUrls(overrides));
  }
  if (catalogId === 'imagineart') {
    assertImagineArtImageUrls(model.id, trialImageUrls(overrides), 'request');
  }
  if (!capability) return overrides;
  const { batchCount = capability.minBatchCount ?? 1, n = batchCount } = overrides;
  if (overrides.batchCount !== undefined && overrides.batchCount !== n) {
    throw new Error('图片试跑的张数设置冲突，请只填写 n 或 batchCount');
  }
  if (typeof n !== 'number' || !Number.isSafeInteger(n) || n < 1) throw new Error('试跑图片张数必须是正整数');
  const { imageSize, aspectRatio, imageQuality, imageBackground } = resolveConfiguredImageParameters(capability, {
    imageSize: stringValue(overrides.imageSize), aspectRatio: stringValue(overrides.aspectRatio),
    imageQuality: stringValue(overrides.imageQuality), imageBackground: stringValue(overrides.imageBackground), count: n,
  });
  if (kling && !prompt.trim()) throw new Error('提示词不能为空');
  assertImagePromptLength(model.name, prompt, imagePromptCharacterLimit(model.id, model.executionProfile?.preset,
    kling ? 'kling' : undefined, capability, prompt));
  // 用户可直接试跑厂商自定义像素；没有显式指定时按当前档位和比例换算。
  const dimensions = overrides.size === undefined && overrides.width === undefined && overrides.height === undefined
    ? resolveImageTemplateDimensions(capability, imageSize, aspectRatio) : undefined;
  const variables = {
    ...overrides, ...imageOutput, n, batchCount: n, imageSize, aspectRatio,
    ...(capability.qualities?.length ? { imageQuality } : {}),
    ...(capability.backgrounds?.length ? { imageBackground } : {}),
    ...(dimensions ? { ...dimensions, size: `${dimensions.width}x${dimensions.height}` } : {}),
  };
  const checkEncoding = !kling && capability.supportsDataUrlReference === false
    && (!model.executionProfile || model.executionProfile.preset === 'custom' || catalogId === 'custom-openai');
  if (submit && declared.length && (dynamic || checkEncoding)) {
    const sent = trialImageTransport(submit, variables);
    if (dynamic) assertReferences(sent.paths);
    if (checkEncoding) assertTrialImageEncoding(variables, sent.fields);
  }
  if (!kling) return variables;
  const images = trialImageUrls(overrides).map((url) => /^data:image\//i.test(url) ? url : realMediaUrl(url));
  const inline = await resolveKlingInlineReferences(images, signal);
  return { ...variables, imageUrls: inline.map(klingImageReferenceValue) };
}

/**
 * 试跑的前置条件；返回 null 表示可以真发请求。
 * 「自动兼容」不走声明式协议，运行时直接调标准端点，没有协议可跑。
 */
export function describeProtocolTestRunBlocker(
  preset: ProtocolChoice,
  apiKey: string,
  baseUrl: string,
  invalidDraft = false,
): 'legacy-preset' | 'missing-base-url' | 'missing-api-key' | 'invalid-draft' | null {
  if (preset === 'legacy') return 'legacy-preset';
  if (!baseUrl.trim()) return 'missing-base-url';
  if (!apiKey.trim()) return 'missing-api-key';
  if (invalidDraft) return 'invalid-draft';
  return null;
}

/** 试跑使用当前草稿；子表单无效时不能退回上一次有效协议。 */
export function resolveProtocolTestRunDraft(
  preset: ProtocolChoice,
  protocol: NormalizedModelExecutionProtocol,
  jsonDraft: string,
  invalidFormFields = false,
): NormalizedModelExecutionProtocol {
  if (preset === 'plugin') throw new Error('插件预设试跑必须核验原生活动适配器');
  if (invalidFormFields) throw new Error('请修正表单中的 JSON 错误');
  return parseModelExecutionProtocol(preset === 'custom' ? JSON.parse(jsonDraft) : protocol);
}
