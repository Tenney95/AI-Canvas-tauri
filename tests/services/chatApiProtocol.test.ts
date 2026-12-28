/**
 * chatApiProtocol — 回归测试：chat API protocol adapter。
 */
import { describe, expect, it } from 'vitest';
import {
  buildChatApiRequest,
  getChatBudgetOptions,
  getMagpieChatBudgetOptions,
  parseChatApiResponse,
  resolveChatApiProtocol,
} from '../../src/services/ai/chatApiProtocol';

const tools = [{
  type: 'function' as const,
  function: {
    name: 'canvas_query',
    description: '读取画布',
    parameters: { type: 'object', properties: {} },
  },
}];

describe('chat API protocol adapter', () => {
  const baseRequest = { apiKey: 'fixture', baseUrl: 'https://magpie.example/v1', model: 'upstream/model',
    messages: [{ role: 'user' as const, content: 'hello' }], stream: false };
  const budget = { contextWindow: 32_000, outputBudget: 1_024, source: 'declared' as const };

  it('只按手填窗口压低 Anthropic 的输出上限，不向其它连接增加参数', () => {
    const select = (outputBudget: number) => getChatBudgetOptions('anthropic-compatible', { ...budget, outputBudget });
    expect(select(1_572)).toEqual({ maxOutputTokens: 1_572 });
    expect(select(8_192)).toEqual({ maxOutputTokens: 4_096 });
    expect(() => select(0)).toThrow('请增大上下文窗口');
    for (const source of ['catalog', 'default'] as const) {
      expect(getChatBudgetOptions('anthropic-compatible', { ...budget, source })).toEqual({});
    }
    expect(getChatBudgetOptions('anthropic-compatible', undefined)).toEqual({});
    for (const protocol of ['gemini-native', 'openai-compatible', 'openai-responses'] as const) {
      expect(getChatBudgetOptions(protocol, budget)).toEqual({});
    }
  });

  it('保留 Magpie 目录上限及输入预算', () => {
    for (const outputDeclared of [true, false]) {
      const large = { ...budget, outputBudget: 8_192 };
      expect(getChatBudgetOptions('anthropic-compatible', large, { outputDeclared }))
        .toEqual(getMagpieChatBudgetOptions('anthropic-compatible', large, outputDeclared));
    }
  });

  it('合并系统提示词时将单条移到首位，不凭空添加，其他角色与图片保持原样', () => {
    const user = { role: 'user' as const, content: [{ type: 'image_url', image_url: { url: 'https://example.test/a.jpg' } }] };
    const system = { role: 'system' as const, content: '  原文\n' };
    const build = (messages: Array<typeof user | typeof system>, mergeSystemMessages = true) =>
      JSON.parse(String(buildChatApiRequest({ ...baseRequest, messages, mergeSystemMessages }).init.body)).messages;
    expect(build([user])).toEqual([user]);
    expect(build([user, system], false)).toEqual([user, system]);
    expect(build([user, system])).toEqual([system, user]);
    expect(build([system, user, system])[0].content).toBe(system.content + '\n\n' + system.content);
  });

  it.each(['openai-responses', 'anthropic-compatible', 'gemini-native'] as const)(
    '合并系统提示词保留 %s 原生格式', (protocol) => {
      const { init } = buildChatApiRequest({ ...baseRequest, protocol, mergeSystemMessages: true, messages: [
        { role: 'system', content: '规则' }, { role: 'user', content: '正文' },
        { role: 'system', content: [{ type: 'text', text: '备注' }] },
      ] });
      const body = JSON.parse(String(init.body));
      const text = '规则\n\n备注';
      if (protocol === 'openai-responses') {
        expect(body.input).toHaveLength(2);
        expect(body.input[0]).toEqual({ role: 'system', content: [{ type: 'input_text', text }] });
      } else if (protocol === 'gemini-native') expect(body.systemInstruction.parts).toEqual([{ text }]);
      else expect(body.system).toBe(text);
    },
  );

  it.each([
    ['openai-compatible', '/chat/completions', 'max_completion_tokens'],
    ['openai-responses', '/responses', 'max_output_tokens'],
    ['anthropic-compatible', '/messages', 'max_tokens'],
  ] as const)('下发 %s 对应的输出预算，同时保留无目录输出上限的兼容行为', (protocol, path, field) => {
    const request = buildChatApiRequest({ ...baseRequest, protocol, ...getMagpieChatBudgetOptions(protocol, budget, true) });
    expect(request.url).toBe(`https://magpie.example/v1${path}`);
    expect(JSON.parse(String(request.init.body))).toHaveProperty(field, 1_024);
    const compatible = buildChatApiRequest({ ...baseRequest, protocol,
      ...getMagpieChatBudgetOptions(protocol, { ...budget, outputBudget: 8_000 }, false) });
    if (protocol === 'anthropic-compatible') expect(JSON.parse(String(compatible.init.body))).toHaveProperty(field, 4096);
    else expect(JSON.parse(String(compatible.init.body))).not.toHaveProperty(field);
  });

  it('Anthropic 未声明输出上限时，为小上下文留下可用的输入预算', () => {
    const protocol = 'anthropic-compatible';
    const options = getMagpieChatBudgetOptions(protocol, { ...budget, contextWindow: 4_096 }, false);
    const request = buildChatApiRequest({ ...baseRequest, protocol, ...options });
    expect(options.estimatedInputTokenLimit).toBe(3_072);
    expect(JSON.parse(String(request.init.body))).toHaveProperty('max_tokens', 1_024);
  });

  it('估算最终装配请求，工具描述和图片超出剩余输入预算时均阻止请求', () => {
    const options = getMagpieChatBudgetOptions('openai-compatible', { ...budget, contextWindow: 2_000 }, true);
    expect(() => buildChatApiRequest({ ...baseRequest, ...options })).not.toThrow();
    expect(() => buildChatApiRequest({ ...baseRequest, ...options, tools: [
      { ...tools[0], function: { ...tools[0].function, description: '长'.repeat(2_000) } },
    ] })).toThrow('超过本轮输入预算');
    expect(() => buildChatApiRequest({ ...baseRequest, ...options, messages: [{ role: 'user', content: [
      { type: 'image_url', image_url: { url: 'https://cdn.example/ref.jpg' } },
    ] }] })).toThrow('超过本轮输入预算');
  });
  it('keeps old connections on OpenAI-compatible requests', () => {
    expect(resolveChatApiProtocol(undefined)).toBe('openai-compatible');
    const request = buildChatApiRequest({
      apiKey: 'secret',
      baseUrl: 'https://gateway.example/v1/',
      model: 'vendor-chat',
      messages: [{ role: 'user', content: '你好' }],
      tools,
      stream: true,
    });

    expect(request.url).toBe('https://gateway.example/v1/chat/completions');
    expect(request.init.headers).toEqual({
      'Content-Type': 'application/json',
      Authorization: 'Bearer secret',
    });
    expect(JSON.parse(String(request.init.body))).toEqual({
      model: 'vendor-chat',
      messages: [{ role: 'user', content: '你好' }],
      stream: true,
      tools,
      tool_choice: 'auto',
    });
  });

  it('maps messages, vision and tools to Anthropic Messages', () => {
    const request = buildChatApiRequest({
      protocol: 'anthropic-compatible',
      apiKey: 'secret',
      baseUrl: 'https://gateway.example/v1',
      model: 'claude-sonnet',
      messages: [
        { role: 'system', content: '系统规则' },
        {
          role: 'user',
          content: [
            { type: 'text', text: '看图' },
            { type: 'image_url', image_url: { url: 'data:image/png;base64,QUJDRA==' } },
          ],
        },
        {
          role: 'assistant',
          content: '',
          tool_calls: [{
            id: 'call-1',
            type: 'function',
            function: { name: 'canvas_query', arguments: '{"detail":true}' },
          }],
        },
        { role: 'tool', tool_call_id: 'call-1', content: '{"nodes":2}' },
      ],
      tools,
      stream: true,
    });

    expect(request.url).toBe('https://gateway.example/v1/messages');
    expect(request.init.headers).toEqual({
      'Content-Type': 'application/json',
      'x-api-key': 'secret',
      'anthropic-version': '2023-06-01',
    });
    const body = JSON.parse(String(request.init.body));
    expect(body).toMatchObject({
      model: 'claude-sonnet',
      max_tokens: 4096,
      system: '系统规则',
      stream: true,
      tools: [{ name: 'canvas_query', input_schema: tools[0].function.parameters }],
    });
    expect(body.messages[0]).toEqual({
      role: 'user',
      content: [
        { type: 'text', text: '看图' },
        { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'QUJDRA==' } },
      ],
    });
    expect(body.messages[1].content[0]).toEqual({
      type: 'tool_use',
      id: 'call-1',
      name: 'canvas_query',
      input: { detail: true },
    });
    expect(body.messages[2].content[0]).toMatchObject({
      type: 'tool_result',
      tool_use_id: 'call-1',
    });
  });

  it('maps messages, vision and tools to Gemini generateContent', () => {
    const request = buildChatApiRequest({
      protocol: 'gemini-native',
      apiKey: 'secret',
      baseUrl: 'https://gateway.example/v1beta',
      model: 'models/gemini-2.5-pro',
      messages: [
        { role: 'system', content: '系统规则' },
        {
          role: 'user',
          content: [
            { type: 'text', text: '看图' },
            { type: 'image_url', image_url: { url: 'data:image/jpeg;base64,QUJDRA==' } },
          ],
        },
        {
          role: 'assistant',
          content: '',
          tool_calls: [{
            id: 'call-1',
            type: 'function',
            function: { name: 'canvas_query', arguments: '{"detail":true}' },
          }],
        },
        { role: 'tool', tool_call_id: 'call-1', content: '{"nodes":2}' },
      ],
      tools,
      stream: true,
    });

    expect(request.url).toBe(
      'https://gateway.example/v1beta/models/gemini-2.5-pro:streamGenerateContent?alt=sse',
    );
    expect(request.init.headers).toEqual({
      'Content-Type': 'application/json',
      'x-goog-api-key': 'secret',
    });
    const body = JSON.parse(String(request.init.body));
    expect(body.systemInstruction).toEqual({ parts: [{ text: '系统规则' }] });
    expect(body.contents[0]).toEqual({
      role: 'user',
      parts: [
        { text: '看图' },
        { inlineData: { mimeType: 'image/jpeg', data: 'QUJDRA==' } },
      ],
    });
    expect(body.contents[1].parts[0].functionCall).toEqual({
      id: 'call-1',
      name: 'canvas_query',
      args: { detail: true },
    });
    expect(body.contents[2].parts[0].functionResponse).toEqual({
      id: 'call-1',
      name: 'canvas_query',
      response: { nodes: 2 },
    });
    expect(body.tools[0].functionDeclarations[0].name).toBe('canvas_query');
  });

  it('passes full Gemini video data as a native part alongside text and images', () => {
    const request = buildChatApiRequest({
      ...baseRequest,
      protocol: 'gemini-native',
      baseUrl: 'https://gateway.example/v1beta',
      model: 'gemini-2.5-pro',
      messages: [{ role: 'user', content: [
        { type: 'text', text: '参考图片和视频生成镜头预演' },
        { type: 'image_url', image_url: { url: 'data:image/jpeg;base64,QUJDRA==' } },
        { type: 'video_url', video_url: { url: 'data:video/webm;base64,AQIDBAU=' } },
      ] }],
    });

    expect(request.url).toBe('https://gateway.example/v1beta/models/gemini-2.5-pro:generateContent');
    expect(JSON.parse(String(request.init.body)).contents).toEqual([{
      role: 'user',
      parts: [
        { text: '参考图片和视频生成镜头预演' },
        { inlineData: { mimeType: 'image/jpeg', data: 'QUJDRA==' } },
        { inlineData: { mimeType: 'video/webm', data: 'AQIDBAU=' } },
      ],
    }]);
  });

  it('keeps the signed Ark video address in a structured Chat Completions part', () => {
    const content = [
      { type: 'text', text: '参考视频中的运镜和人物走位' },
      { type: 'video_url', video_url: { url: 'https://tos.example/reference.mp4?X-Tos-Signature=fixture%2Bvideo' } },
    ];
    const request = buildChatApiRequest({
      ...baseRequest,
      protocol: 'openai-compatible',
      baseUrl: 'https://ark.cn-beijing.volces.com/api/v3',
      messages: [{ role: 'user', content }],
    });

    expect(request.url).toBe('https://ark.cn-beijing.volces.com/api/v3/chat/completions');
    expect(JSON.parse(String(request.init.body)).messages).toEqual([{ role: 'user', content }]);
  });

  it('normalizes non-stream responses and tool calls', () => {
    expect(parseChatApiResponse({
      content: [
        { type: 'text', text: '完成' },
        { type: 'tool_use', id: 'call-a', name: 'canvas_query', input: { detail: true } },
      ],
      stop_reason: 'tool_use',
      usage: { input_tokens: 11, output_tokens: 7 },
    }, 'anthropic-compatible')).toEqual({
      text: '完成',
      toolCalls: [{ callId: 'call-a', toolId: 'canvas_query', input: { detail: true } }],
      inputTokens: 11,
      outputTokens: 7,
      finishReason: 'stop',
    });

    expect(parseChatApiResponse({
      candidates: [{
        content: { parts: [{ text: '完成' }, { functionCall: { id: 'call-g', name: 'canvas_query', args: {} } }] },
        finishReason: 'MAX_TOKENS',
      }],
      usageMetadata: { promptTokenCount: 9, candidatesTokenCount: 5 },
    }, 'gemini-native')).toEqual({
      text: '完成',
      toolCalls: [{ callId: 'call-g', toolId: 'canvas_query', input: {} }],
      inputTokens: 9,
      outputTokens: 5,
      finishReason: 'length',
    });
  });
});
