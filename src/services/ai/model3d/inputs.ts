import type { ModelJobInput } from '../../../types/model3dJob';
import { isModelImageSource } from '../../../types/model3d';
import { useAppStore } from '../../../store/useAppStore';
import { isLocalMediaUrl } from '../../../utils/mediaUrl';
import { reviewModelImages } from './imageInput';
import { collectConnectedReferenceMedia } from '../connectedReferenceMedia';
import type { ModelProfile } from './catalog';
import { fingerprint, type ModelAdapter } from './transport';

type Sources = NonNullable<Parameters<typeof collectConnectedReferenceMedia>[1]>;

export function modelTexts(nodeId: string, state: Sources = useAppStore.getState()) {
  const sources = new Set(state.edges.filter((e) => e.target === nodeId).map((e) => e.source));
  return state.nodes.flatMap(({ id, data }) => {
    if (!sources.has(id) || !['ai-text', 'source-text'].includes(data.type) || !data.output?.trim()) return [];
    return [{ id, label: data.label, text: data.output.trim() }];
  });
}

export function modelImages(nodeId: string, state: Sources = useAppStore.getState()) {
  const seen = new Set<string>();
  return collectConnectedReferenceMedia(nodeId, state).references.flatMap((item) => {
    if (item.kind !== 'image' || !item.sourceNodeId || seen.has(item.sourceNodeId) || !isLocalMediaUrl(item.url)) return [];
    const source = state.nodes.find((n) => n.id === item.sourceNodeId);
    if (!source || !isModelImageSource(source.data.type)) return [];
    seen.add(item.sourceNodeId);
    return [{ id: item.sourceNodeId, label: source.data.label, url: item.url }];
  });
}

export async function prepareModelInput(nodeId: string, profile: ModelProfile, input: ModelJobInput,
  signal: AbortSignal, adapter: ModelAdapter) {
  const ids = input.sourceIds;
  const text = profile.operation === 'text';
  if (new Set(ids).size !== ids.length || (profile.faces && (!input.faces || !profile.faces.includes(input.faces)))
    || (text ? ids.length > 1 : ids.length < (profile.operation === 'multi' ? 2 : 1) || ids.length > (profile.maxImages ?? 1))) {
    throw new Error('请检查连线图片和建模参数');
  }
  const images: string[] = [];
  let prompt: string | undefined;
  if (text) {
    prompt = ids.length ? modelTexts(nodeId).find((s) => s.id === ids[0])?.text
      : useAppStore.getState().nodes.find((n) => n.id === nodeId)?.data.prompt?.trim();
    if (!prompt || prompt.length > (profile.maxPrompt ?? 0)) throw new Error('请检查建模描述和字符上限');
  } else {
    const sources = modelImages(nodeId);
    const urls = ids.map((id) => {
      const source = sources.find((item) => item.id === id);
      if (!source) throw new Error('请检查连线图片和建模参数');
      return source.url;
    });
    const prepared = await reviewModelImages(profile, urls, signal);
    const approved = input.reviewDigests;
    if ((approved && (approved.length !== prepared.length || prepared.some((row, i) => approved[i] !== row.digest)))
      || (!approved && prepared.some((row) => row.resized) && !('inputHash' in input))) {
      throw new Error('参考图已变化，请重新核对后提交');
    }
    images.push(...prepared.map((image) => image.dataUrl));
  }
  const payload = adapter.build(profile, { images, prompt, faces: input.faces });
  return { payload, inputHash: await fingerprint([profile.id, input.sourceIds, payload]) };
}
