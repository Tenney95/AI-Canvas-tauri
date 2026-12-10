import type { BaseNodeData } from '../../../../../types';

/** Resolve the complete stack by ordinal, never by canvas position or node label. */
export function selectRegisteredImageLayers(source: BaseNodeData, nodes: readonly { data: BaseNodeData }[]): string[] {
  const { batchGroupId, imageLayer } = source;
  if (!batchGroupId || !imageLayer || imageLayer.count < 3 || imageLayer.count > 6) return [];
  const layers: string[] = Array.from({ length: imageLayer.count }, () => '');
  for (const { data } of nodes) {
    const layer = data.imageLayer;
    if (data.batchGroupId !== batchGroupId || layer?.count !== imageLayer.count || !data.imageUrl) continue;
    if (!Number.isInteger(layer.index) || layer.index < 0 || layer.index >= layers.length || layers[layer.index]) return [];
    layers[layer.index] = data.imageUrl;
  }
  return layers.every(Boolean) ? layers : [];
}
