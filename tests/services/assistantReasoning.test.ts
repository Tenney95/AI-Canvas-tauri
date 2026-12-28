/**
 * assistantReasoning — 回归测试：provider reasoning stays outside the answer。
 */
import { describe, expect, it } from 'vitest';
import { parseStream, parseNonStream } from '../../src/services/ai/streamParsers';
import type { AssistantStreamEvent } from '../../src/types/chat';
import type { ChatApiProtocol } from '../../src/types';

describe('Chat Completions 流式用量', () => {
  const usage = { prompt_tokens: 14, completion_tokens: 6 };
  const text = { choices: [{ delta: { content: '正文' } }] };
  const totals = { choices: [], usage };
  async function parse(chunks: unknown[], marker = true) {
    const events: AssistantStreamEvent[] = [];
    const body = chunks.map((chunk) => `data: ${JSON.stringify(chunk)}\n\n`).join('')
      + (marker ? 'data: [DONE]\n\n' : '');
    const response = new Response(body, { headers: { 'Content-Type': 'text/event-stream' } });
    const result = await parseStream(response, { protocol: 'openai-compatible', requestId: 'r', modelId: 'm',
      onEvent: (event) => events.push(event) });
    return { events, result };
  }

  it.each([
    ['同一帧', 'stop', true],
    ['单独统计帧', 'length', true],
    ['直接结束连接', 'stop', false],
    ['重复统计帧', 'length', false],
    ['分开发送输入和输出', 'stop', true],
    ['中间用量和最终用量', 'stop', true],
  ] as const)('%s 的累计用量只在结束前送达一次', async (mode, reason, marker) => {
    const final = { choices: [{ delta: {}, finish_reason: reason }] };
    const chunks: unknown[] = mode === '同一帧' ? [text, { ...final, usage }] : [text, final, totals];
    if (mode === '重复统计帧') chunks.push(totals);
    if (mode === '分开发送输入和输出') {
      chunks[0] = { ...text, usage: { prompt_tokens: 14 } };
      chunks[2] = { choices: [], usage: { completion_tokens: 6 } };
    }
    if (mode === '中间用量和最终用量') chunks[0] = { ...text, usage: { prompt_tokens: 10, completion_tokens: 2 } };
    const { events, result } = await parse(chunks, marker);
    expect(result).toBe('正文');
    expect(events).toEqual([
      { type: 'text.delta', delta: '正文' },
      { type: 'usage', inputTokens: 14, outputTokens: 6 },
      { type: 'done', finishReason: reason },
    ]);
  });

  it('工具结束后只读取用量，不接收后续正文或工具', async () => {
    const call = (id: string) => ({ index: 0, id, function: { name: 'canvas_query', arguments: '{}' } });
    const { result, events } = await parse([
      { choices: [{ delta: { tool_calls: [call('first')] }, finish_reason: 'tool_calls' }] },
      { choices: [{ delta: { content: '迟到正文', tool_calls: [call('late')] }, finish_reason: 'length' }] },
      { choices: [], usage: { prompt_tokens: 8, completion_tokens: 0 } },
    ]);
    expect(result).toBe('');
    expect(events).toEqual([
      { type: 'tool.call.delta', callId: 'first', delta: '{}' },
      { type: 'tool.call.final', call: { callId: 'first', toolId: 'canvas_query', input: {} } },
      { type: 'usage', inputTokens: 8, outputTokens: 0 },
      { type: 'done', finishReason: 'stop' },
    ]);
  });
});

describe('空回复的已报告用量', () => {
  it.each([
    ['openai-compatible', { choices: [{ message: { content: '' } }], usage: { prompt_tokens: 7, completion_tokens: 0 } }],
    ['anthropic-compatible', { content: [], usage: { input_tokens: 7, output_tokens: 0 } }],
    ['gemini-native', { candidates: [], usageMetadata: { promptTokenCount: 7, candidatesTokenCount: 0 } }],
  ] as const)('%s 退回 JSON 时只记录用量，不发布成功或正文', async (protocol, body) => {
    const events: AssistantStreamEvent[] = [];
    await expect(parseNonStream(Response.json(body), { protocol, onEvent: (event) => events.push(event) }))
      .rejects.toThrow('模型未返回回复正文');
    expect(events).toEqual([{ type: 'usage', inputTokens: 7, outputTokens: 0 }]);
  });

  it('空回复不编造用量，也不采信供应商错误体中的统计', async () => {
    for (const body of [{ choices: [] }, { error: { message: '失败' }, usage: { prompt_tokens: 8 } }]) {
      const events: AssistantStreamEvent[] = [];
      await expect(parseNonStream(Response.json(body), { onEvent: (event) => events.push(event) })).rejects.toThrow();
      expect(events).toEqual([]);
    }
  });
});

describe('provider reasoning stays outside the answer', () => {
  const samples: Array<{ protocol: ChatApiProtocol; chunks: unknown[]; body: unknown }> = [
    { protocol: 'openai-compatible', chunks: [
      { choices: [{ delta: { reasoning_content: 'inspect' } }] },
      { choices: [{ delta: { content: 'answer' }, finish_reason: 'stop' }] },
    ], body: { choices: [{ message: { content: 'answer', reasoning_content: 'inspect' } }] } },
    { protocol: 'anthropic-compatible', chunks: [
      { type: 'content_block_delta', delta: { type: 'thinking_delta', thinking: 'inspect' } },
      { type: 'content_block_delta', delta: { type: 'text_delta', text: 'answer' } },
      { type: 'message_stop' },
    ], body: { content: [{ type: 'thinking', thinking: 'inspect' }, { type: 'text', text: 'answer' }] } },
    { protocol: 'gemini-native', chunks: [
      { candidates: [{ content: { parts: [{ text: 'inspect', thought: true }, { text: 'answer' }] }, finishReason: 'STOP' }] },
    ], body: { candidates: [{ content: { parts: [{ text: 'inspect', thought: true }, { text: 'answer' }] } }] } },
  ];
  for (const sample of samples) {
    it(`splits ${sample.protocol} streaming and JSON responses`, async () => {
      for (const streaming of [true, false]) {
        const events: AssistantStreamEvent[] = [];
        const body = streaming ? sample.chunks.map((chunk) => `data: ${JSON.stringify(chunk)}\n\n`).join('') : JSON.stringify(sample.body);
        const response = new Response(body);
        const onEvent = (event: AssistantStreamEvent) => events.push(event);
        const text = streaming
          ? await parseStream(response, { protocol: sample.protocol, requestId: 'r', modelId: 'm', onEvent })
          : await parseNonStream(response, { protocol: sample.protocol, onEvent });
        expect(text).toBe('answer');
        expect(events.filter((event) => event.type === 'text.delta').map((event) => event.delta).join('')).toBe('answer');
        expect(events.filter((event) => event.type === 'reasoning.delta').map((event) => event.delta).join('')).toBe('inspect');
      }
    });
  }
});
