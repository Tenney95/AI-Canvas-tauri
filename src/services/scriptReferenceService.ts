import type { AppState } from '../store/useAppStore';
import {
  buildDramaMentionId, DRAMA_ASSET_KIND_LABEL, DRAMA_MENTION_MERGE_ALL,
  formatDramaMention, parseDramaMentionId, type DramaAsset, type DramaAssetKind,
} from '../types/dramaAssets';
import { normalizeEpisodeAssetRoster } from '../types/episodeAssets';
import { findDramaAsset, listDramaAssetsFlat, resolveDramaAssetImageRef } from './dramaAssetPrompt';

const ASSET_REPORT_MARKER = '<!-- aicanvas-script-assets';
const REPORT_INSTRUCTIONS = `完成正文后，另起一行补充供应用使用的素材清单，放在代码围栏外。前文的输出格式只约束正文。清单由应用取出，不属于成稿。正文保留原有格式、H3 字段和引用编号，不要编造 @ 引用。
清单仅列正文中确实出现、需要视觉参考的角色、场景和道具，按首次出现顺序去重。名称保留输入中的原文（例如英文 H3 正文中的译名仍回报中文原名）。即使缺少参考图也列出；没有这类对象时写 []。只输出以下形式的 JSON 注释：
${ASSET_REPORT_MARKER}
[{"kind":"character","name":"原始角色名"},{"kind":"scene","name":"原始场景名"},{"kind":"prop","name":"原始道具名"}]
-->`;

const KIND_LABEL = { character: '角色', scene: DRAMA_ASSET_KIND_LABEL.scene, prop: DRAMA_ASSET_KIND_LABEL.prop };
const IMAGE_NODE_TYPES = new Set(['ai-image', 'source-image', 'ai-storyboard', 'ai-panorama', 'ai-animation', 'ai-director']);
const MENTION_PATTERN = /@(drama)?\{([^:{}\r\n]+):([^{}\r\n]+)\}/g;
const OUTPUT_MENTION_PATTERN = /@(?:drama|asset|image|file|wf|refmod)?\{[^{}\r\n]*\}/g;
const IMAGE_EXTENSION = /\.(?:avif|bmp|gif|jpe?g|png|svg|tiff?|webp)$/i;

interface ScriptEntity {
  kind: DramaAssetKind;
  name: string;
}

type Candidate = { token: string; imageUrl: string };
type ReferenceState = Pick<AppState, 'nodes' | 'dramaAssets' | 'projects' | 'currentProjectId'>;
type ImageNode = ReferenceState['nodes'][number];

export function withScriptReferenceReport(template: string): string {
  return `${template}\n\n${REPORT_INSTRUCTIONS}`;
}

export function requestsScriptReferenceReport(prompt: string): boolean {
  return prompt.includes(REPORT_INSTRUCTIONS);
}

export async function loadScriptReferenceGlobalAssets(report: ReturnType<typeof readScriptReferenceReport>): Promise<DramaAsset[] | null> {
  if (!report.entities?.length) return [];
  try {
    const { loadGlobalDramaAssetCards } = await import('./globalDramaAssetService');
    return await loadGlobalDramaAssetCards();
  } catch {
    // 保留正文和本地匹配，成稿中提示全局库读取失败。
    return null;
  }
}

function nameKey(name: string): string {
  return name.normalize('NFKC').trim().replace(/\s+/gu, ' ').toLowerCase();
}

function isEntity(value: unknown): value is ScriptEntity {
  if (!value || typeof value !== 'object') return false;
  const { name, kind } = value as Partial<ScriptEntity>;
  return (kind === 'character' || kind === 'scene' || kind === 'prop')
    && typeof name === 'string' && name.length <= 100 && !!name.trim() && !/[\r\n]/.test(name);
}

function assetMatches(asset: DramaAsset, entity: ScriptEntity): boolean {
  if (asset.kind !== entity.kind) return false;
  const key = nameKey(entity.name);
  return nameKey(asset.name) === key
    || (asset.kind === 'character' && !!asset.aliases?.some((alias) => nameKey(alias) === key));
}

function toAssetCandidate(asset: DramaAsset, nodes: ReferenceState['nodes'], referenceId?: string): Candidate[] {
  const reference = resolveDramaAssetImageRef(asset, nodes, referenceId);
  const label = asset.name.replace(/[{}\r\n]/g, ' ').trim();
  if (!reference || !label || /[:#{}\r\n]/.test(asset.id)
    || (referenceId && (referenceId === DRAMA_MENTION_MERGE_ALL || /[:#{}\r\n]/.test(referenceId)))) return [];
  return [{ imageUrl: reference.imageUrl, token: formatDramaMention(buildDramaMentionId(asset.id, referenceId), label) }];
}

function primaryAssetCandidate(asset: DramaAsset, nodes: ReferenceState['nodes']): Candidate[] {
  const primaryId = asset.primaryReferenceImageId ?? asset.referenceImages?.[0]?.id;
  const primary = toAssetCandidate(asset, nodes, primaryId);
  if (primary.length) return primary;
  return (asset.referenceImages ?? []).flatMap(({ id }) => id === primaryId ? [] : toAssetCandidate(asset, nodes, id));
}

function toNodeCandidate(node: ImageNode, label = node.data.label || node.data.fileName || ''): Candidate[] {
  const imageUrl = (node.data.imageUrl || node.data.thumbnailUrl)?.trim();
  label = label.replace(/[{}\r\n]/g, ' ').trim();
  if (!IMAGE_NODE_TYPES.has(node.data.type) || !imageUrl || !label || /[:{}\r\n]/.test(node.id)) return [];
  return [{ imageUrl, token: `@{${node.id}:${label}}` }];
}

/** 同一张图可能同时出现在素材卡和画布上，保留选取顺序最靠前的引用。 */
function uniqueImages(candidates: Candidate[]): Candidate[] {
  const seen = new Set<string>();
  return candidates.filter(({ imageUrl }) => {
    if (seen.has(imageUrl)) return false;
    seen.add(imageUrl);
    return true;
  });
}

/** 只接受末尾的素材报告。切开报告时保留正文和脚本字段。 */
export function readScriptReferenceReport(output: string): { body: string; entities: ScriptEntity[] | null } {
  const start = output.lastIndexOf(ASSET_REPORT_MARKER);
  if (start < 0 || (start > 0 && output[start - 1] !== '\n')) return { body: output, entities: null };
  const report = output.slice(start + ASSET_REPORT_MARKER.length).trim();
  if (report.length < 3 || report.indexOf('-->') !== report.length - 3) return { body: output, entities: null };
  const body = output.slice(0, start).trimEnd();
  if (report.length > 16_000) return { body, entities: null };
  try {
    const value: unknown = JSON.parse(report.slice(0, -3));
    return { body, entities: Array.isArray(value) && value.length <= 80 && value.every(isEntity) ? value : null };
  } catch {
    return { body, entities: null };
  }
}

export function attachScriptReferenceReport(
  report: ReturnType<typeof readScriptReferenceReport>, prompt: string, state: ReferenceState, globalAssets: DramaAsset[] | null,
): string {
  const originalMentions = new Set(prompt.match(OUTPUT_MENTION_PATTERN) ?? []);
  const body = report.body.replace(OUTPUT_MENTION_PATTERN, (token) => originalMentions.has(token) ? token : `＠${token.slice(1)}`);
  const { entities } = report;
  if (!body.trim()) throw new Error('本次脚本结果没有正文，请重新生成。');
  if (!entities) return `${body}\n\n> 未能读取本次素材清单，请检查需要补图的对象并手动 @ 素材。`;
  if (!entities.length) return body;

  const { nodes, dramaAssets, currentProjectId } = state;
  const projectAssets = listDramaAssetsFlat(dramaAssets);
  const globals = globalAssets ?? [];
  const nodesById = new Map(nodes.map((node) => [node.id, node]));
  const project = state.projects.find((item) => item.id === currentProjectId);
  const roster = normalizeEpisodeAssetRoster(project?.episodeAssetRoster);
  const bound = [...roster.characters, ...(roster.scenes ?? []), ...roster.props];
  const explicit = [...prompt.matchAll(MENTION_PATTERN)];
  const listed = new Set<string>();
  const found: string[] = [];
  const missing: string[] = [];

  for (const entity of entities) {
    const key = nameKey(entity.name);
    const entityKey = `${entity.kind}:${key}`;
    if (listed.has(entityKey)) continue;
    listed.add(entityKey);
    const safeName = entity.name.replace(/[@<>{}\[\]`|]/g, ' ').trim();
    if (!safeName) continue;
    const label = `${KIND_LABEL[entity.kind]}「${safeName}」`;

    let hasExplicitImage = false;
    const chosen = explicit.flatMap(([, isDrama, id, name]) => {
      if (!isDrama) {
        const node = nodesById.get(id);
        if ((node && !IMAGE_NODE_TYPES.has(node.data.type))
          || (nameKey(name) !== key && nameKey(node?.data.label || '') !== key)) return [];
        hasExplicitImage = true;
        return node ? toNodeCandidate(node, name) : [];
      }
      const pick = parseDramaMentionId(id);
      if (pick.mergeAll || pick.actionId !== undefined || pick.voiceClipId !== undefined) return [];
      const asset = findDramaAsset(dramaAssets, pick.assetId, globals);
      if (asset ? asset.kind !== entity.kind || !(assetMatches(asset, entity) || nameKey(name) === key) : nameKey(name) !== key) return [];
      hasExplicitImage = true;
      if (!asset) return [];
      return pick.referenceImageId !== undefined
        ? toAssetCandidate(asset, nodes, pick.referenceImageId) : primaryAssetCandidate(asset, nodes);
    });

    let candidates = uniqueImages(chosen);
    if (hasExplicitImage && !candidates.length) {
      missing.push(`- ${label}已选的参考图不可用，请补图或重新 @ 选择。`);
      continue;
    }
    if (!candidates.length) {
      candidates = uniqueImages(bound.flatMap((entry) => {
        if (entry.kind !== entity.kind || nameKey(entry.name) !== key) return [];
        const asset = projectAssets.find((item) => item.id === entry.boundDramaAssetId && item.kind === entity.kind);
        return asset ? primaryAssetCandidate(asset, nodes) : [];
      }));
    }
    if (!candidates.length) {
      candidates = uniqueImages([
        ...projectAssets.filter((asset) => assetMatches(asset, entity)).flatMap((asset) => primaryAssetCandidate(asset, nodes)),
        ...globals.filter((asset) => assetMatches(asset, entity))
          .flatMap((asset) => primaryAssetCandidate({ ...asset, id: `global/${asset.id}` }, nodes)),
        ...nodes.filter((node) => [node.data.label, node.data.fileName].some((name) => name
          && (nameKey(name) === key || nameKey(name.replace(IMAGE_EXTENSION, '')) === key)))
          .flatMap((node) => toNodeCandidate(node)),
      ]);
    }
    if (candidates.length === 1) found.push(`- ${label} ${candidates[0].token}`);
    else missing.push(candidates.length > 1
      ? `- ${label}有多张同名参考图，请手动 @ 选择正确图片。`
      : `- ${label}未找到参考图，请先生成或导入，再回来 @ 对应图片。`);
  }

  const sections = [body];
  if (found.length) sections.push(`## 参考图\n${found.join('\n')}`);
  if (missing.length) {
    const notice = globalAssets === null ? '\n> 全局短剧素材库暂时无法读取。' : '';
    sections.push(`## 待补参考图${notice}\n${missing.join('\n')}`);
  }
  return sections.join('\n\n');
}
