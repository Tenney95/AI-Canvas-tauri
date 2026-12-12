import type { BaseNodeData } from '../../../../../types';
import { relayLayerMode } from '../../../../../services/ai/imageLayerModels';

/** Resolve the complete stack by ordinal, never by canvas position or node label. */
export function selectRegisteredImageLayers(source: BaseNodeData, nodes: readonly { data: BaseNodeData }[]): string[] {
  const { batchGroupId, imageLayer } = source;
  if (!batchGroupId || !imageLayer || !Number.isInteger(imageLayer.count)) return [];
  const prefix = `${source.provider}/`;
  const relay = source.model?.startsWith(prefix) ? relayLayerMode(source.model.slice(prefix.length)) : undefined;
  const { min, max } = relay?.range ?? { min: 3, max: 6 };
  if (imageLayer.count < min || imageLayer.count > max) return [];
  const layers: string[] = Array.from({ length: imageLayer.count }, () => '');
  for (const { data } of nodes) {
    const layer = data.imageLayer;
    if (data.batchGroupId !== batchGroupId || layer?.count !== imageLayer.count || !data.imageUrl) continue;
    if (!Number.isInteger(layer.index) || layer.index < 0 || layer.index >= layers.length || layers[layer.index]) return [];
    layers[layer.index] = data.imageUrl;
  }
  if (relay && new Set(layers).size !== layers.length) return [];
  return layers.every(Boolean) ? layers : [];
}
