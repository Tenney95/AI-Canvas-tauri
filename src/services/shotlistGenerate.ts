/**
 * 分镜表 AI 生成 —— 按表上当前显示的列向模型出题，再把回答解析回表格行。
 *
 * 只问开着的列。画面和视频列保存真实画布节点引用，由表里的媒体操作填写。
 * 工作台允许模型为摄影列选择目录预设，器材和参数由目录接续。
 */
import { CINEMA_EFFECTS } from '../data/cinematography';
import { generateId } from '../store/store.utils';
import { extractJsonObject } from './dramaAssetExtract';
import { formatDramaMention, parseDramaMentionId, type DramaAsset } from '../types/dramaAssets';
import type { EpisodeAssetEntry } from '../types/episodeAssets';
import type { ShotlistColumnKey, ShotRow } from '../types/shotlist';
import {
  DEFAULT_SHOT_DURATION,
  SHOT_CAMERA_OPTIONS,
  SHOT_SIZE_OPTIONS,
  SHOT_TRANSITION_OPTIONS,
  SHOTLIST_COLUMN_LABELS,
  SHOTLIST_COLUMN_ORDER,
  createShotRow,
} from '../types/shotlist';

/** 媒体引用和结构化摄影设置不作为模型填写的文字列。 */
type ShotTextColumn = Exclude<ShotlistColumnKey, 'frame' | 'video' | 'cinematography'>;

/** 每列告诉模型该填什么。键名直接用列 key，返回的 JSON 就能对号入座 */
const COLUMN_SPECS: Record<ShotTextColumn, string> = {
  shotNo: '字符串，从 "1" 起按顺序编号，插入镜可写 "3a"',
  shotSize: `从 ${SHOT_SIZE_OPTIONS.join(' / ')} 中选一个`,
  camera: `从 ${SHOT_CAMERA_OPTIONS.join(' / ')} 中选一个，可再补一句细节，如「手持，轻微晃动」`,
  content: '一句话说清这一镜拍到什么：主体、动作、环境、光线',
  dialogue: '本镜的台词或字幕原文，没有就给空字符串',
  audio: '音效或配乐，没有就给空字符串',
  transition: `与下一镜的转场，从 ${SHOT_TRANSITION_OPTIONS.map((option) => option.label).join(' / ')} 中选一个`,
  duration: `数字，单位秒；拿不准就给 ${DEFAULT_SHOT_DURATION}`,
  note: '拍摄提示或情绪注记，没有就给空字符串',
};

const CINEMATOGRAPHY_COLUMN_SPEC = [
  '- cinematography（摄影）：根据剧本风格、镜头内容和景别选择一个预设 ID；没有适用预设时填 null，跟随整表。',
  `  候选：${CINEMA_EFFECTS.map(({ id, use }) => `${id}（${use}）`).join('；')}。`,
  '  同场连续镜头尽量保持摄影风格一致，按叙事或画面需要切换。只返回 ID 或 null。',
].join('\n');

/** 按真实资产名或角色别名匹配，引用只附在内容列，保留台词可直接使用的原文。 */
export function attachShotlistAssetMentions(
  rows: ShotRow[], assets: readonly DramaAsset[], bindings: readonly EpisodeAssetEntry[], explicitPrompt: string,
): ShotRow[] {
  const normalize = (name: string) => name.normalize('NFKC').trim().replace(/\s+/gu, ' ').toLowerCase();
  const assetsById = new Map(assets.filter(({ id, name }) => id && !/[:#{}\r\n]/.test(id) && name.trim()).map((asset) => [asset.id, asset]));
  const idsByName = new Map<string, Set<string>>();
  const addName = (name: string, id: string) => {
    const key = normalize(name);
    if (!key) return;
    const ids = idsByName.get(key) ?? new Set<string>();
    ids.add(id);
    idsByName.set(key, ids);
  };
  for (const asset of assetsById.values()) {
    addName(asset.name, asset.id);
    if (asset.kind === 'character') for (const alias of asset.aliases ?? []) addName(alias, asset.id);
  }
  const boundIds = new Set<string>();
  for (const binding of bindings) {
    const asset = assetsById.get(binding.boundDramaAssetId ?? '');
    if (!asset || asset.kind !== binding.kind) continue;
    boundIds.add(asset.id);
    addName(binding.name, asset.id);
    for (const alias of binding.aliases ?? []) addName(alias, asset.id);
  }
  const matches = [...idsByName].sort(([a], [b]) => b.length - a.length).map(([name, ids]) => {
    const preferred = [...ids].filter((id) => boundIds.has(id));
    const assetId = preferred.length === 1 ? preferred[0] : ids.size === 1 ? ids.values().next().value : undefined;
    const literal = name.replace(/[\\^$.*+?()[\]{}|]/g, '\\$&');
    const guardEdges = [...name].length === 1 || /^[\p{Script=Latin}\p{N}]/u.test(name);
    const pattern = new RegExp(guardEdges ? '(?<![\\p{L}\\p{N}])' + literal + '(?![\\p{L}\\p{N}])' : literal, 'gu');
    return { assetId, pattern };
  });
  const dramaMention = /@drama\{([^:}]+):([^}]*)\}/g;
  const explicitMentions = new Set(explicitPrompt.match(dramaMention) ?? []);
  const plainLabel = (label: string) => label.replace(/@(?=drama\{)/g, '＠');

  return rows.map((row) => {
    const linked = new Set<string>();
    const content = (row.content ?? '').replace(dramaMention, (token, id: string, label: string) => {
      const { assetId } = parseDramaMentionId(id);
      if (!assetsById.has(assetId) || !explicitMentions.has(token)) return plainLabel(label);
      linked.add(assetId);
      return token;
    });
    const dialogue = row.dialogue?.replace(dramaMention, (_token, _id: string, label: string) => plainLabel(label));
    let names = normalize([content, dialogue].join('\n').replace(/@(?:[\w-]+)?\{[^{}\r\n]*\}/g, ' '));
    const chips: string[] = [];
    for (const { assetId, pattern } of matches) {
      const rest = names.replace(pattern, ' ');
      if (rest === names) continue;
      names = rest;
      const asset = assetId ? assetsById.get(assetId) : undefined;
      if (!asset || linked.has(asset.id)) continue;
      const label = asset.name.replace(/[{}\r\n]/g, ' ').trim();
      if (!label) continue;
      chips.push(formatDramaMention(asset.id, label));
      linked.add(asset.id);
    }
    if (!chips.length && content === (row.content ?? '') && dialogue === row.dialogue) return row;
    return { ...row, content: [content, chips.join(' ')].filter(Boolean).join('\n'), dialogue };
  });
}

/**
 * 把用户的需求包成「按列出题」的指令。
 * 提示词原文整段带进去（其中的 @ 记号仍由 promptResolver 解析成剧本、角色和参考图）。
 */
export function buildShotlistGenerationPrompt(request: string, columns: ShotlistColumnKey[], includeCinematography = false): string {
  const fields = columns.flatMap((key) => {
    if (key === 'frame' || key === 'video') return [];
    if (key === 'cinematography') return includeCinematography ? [CINEMATOGRAPHY_COLUMN_SPEC] : [];
    return [`- ${key}（${SHOTLIST_COLUMN_LABELS[key]}）：${COLUMN_SPECS[key]}`];
  });
  return [
    '你是分镜师。按下面的需求拆出一份逐镜清单。',
    '',
    '需求：',
    request.trim(),
    '',
    '每个镜头是一个 JSON 对象，字段只有这些（多写的字段会被丢弃）：',
    ...fields,
    '',
    '只输出下面结构的 JSON，不要解释、不要前后缀：',
    '{"shots": [{ ... }, { ... }]}',
  ].join('\n');
}

function asText(value: unknown): string {
  if (typeof value === 'string') return value.trim();
  if (value == null) return '';
  return String(value).trim();
}

function toShotRow(raw: Record<string, unknown>, index: number, includeCinematography: boolean, columns: readonly ShotlistColumnKey[]): ShotRow {
  const text = (key: ShotTextColumn) => columns.includes(key) ? asText(raw[key]) : '';
  const duration = columns.includes('duration') ? Number(raw.duration) : DEFAULT_SHOT_DURATION;
  const effectId = includeCinematography && columns.includes('cinematography')
    && typeof raw.cinematography === 'string' ? raw.cinematography.trim() : '';
  const preset = effectId ? CINEMA_EFFECTS.find((item) => item.id === effectId) : undefined;
  return {
    ...createShotRow(`shot-${generateId()}`, text('shotNo') || index + 1),
    shotSize: text('shotSize'),
    camera: text('camera'),
    ...(preset ? { cinematography: { ...preset.settings, effectId: preset.id } } : {}),
    content: text('content'),
    dialogue: text('dialogue'),
    audio: text('audio'),
    // 编辑器认不出的转场写法照样留在表里，推送时按硬切处理
    transition: text('transition'),
    note: text('note'),
    duration: Number.isFinite(duration) && duration > 0 ? duration : DEFAULT_SHOT_DURATION,
  };
}

/** 解析模型回答；拿不到 shots 数组就抛，交给调用方提示重试 */
export function parseShotlistRows(
  text: string,
  includeCinematography = false,
  columns: readonly ShotlistColumnKey[] = SHOTLIST_COLUMN_ORDER,
): ShotRow[] {
  let parsed: unknown;
  try {
    parsed = extractJsonObject(text);
  } catch {
    throw new Error('模型没有返回 JSON，分镜没能解析出来');
  }
  const shots = (parsed as { shots?: unknown } | null)?.shots;
  if (!Array.isArray(shots)) throw new Error('模型返回的 JSON 里没有 shots 数组');
  const rows = shots
    .filter((item): item is Record<string, unknown> => !!item && typeof item === 'object')
    .map((item, index) => toShotRow(item, index, includeCinematography, columns));
  if (rows.length === 0) throw new Error('模型没有返回任何镜头');
  return rows;
}

/**
 * 重生成时按镜号接续镜头身份和已绑定媒体。
 * 唯一镜号沿用稳定行 ID、参考画面与生成视频；重复镜号不猜测对应关系。
 */
export function carryOverShotFrames(previous: ShotRow[], generated: ShotRow[]): ShotRow[] {
  const unique = new Map<string, ShotRow | null>();
  for (const row of previous) {
    const shotNo = row.shotNo.trim();
    if (shotNo) unique.set(shotNo, unique.has(shotNo) ? null : row);
  }
  const generatedCounts = new Map<string, number>();
  for (const row of generated) {
    const shotNo = row.shotNo.trim();
    generatedCounts.set(shotNo, (generatedCounts.get(shotNo) ?? 0) + 1);
  }
  return generated.map((row) => {
    const existing = unique.get(row.shotNo.trim());
    return existing && generatedCounts.get(row.shotNo.trim()) === 1
      ? { ...row, id: existing.id, frame: existing.frame, video: existing.video,
        cinematography: existing.cinematography ?? row.cinematography } : row;
  });
}
