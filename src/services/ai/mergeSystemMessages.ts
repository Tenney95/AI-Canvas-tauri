import type { ProtocolJsonValue } from '../../types/aiTypes';
import type { ChatApiMessage } from './chatApiProtocol';

type SystemMessage = { role: 'system'; content: string | unknown[] };

function isSystemMessage(value: unknown): value is SystemMessage {
  return !!value && typeof value === 'object' && 'role' in value && value.role === 'system'
    && 'content' in value && (typeof value.content === 'string' || Array.isArray(value.content));
}

function isPlainText(part: unknown): part is { type: 'text'; text: string } {
  return !!part && typeof part === 'object' && 'type' in part && part.type === 'text'
    && 'text' in part && typeof part.text === 'string' && Object.keys(part).length === 2;
}

/** 仅重排本次请求，复用其余消息对象以保留工具调用和 Responses 的运行时上下文。 */
export function mergeSystemMessages(messages: ChatApiMessage[]): ChatApiMessage[];
export function mergeSystemMessages(messages: ProtocolJsonValue[]): ProtocolJsonValue[];
export function mergeSystemMessages(messages: unknown[]): unknown[] {
  const systems = messages.filter(isSystemMessage);
  if (!systems.length || (systems.length === 1 && systems[0] === messages[0])) return messages;
  const rest = messages.filter((message) => !isSystemMessage(message));
  if (systems.length === 1) return [systems[0], ...rest];

  // 普通文本用字符串兼容严格的对话模板。遇到图片或带附加属性的块时保留块结构。
  const contents = systems.map(({ content }) => {
    if (typeof content === 'string' || !content.every(isPlainText)) return content;
    return content.map((part) => part.text).join('\n');
  });
  const content = contents.every((item) => typeof item === 'string')
    ? contents.join('\n\n')
    : contents.flatMap((item, index) => [
        ...(index ? [{ type: 'text', text: '\n\n' }] : []),
        ...(typeof item === 'string' ? [{ type: 'text', text: item }] : item),
      ]);
  return [{ ...systems[0], content }, ...rest];
}
