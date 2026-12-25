import type { ModelJobInput } from '../../../types/model3dJob';
import { useAppStore } from '../../../store/useAppStore';
import { isLocalMediaUrl } from '../../../utils/mediaUrl';
import { parseRasterImageDimensions } from '../../rasterImageDimensions';
import { createMediaDataUrlBudget, readFileToDataUrl } from '../../fs/mediaDataUrlRead';
import { decodeDataUrlBytesAsync } from '../../mediaDataUrl';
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
    if (!source || !['ai-image', 'source-image', 'ai-panorama'].includes(source.data.type)) return [];
    seen.add(item.sourceNodeId);
    return [{ id: item.sourceNodeId, label: source.data.label, url: item.url }];
  });
}

async function readImage(profile: ModelProfile, url: string, signal: AbortSignal) {
  const dataUrl = await readFileToDataUrl(url, { signal, kind: 'image',
    dataUrlBudget: createMediaDataUrlBudget('三维建模参考图', profile.maxImageBytes) });
  if (!dataUrl || !/^data:image\/(?:jpeg|jpg|png|webp);base64,/i.test(dataUrl)) throw new Error('请选择本地 PNG、JPEG 或 WebP 图片');
  const bytes = await decodeDataUrlBytesAsync(dataUrl, { maxBytes: profile.maxImageBytes, signal });
  const size = parseRasterImageDimensions(bytes);
  const raster = bytes[0] === 0x89 && bytes[1] === 0x50 || bytes[0] === 0xff && bytes[1] === 0xd8
    || String.fromCharCode(...bytes.subarray(8, 12)) === 'WEBP';
  if (!raster || !size || [size.width, size.height].some((n) => n < profile.minSide || n > profile.maxSide)) {
    throw new Error('图片尺寸或格式不符合建模要求');
  }
  return dataUrl;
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
    for (const id of ids) {
      const source = sources.find((item) => item.id === id);
      if (!source) throw new Error('请检查连线图片和建模参数');
      images.push(await readImage(profile, source.url, signal));
    }
    if (new Set(images).size !== images.length) throw new Error('请使用不同视角的图片');
  }
  const payload = adapter.build(profile, { images, prompt, faces: input.faces });
  return { payload, inputHash: await fingerprint([profile.id, input.sourceIds, payload]) };
}
