import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { DramaCharacter } from '../../src/types/dramaAssets';
import type { StreamingCallOptions } from '../../src/services/ai/assistantStream';
import { GENERAL_ASSISTANT_SCOPE_ID } from '../../src/services/chat/assistantScope';
import { generateCharacterVoicePrompt } from '../../src/services/characterVoicePrompt';

const mocks = vi.hoisted(() => ({ resolveModel: vi.fn(), stream: vi.fn() }));
vi.mock('../../src/services/ai/assistantStream', () => ({
  resolveAssistantModel: mocks.resolveModel,
  streamAssistantReply: mocks.stream,
}));

const character: DramaCharacter = {
  id: 'paper', key: 'paper', kind: 'character', name: '黑白', identity: '纸人', summary: '在树冠观察动静',
  visualNotes: '两色折纸', importance: 'supporting', confirmed: true, createdAt: 1, updatedAt: 1, source: 'manual',
  imageUrl: 'asset://localhost/reference.png',
};

beforeEach(() => {
  vi.resetAllMocks();
  mocks.resolveModel.mockReturnValue({ selectionId: 'text-model' });
});

describe('角色音色提示词', () => {
  it.each([['project-1', 'project-1'], [undefined, GENERAL_ASSISTANT_SCOPE_ID]])(
    '用对应作用域的文本模型，且只发送角色文字（%s）', async (projectId, scope) => {
      mocks.stream.mockImplementation(async (request: StreamingCallOptions) => {
        expect(request).toMatchObject({ projectId: scope, tools: [], trackAbort: false,
          resolveVisualReferences: false, sensitive: true });
        expect(request.userMessage).toContain('身份：纸人');
        expect(request.userMessage).not.toContain('reference.png');
        request.onEvent({ type: 'done', finishReason: 'stop' });
        return '  气声轻薄、短句停顿清晰。  ';
      });
      await expect(generateCharacterVoicePrompt(character, projectId, new AbortController().signal))
        .resolves.toEqual({ status: 'generated', text: '气声轻薄、短句停顿清晰。' });
      expect(mocks.resolveModel).toHaveBeenCalledOnce();
      expect(mocks.resolveModel).toHaveBeenCalledWith(scope);
    },
  );

  it('保留已有文字，模型不可用时不提交文本请求', async () => {
    const signal = new AbortController().signal;
    await expect(generateCharacterVoicePrompt({ ...character, voiceNotes: '低声短促' }, 'project-1', signal))
      .resolves.toEqual({ status: 'existing' });
    expect(mocks.resolveModel).not.toHaveBeenCalled();
    mocks.resolveModel.mockReturnValue(null);
    await expect(generateCharacterVoicePrompt(character, 'project-1', signal)).resolves.toEqual({ status: 'unavailable' });
    expect(mocks.stream).not.toHaveBeenCalled();
  });

  it('接受文本模型在 20 秒后正常返回的音色提示词', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const timeout = vi.spyOn(AbortSignal, 'timeout').mockImplementation((duration) => {
      const deadline = new AbortController();
      setTimeout(() => deadline.abort(new DOMException('请求超时', 'TimeoutError')), duration);
      return deadline.signal;
    });
    try {
      const text = '音高偏低，清晰咬字，短句之间稍作停顿。';
      mocks.stream.mockImplementation((request: StreamingCallOptions) => new Promise<string>((resolve, reject) => {
        const onAbort = () => {
          clearTimeout(replyTimer);
          reject(request.signal?.reason);
        };
        const replyTimer = setTimeout(() => {
          request.signal?.removeEventListener('abort', onAbort);
          request.onEvent({ type: 'done', finishReason: 'stop' });
          resolve(text);
        }, 20_000);
        request.signal?.addEventListener('abort', onAbort, { once: true });
      }));

      const result = generateCharacterVoicePrompt(character, 'project-1', new AbortController().signal);
      await vi.advanceTimersByTimeAsync(20_000);
      expect(mocks.stream).toHaveBeenCalledOnce();
      await expect(result).resolves.toEqual({ status: 'generated', text });
    } finally {
      timeout.mockRestore();
      vi.useRealTimers();
    }
  });

  it('丢弃中途截断的文本，取消后不返回可写入的提示词', async () => {
    const controller = new AbortController();
    mocks.stream.mockImplementationOnce(async (request: StreamingCallOptions) => {
      request.onEvent({ type: 'done', finishReason: 'length' });
      return '低而';
    });
    await expect(generateCharacterVoicePrompt(character, 'project-1', controller.signal)).resolves.toEqual({ status: 'failed' });
    mocks.stream.mockImplementationOnce(async (request: StreamingCallOptions) => {
      controller.abort();
      request.onEvent({ type: 'done', finishReason: 'stop' });
      return '取消后才返回的文本';
    });
    await expect(generateCharacterVoicePrompt(character, 'project-1', controller.signal)).rejects.toHaveProperty('name', 'AbortError');
  });
});
