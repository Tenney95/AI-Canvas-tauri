import { beforeEach, describe, expect, it, vi } from 'vitest';
import { resolveAssistantModel, streamAssistantReply } from '../../../src/services/ai/assistantStream';
import { codexTextGroup, codexTextOption, isCodexTextRef, makeCodexTextRef, parseCodexTextRef } from '../../../src/services/ai/codexTextModel';
import { isVisionCapableTextModel } from '../../../src/services/ai/textModelCapabilities';
import { parseProjectModelRef } from '../../../src/services/projectSettingsService';
import { useAppStore } from '../../../src/store/useAppStore';
import { CODEX_EXTERNAL_CAPABILITIES } from '../../../src/services/chat/externalAgents/externalAgentRegistry';
import { CODEX_EXTERNAL_PROVIDER_ID, type ExternalAgentDescriptor } from '../../../src/types/externalAgent';

const bridge = vi.hoisted(() => ({ send: vi.fn(), fetch: vi.fn() }));
vi.mock('../../../src/services/chat/externalAgents/codexAppServerAdapter', async (original) => ({
  ...await original<typeof import('../../../src/services/chat/externalAgents/codexAppServerAdapter')>(),
  executeCodexAppServer: bridge.send,
}));
vi.mock('../../../src/services/ai/httpTransport', async (original) => ({
  ...await original<typeof import('../../../src/services/ai/httpTransport')>(), corsSafeFetch: bridge.fetch,
}));

const fingerprint = 'a'.repeat(64);
const provider: ExternalAgentDescriptor = {
  id: CODEX_EXTERNAL_PROVIDER_ID, name: 'Codex', available: true, executionFingerprint: fingerprint,
  capabilities: CODEX_EXTERNAL_CAPABILITIES, models: [
    { id: 'gpt-4o', name: 'A', reasoningEfforts: ['low', 'max'], defaultReasoningEffort: 'low' },
    { id: 'second', name: 'B', reasoningEfforts: ['max', 'high'], defaultReasoningEffort: 'high' },
    { id: 'third', name: 'C', reasoningEfforts: ['low'], defaultReasoningEffort: 'low' },
  ],
};
const ref = makeCodexTextRef('gpt-4o', fingerprint, 'max');
const codexScope = { projectId: 'project', nodeId: 'n1' };
const message = process.env.AI_CANVAS_VERIFY_NONCE ?? '业务正文';
const modelOptions = { modelId: ref, codexScope, systemPrompt: '仅返回剧本', userMessage: message, onEvent: vi.fn() };

beforeEach(() => {
  useAppStore.setState(useAppStore.getInitialState(), true);
  useAppStore.setState({ currentProjectId: 'project', projects: [{ id: 'project', name: 'P', createdAt: 1, updatedAt: 1,
    settings: { defaultModels: { text: ref } } }] });
  bridge.send.mockResolvedValue({ text: message });
});

describe('Codex 项目模型与流式业务调用', () => {
  it('同名普通模型保持独立，模型引用绑定身份，跨模型仅继承有效档位', () => {
    expect(parseProjectModelRef(ref)).toEqual({ provider: CODEX_EXTERNAL_PROVIDER_ID, model: ref });
    expect(codexTextOption(provider, ref)?.value).toBe(ref);
    expect(codexTextGroup(provider, ref).models.map((m) => parseCodexTextRef(m.value)?.effort)).toEqual(['max', 'max', 'low']);
    expect(codexTextGroup({ ...provider, executionFingerprint: 'b'.repeat(64) }, ref).models[0].value)
      .toBe(makeCodexTextRef('gpt-4o', 'b'.repeat(64), 'low'));
    expect(codexTextOption({ ...provider, available: false }, ref)).toBeUndefined();
    expect(codexTextOption({ ...provider, executionFingerprint: 'b'.repeat(64) }, ref)).toBeUndefined();
    expect(codexTextOption(provider, makeCodexTextRef('third', fingerprint, 'max'))).toBeUndefined();
    expect(isCodexTextRef('general/gpt-4o')).toBe(false);
    expect(isVisionCapableTextModel(ref)).toBe(false);
  });

  it('项目默认和显式选择均走专用通道，流式增量与终态不重复，保留节点和文字约束', async () => {
    const resolved = resolveAssistantModel('project');
    expect(resolved).toMatchObject({ selectionId: ref, transport: 'codex', supportsTools: false, supportsVision: false });
    expect(resolveAssistantModel('project', ref)).toEqual(resolved);
    bridge.send.mockImplementationOnce(async (input) => {
      input.onProgress?.({ delta: message.slice(0, 1) });
      return { text: message };
    });
    await expect(streamAssistantReply(modelOptions)).resolves.toBe(message);
    const sent = bridge.send.mock.calls[0][0];
    expect(sent).toMatchObject({ modelId: 'gpt-4o', effort: 'max', projectId: 'project', directChat: true });
    expect(sent.userPrompt).toContain(message);
    expect(sent.userPrompt).toContain('仅返回剧本');
    if (/^M\d+$/.test(message)) process.stdout.write(`Codex stream input: ${sent.userPrompt.includes(message) ? message : 'missing'}\n`);
    const events = modelOptions.onEvent.mock.calls.map(([e]) => e);
    expect(events.filter((e) => e.type === 'text.delta').map((e) => e.delta).join('')).toBe(message);
    expect(events.at(-1)).toEqual({ type: 'done', finishReason: 'stop' });
    expect(bridge.fetch).not.toHaveBeenCalled();
  });

  it('损坏引用、附件和工具提案均不发送，也不尝试其他厂商', async () => {
    for (const value of [ref + '~', 'codex-app-server/old', ref.replace('max', 'BAD')]) {
      expect(parseCodexTextRef(value)).toBeNull();
      expect(resolveAssistantModel('project', value)).toBeNull();
    }
    await expect(streamAssistantReply({ ...modelOptions, messages: [{ role: 'user', content: [
      { type: 'image_url', image_url: { url: 'https://invalid.example/' } },
    ] }] })).rejects.toThrow('仅支持文字');
    await expect(streamAssistantReply({ ...modelOptions, tools: [{ type: 'function',
      function: { name: 'draw', description: '', parameters: {} } }] })).rejects.toThrow('工具');
    expect(bridge.send).not.toHaveBeenCalled();
    expect(bridge.fetch).not.toHaveBeenCalled();
    expect(useAppStore.getState().activeRequestAbort).toBeNull();
  });
});
