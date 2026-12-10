// MiniMax-AI/MiniMax-H3 @ 199b7d0e1fd95e7b3eafa8c15eca692534142427，原路径 skills/h3-prompt-writing。
// MiniMax H3 is licensed under the MiniMax H3 Community License Agreement, Copyright © 2026 MiniMax. All Rights Reserved.
import officialH3Skill from '../../assets/minimax-h3-prompt-writing.txt?raw';

const H3_PRESET_MARKER = '[AI Canvas: h3-prompt-writing]';

export const MINIMAX_H3_PROMPT_TEMPLATE = `${H3_PRESET_MARKER}\n{{ 文章内容 }}`;

export type MinimaxH3PromptMode = 't2va' | 'i2va' | 'fl2va' | 'l2va' | 'ref2va';

const H3_AUDIO_SECTIONS = ['overall_soundscape', 'non_diegetic_music'] as const;
export const H3_BASE_SECTIONS = ['integrated_multimodal_description', ...H3_AUDIO_SECTIONS] as const;
export const H3_REF_SECTIONS = [
  'subject_definitions', 'summary', 'retention_analysis', 'detailed_description', ...H3_AUDIO_SECTIONS,
] as const;

const H3_SECTION = new RegExp(`^(${[...new Set([...H3_BASE_SECTIONS, ...H3_REF_SECTIONS])].join('|')}):[ \\t]*`, 'gm');
const H3_FIRST_FRAME_ALIGNMENT = 'For the target video, at 0.00 seconds into the target video, <Picture 1> (from [Shot 1]) is fully referenced.';
const H3_FRAME_ALIGNMENT_PREFIX = 'How the reference pictures align with the target video — ';
const H3_FIRST_LAST_PREFIX = H3_FRAME_ALIGNMENT_PREFIX
  + 'Picture 1 (from Shot 1) aligns with the 0.00-second mark of the target video; Picture 2 (from Shot ';
const H3_LAST_ONLY_PREFIX = H3_FRAME_ALIGNMENT_PREFIX + '<Picture 1> (from [Shot ';
const H3_FRAME_ALIGNMENT_SUFFIX = '-second mark of the target video.';

export function formatMinimaxH3FrameAlignment(mode: MinimaxH3PromptMode, durationSeconds?: number): string | undefined {
  if (mode === 'i2va') return H3_FIRST_FRAME_ALIGNMENT;
  const end = durationSeconds === undefined ? 'S.SS' : durationSeconds.toFixed(2);
  if (mode === 'fl2va') return `${H3_FIRST_LAST_PREFIX}N) aligns with the ${end}${H3_FRAME_ALIGNMENT_SUFFIX}`;
  if (mode === 'l2va') return `${H3_LAST_ONLY_PREFIX}N]) aligns with the ${end}${H3_FRAME_ALIGNMENT_SUFFIX}`;
  return undefined;
}

function readFrameAlignment(line: string): { mode: MinimaxH3PromptMode; end?: string } | undefined {
  if (!line) return { mode: 't2va' };
  if (line === H3_FIRST_FRAME_ALIGNMENT) return { mode: 'i2va' };
  if (!line.endsWith(H3_FRAME_ALIGNMENT_SUFFIX)) return undefined;
  const alignment = line.slice(0, -H3_FRAME_ALIGNMENT_SUFFIX.length);
  if (alignment.startsWith(H3_FIRST_LAST_PREFIX)) {
    const end = /^[1-9]\d*\) aligns with the (\d+\.\d{2})$/.exec(alignment.slice(H3_FIRST_LAST_PREFIX.length))?.[1];
    if (end && Number(end) > 0) return { mode: 'fl2va', end };
  }
  if (alignment.startsWith(H3_LAST_ONLY_PREFIX)) {
    const end = /^[1-9]\d*\]\) aligns with the (\d+\.\d{2})$/.exec(alignment.slice(H3_LAST_ONLY_PREFIX.length))?.[1];
    if (end && Number(end) > 0) return { mode: 'l2va', end };
  }
  return undefined;
}

function readMinimaxH3Prompt(prompt: string): { mode: MinimaxH3PromptMode; soundscape: number; end?: string } | undefined {
  const text = prompt.trimStart();
  const headings = [...text.matchAll(H3_SECTION)];
  const matches = (sections: readonly string[]) => headings.length === sections.length
    && sections.every((section, index) => headings[index][1] === section);
  const base = matches(H3_BASE_SECTIONS);
  if (!base && !matches(H3_REF_SECTIONS)) return undefined;
  if (headings.some((heading, index) => !text.slice(heading.index + heading[0].length, headings[index + 1]?.index).trim())) {
    return undefined;
  }
  const preamble = text.slice(0, headings[0].index).trim();
  const soundscape = headings[headings.length - 2].index + prompt.length - text.length;
  if (!base) return preamble ? undefined : { mode: 'ref2va', soundscape };
  const alignment = readFrameAlignment(preamble);
  return alignment ? { ...alignment, soundscape } : undefined;
}

export function detectMinimaxH3PromptMode(prompt: string): MinimaxH3PromptMode | undefined {
  return readMinimaxH3Prompt(prompt)?.mode;
}

export function hasCompleteMinimaxH3Prompt(
  prompt: string, mode: MinimaxH3PromptMode, expectedDurationSeconds?: number,
): boolean {
  const layout = readMinimaxH3Prompt(prompt);
  return layout?.mode === mode && (layout.end === undefined || expectedDurationSeconds === undefined
    || layout.end === expectedDurationSeconds.toFixed(2));
}

export function appendMinimaxH3VisualText(prompt: string, text: string): string | undefined {
  const layout = readMinimaxH3Prompt(prompt);
  if (!layout || !text.trim()) return undefined;
  const beforeSoundscape = prompt.slice(0, layout.soundscape);
  const visual = beforeSoundscape.trimEnd();
  const sectionBreak = beforeSoundscape.slice(visual.length);
  const newline = sectionBreak.includes('\r\n') ? '\r\n' : '\n';
  return `${visual}${newline}${newline}${text.trim()}${sectionBreak}${prompt.slice(layout.soundscape)}`;
}

/** 摄影参数是一段全片画面指导，紧邻声音段之前插入，不修改已保存的正文。 */
export function insertMinimaxH3Photography(prompt: string, camera: string): string | undefined {
  const layout = readMinimaxH3Prompt(prompt);
  if (!layout || !camera.trim()) return undefined;
  const cameraLine = `Camera settings: ${camera}.`;
  const beforeSoundscape = prompt.slice(0, layout.soundscape);
  const visual = beforeSoundscape.trimEnd();
  const sectionBreak = beforeSoundscape.slice(visual.length);
  const newline = sectionBreak.includes('\r\n') ? '\r\n' : '\n';
  // 重复编译时替换画面段末尾由提交器写入的摄影段，仅移除与当前参数完全一致的旧尾注。
  const current = visual.replace(/(?:\r?\n){2}Camera settings: [^\r\n]+\.$/, '');
  const audio = prompt.slice(layout.soundscape).replace(
    /(?:\r?\n){2}Camera settings: [^\r\n]+(?=\r?\n\r?\n|\s*$)/g,
    (line) => line.trim() === cameraLine ? '' : line,
  );
  return `${current}${newline}${newline}${cameraLine}${sectionBreak}${audio}`;
}

export function expandMiniMaxH3Prompt(prompt: string): string {
  const markerIndex = prompt.indexOf(H3_PRESET_MARKER);
  if (markerIndex < 0) return prompt;

  // 工具栏派生节点会在模板前自动补一个源节点引用。
  const sourceReference = prompt.slice(0, markerIndex);
  if (sourceReference && !/^@\{[^{}\r\n]+\}\r?\n$/.test(sourceReference)) return prompt;
  const sourcePrompt = prompt.slice(markerIndex + H3_PRESET_MARKER.length);
  if (sourcePrompt && !/^\r?\n/.test(sourcePrompt)) return prompt;

  const input = `${sourceReference}${sourcePrompt.replace(/^\r?\n/, '')}`;
  if (!input.trim()) throw new Error('请先输入需要改写的内容或引用素材');

  return [
    'Rewrite the user input into a MiniMax H3 generation prompt using the official Skill below.',
    'Choose the mode from the user request and its actual references. Apply the matching guide. Use 15 seconds if the user did not specify a duration. Return only the finished prompt.',
    officialH3Skill,
    `## User input\n\n${input}`,
  ].join('\n\n');
}
