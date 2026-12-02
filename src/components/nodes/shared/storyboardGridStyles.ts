export const STORYBOARD_GRID_STYLES = [
  {
    label: '线稿＋彩色箭头',
    prompt: '用黑色铅笔线和浅灰排线画出人物、道具和场景，保留白纸底色。只在需要说明调度的位置画彩色箭头：红色标机位运动，蓝色标人物走位，绿色标道具轨迹，橙色标光效或烟尘。箭头避开脸部与关键动作。',
  },
  {
    label: '简笔画',
    prompt: '用圆形、几何轮廓和几根清楚的线条画出人物姿态。背景只留门窗、地面等定位线，每格突出一个动作，让人物朝向和彼此距离一眼可辨。',
  },
  {
    label: '黑白光影',
    prompt: '用黑、白、灰三档明度组织画面，以剪影和投影区分前景、主体与背景。让主光方向贯穿各格，用明暗变化引导视线。',
  },
  {
    label: '彩色气氛稿',
    prompt: '用大块色彩铺出场景，每格保留清楚的主体轮廓，用冷暖关系表现光源和情绪。让相邻画格的服装色、环境色和光线变化保持连贯。',
  },
] as const;

interface PresetRange { start: number; end: number }

export interface GridPromptDraft {
  value: string;
  style?: string;
  // 仅跟踪预设写入的字符，用户输入和引用都不属于这些区间。
  presetRanges: PresetRange[];
}

export function editGridPrompt(draft: GridPromptDraft, value: string): GridPromptDraft {
  if (value === draft.value) return draft;
  if (!draft.presetRanges.length) return { value, presetRanges: [] };

  // MentionEditor 给出完整的序列化正文。保留本次编辑前后未动过的预设片段。
  const previous = draft.value;
  let start = 0;
  while (start < previous.length && start < value.length && previous[start] === value[start]) start++;
  const delta = value.length - previous.length;
  let end = previous.length;
  while (end > start && end + delta > start && previous[end - 1] === value[end + delta - 1]) end--;

  const presetRanges: PresetRange[] = [];
  for (const range of draft.presetRanges) {
    if (range.start < start) presetRanges.push({ start: range.start, end: Math.min(start, range.end) });
    if (range.end > end) presetRanges.push({ start: Math.max(range.start, end) + delta, end: range.end + delta });
  }
  return { value, presetRanges, style: presetRanges.length ? draft.style : undefined };
}

export function applyGridStyle(draft: GridPromptDraft, style: string, prompt: string): GridPromptDraft {
  if (draft.style === style) return draft;
  const start = draft.presetRanges[0]?.start ?? 0;
  const before = draft.value.slice(0, start);
  let cursor = start;
  let after = '';
  for (const range of draft.presetRanges) {
    after += draft.value.slice(cursor, range.start);
    cursor = range.end;
  }
  after += draft.value.slice(cursor);
  const block = after && !after.startsWith('\n') ? prompt + '\n\n' : prompt;
  return { value: before + block + after, style, presetRanges: [{ start, end: start + prompt.length }] };
}
