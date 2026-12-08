// MiniMax-AI/MiniMax-H3 @ 199b7d0e1fd95e7b3eafa8c15eca692534142427，原路径 skills/h3-prompt-writing。
// MiniMax H3 is licensed under the MiniMax H3 Community License Agreement, Copyright © 2026 MiniMax. All Rights Reserved.
import officialH3Skill from '../../assets/minimax-h3-prompt-writing.txt?raw';

const H3_PRESET_MARKER = '[AI Canvas: h3-prompt-writing]';

export const MINIMAX_H3_PROMPT_TEMPLATE = `${H3_PRESET_MARKER}\n{{ 文章内容 }}`;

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
