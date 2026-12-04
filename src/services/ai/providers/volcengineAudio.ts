/** 火山方舟 Seed-Audio 1.5 使用同步内容生成接口。 */
import { VOLCENGINE_BASE_URL } from '../../../constants/api';
import { useAppStore } from '../../../store/useAppStore';
import type { GeneralModelConfig } from '../../../types';
import type { MediaReference, MediaReferenceKind, ModelExecutionProfile } from '../../../types/aiTypes';
import { captureLegacyCanvasContext, isProjectExpectedContextCurrent } from '../../projectExecutionContext';
import { resolveMediaReferenceUrl } from '../../uploadService';
import { collectConnectedReferenceMedia, getMediaReferenceUrl, mergeMediaReferences } from '../connectedReferenceMedia';
import { extractModelName, resolveGeneralModelConnection } from '../helpers';
import type { AudioMediaProviderAdapter, AudioProviderRequest } from '../mediaProviderRegistry';
import { runConfiguredModelProtocol } from '../modelProtocolRuntime';
import { resolvePromptWithMediaRefs, type PromptMediaReferences } from '../promptResolver';
import { VOLCENGINE_SEED_AUDIO_MODEL_ID } from '../providerCatalogService';
import { resolveProviderCatalogId } from '../providerPolicies';
import { mapSequentially } from '../referenceMediaPreparation';

// https://console.volcengine.com/ark/region%3Acn-beijing/docs/generate-audio-api
const SEED_AUDIO_EXECUTION_PROFILE: ModelExecutionProfile = {
  preset: 'custom',
  protocol: {
    version: 2,
    mode: 'sync',
    auth: { type: 'bearer' },
    submit: { method: 'POST', path: '/contents/generations', bodyEncoding: 'json',
      body: { model: '{{model}}', content: '{{parameters.content}}', output_format: 'wav' } },
    response: { type: 'json', result: { urlPath: 'content.audios.*.url' }, errorPath: 'error.message' },
  },
};

const REFERENCE_LIMITS = { image: 1, audio: 6, video: 1 } as const;
const REFERENCE_ROLES: Record<MediaReferenceKind, string> = {
  image: 'reference_image', audio: 'reference_audio', video: 'reference_video',
};

function compileSeedAudioPrompt(input: PromptMediaReferences, references: readonly MediaReference[]): string {
  if (!input.segments) return input.prompt.trim();
  const labels = { image: '图片', audio: '@音频', video: '视频' };
  return input.segments.map((segment) => {
    if (typeof segment === 'string') return segment;
    const { kind, url } = segment.reference;
    const ordinal = references.filter((reference) => reference.kind === kind)
      .findIndex((reference) => reference.url === url.trim());
    if (ordinal < 0) throw new Error('Seed-Audio 1.5 引用的素材未进入请求，请重新选择');
    const label = `${labels[kind]}${ordinal + 1}`;
    return segment.character ? `${segment.character.name}（${label}）` : label;
  }).join('').trim();
}

export function isVolcengineSeedAudioModel(model: string, provider: string): boolean {
  if (provider === 'general') {
    const connection = resolveGeneralModelConnection(model);
    return connection?.definition?.id === 'volcengine' && connection.model.category === 'audio'
      && connection.model.modelId === VOLCENGINE_SEED_AUDIO_MODEL_ID && !connection.model.executionProfile;
  }
  return resolveProviderCatalogId(provider, useAppStore.getState().config.providers[provider]) === 'volcengine'
    && extractModelName(model, provider) === VOLCENGINE_SEED_AUDIO_MODEL_ID;
}

async function generateVolcengineSeedAudio({ params, signal, beforeSubmit }: AudioProviderRequest) {
  if (!isVolcengineSeedAudioModel(params.model, params.provider)) throw new Error('请选择火山方舟 Seed-Audio 1.5');
  const initial = useAppStore.getState();
  const context = captureLegacyCanvasContext(initial);
  const general = params.provider === 'general' ? resolveGeneralModelConnection(params.model) : undefined;
  const connectionId = general?.providerConfigId ?? params.provider;
  const connection = initial.config.providers[connectionId];
  if (!connection?.apiKey?.trim()) throw new Error('请先在设置中为火山方舟连接填写 API Key');
  const baseUrl = connection.baseUrl?.trim().replace(/\/+$/, '') || VOLCENGINE_BASE_URL;
  if (baseUrl !== VOLCENGINE_BASE_URL) throw new Error('Seed-Audio 1.5 需要使用火山方舟官方 API 地址');
  const assertCurrent = () => {
    signal?.throwIfAborted();
    const latest = useAppStore.getState();
    if (latest.currentProjectId !== initial.currentProjectId
      || context && !isProjectExpectedContextCurrent(context, latest, { checkCanvasRevision: false })) {
      throw new Error('原画布已切换，未提交音频生成');
    }
    if (latest.config.providers[connectionId] !== connection
      || general && latest.config.generalModels?.find((model) => model.id === general.model.id) !== general.model) {
      throw new Error('火山方舟连接或模型已变化，请重新生成');
    }
  };

  const resolved = await resolvePromptWithMediaRefs(params.prompt, { preserveBindings: true, preferLocalMedia: true, signal });
  const connected = collectConnectedReferenceMedia(params.nodeId, initial).references;
  // 同一来源若已在提示词中解析为本机文件或带标注的图片，保留解析后的版本。
  const references = mergeMediaReferences(resolved.references, connected.filter((reference) =>
    !resolved.references.some((candidate) => candidate.kind === reference.kind
      && candidate.sourceNodeId === reference.sourceNodeId
      && (candidate.filePath && candidate.filePath === reference.filePath || reference.kind === 'image'
        && initial.nodes.find((node) => node.id === reference.sourceNodeId)?.data.imageUrl === reference.url))));
  const prompt = compileSeedAudioPrompt(resolved, references);
  if (!prompt) throw new Error('Seed-Audio 1.5 需要填写提示词');
  if ([...prompt].length > 10_000) throw new Error('Seed-Audio 1.5 提示词最多支持 10000 个字符');
  const counts = { image: 0, audio: 0, video: 0 };
  for (const item of references) counts[item.kind] += 1;
  if (counts.image > REFERENCE_LIMITS.image || counts.audio > REFERENCE_LIMITS.audio || counts.video > REFERENCE_LIMITS.video) {
    throw new Error('Seed-Audio 1.5 最多支持 1 张参考图、6 段参考音频和 1 段参考视频');
  }
  if (counts.image && (counts.audio || counts.video)) throw new Error('Seed-Audio 1.5 的参考图片不能与音频或视频同时使用');

  const media = await mapSequentially(references, async (reference) => {
    assertCurrent();
    const type = `${reference.kind}_url`;
    const url = await resolveMediaReferenceUrl(getMediaReferenceUrl(reference), {
      provider: connectionId, mode: 'publicUrl', kind: reference.kind, signal,
    });
    return { type, role: REFERENCE_ROLES[reference.kind], [type]: { url } };
  }, signal);
  assertCurrent();
  const model: GeneralModelConfig = {
    id: VOLCENGINE_SEED_AUDIO_MODEL_ID, modelId: VOLCENGINE_SEED_AUDIO_MODEL_ID,
    name: 'Seed-Audio 1.5', category: 'audio', providerConfigId: connectionId,
    ...general?.model, executionProfile: SEED_AUDIO_EXECUTION_PROFILE,
  };
  const urls = await runConfiguredModelProtocol({
    model, category: 'audio', nodeId: params.nodeId, signal, beforeSubmit, assertConnectionCurrent: assertCurrent,
    variables: { model: model.modelId, parameters: { content: [{ type: 'text', text: prompt }, ...media] } },
  });
  const url = urls[0];
  if (!url) throw new Error('Seed-Audio 1.5 生成完成但未返回音频');
  return { url, format: 'wav' as const, mediaDownloadAccess: urls.mediaDownloadAccess, taskReceipt: urls.taskReceipt };
}

export const volcengineAudioProviderAdapter: AudioMediaProviderAdapter = {
  providerId: 'volcengine',
  capabilities: ['audio'],
  generateAudio: generateVolcengineSeedAudio,
};
