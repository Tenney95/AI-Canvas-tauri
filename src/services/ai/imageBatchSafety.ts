import type { BaseNodeData } from '../../types';
import { MAX_IMAGE_BATCH_COUNT } from '../../types/aiTypes';
import { getGenerationNodeType } from '../../utils/nodeGeneration';

type ImageSlot = { id: string; data: BaseNodeData };

export function imageJobCount(data: BaseNodeData): number {
  return Math.min(MAX_IMAGE_BATCH_COUNT, Math.max(1, Math.floor(Number(data.batchCount) || 1)));
}

/** 多选和分组逐成品执行一次。源节点单独生成仍使用用户设定，固定多候选模型仍交付完整的一次作业。 */
export function selectedImageJobCount(data: BaseNodeData): number {
  if (getGenerationNodeType(data.type) !== 'ai-image') return 1;
  return (data.sequentialImageBatchId || data.batchGroupId) && (data.imageUrl || data.artifactId || data.relativePath)
    ? 1 : imageJobCount(data);
}

function group(data: BaseNodeData): string | undefined {
  return data.sequentialImageBatchId || data.batchGroupId;
}

// 早期画布交付首张时用原生收据覆盖了分组，只剩子项有旧分组。只用于阻止重复提交，
// 不据此认领、迁移或交付任务。相同输入和名称存在多个可能的源时都需要先核对原任务。
function legacyKey(data: BaseNodeData, label: string): string {
  return JSON.stringify([label, data.prompt ?? '', data.model ?? '', data.provider ?? '', data.workflowId ?? '']);
}

/** 返回另有未决成员的图片节点。原任务自身仍由其回执检查，避免绕过旧项目的显式重做确认。 */
export function unresolvedImageSiblings(nodes: readonly ImageSlot[], retained?: ReadonlySet<string>): Set<string> {
  const pending = new Map<string, string | null>();
  const legacySources = new Map<string, number>();
  for (const { id, data } of nodes) {
    const key = group(data);
    if (!key || (!data.mediaTaskState && !retained?.has(id)) || getGenerationNodeType(data.type) !== 'ai-image') continue;
    pending.set(key, pending.has(key) ? null : id);
    if (data.sequentialImageBatchId || !key.startsWith('image-batch-')) continue;
    const match = /^(.*) ([1-9]\d*)$/s.exec(data.label || '');
    if (!match || Number(match[2]) < 2 || Number(match[2]) > MAX_IMAGE_BATCH_COUNT) continue;
    const source = legacyKey(data, match[1]);
    legacySources.set(source, Math.min(legacySources.get(source) ?? Infinity, Number(match[2])));
  }
  const blocked = new Set<string>();
  if (!pending.size) return blocked;
  for (const { id, data } of nodes) {
    const key = group(data);
    if (!key || getGenerationNodeType(data.type) !== 'ai-image') continue;
    if (pending.has(key) && pending.get(key) !== id) blocked.add(id);
    if (!data.sequentialImageBatchId && legacySources.size && /^native-(?:media|image)-batch-/.test(key)
      && imageJobCount(data) >= (legacySources.get(legacyKey(data, data.label || '')) ?? Infinity)) blocked.add(id);
  }
  return blocked;
}
