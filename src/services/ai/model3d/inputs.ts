import type { ModelJobInput } from '../../../types/model3dJob';
import { useAppStore } from '../../../store/useAppStore';
import { isLocalMediaUrl } from '../../../utils/mediaUrl';
import { parseRasterImageDimensions } from '../../rasterImageDimensions';
import { createMediaDataUrlBudget, readFileToDataUrl } from '../../fs/mediaDataUrlRead';
import { decodeDataUrlBytesAsync } from '../../mediaDataUrl';
import { collectConnectedReferenceMedia } from '../connectedReferenceMedia';
import type { ModelProfile } from './catalog';
import { fingerprint } from './transport';

export function modelImages(nodeId: string, state: NonNullable<Parameters<typeof collectConnectedReferenceMedia>[1]> = useAppStore.getState()) {
  return collectConnectedReferenceMedia(nodeId, state).references.flatMap((item) => {
    if (item.kind !== 'image' || !item.sourceNodeId || !isLocalMediaUrl(item.url)) return [];
    const source = state.nodes.find((n) => n.id === item.sourceNodeId);
    if (!source || !['ai-image', 'source-image', 'ai-panorama'].includes(source.data.type)) return [];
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

export async function prepareModelInput(nodeId: string, profile: ModelProfile, input: ModelJobInput, signal: AbortSignal) {
  const images = modelImages(nodeId);
  const source = images.find((item) => item.id === input.sourceIds[0]);
  if (input.sourceIds.length !== 1 || !source || !input.faces || !profile.faces?.includes(input.faces)) {
    throw new Error('请检查连线图片和建模参数');
  }
  const image = await readImage(profile, source.url, signal);
  const payload = { image_base64: image.slice(image.indexOf(',') + 1), generate_type: 'Geometry',
    face_count: input.faces, face_strict_mode: true };
  return { payload, inputHash: await fingerprint([profile.id, input.sourceIds, payload]) };
}
