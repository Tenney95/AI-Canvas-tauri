import { describe, expect, it, vi } from 'vitest';
import { generateAudio } from '../../src/services/ai/generateAudio';
import { resolveAudioParameterCapability } from '../../src/services/ai/mediaModelCapabilities';
import { validateModelExecutionProtocol } from '../../src/services/ai/modelProtocol';
import { NEXT_ROUTER_AUDIO_MODELS } from '../../src/services/ai/providers/nextRouterAudio';
import { useAppStore } from '../../src/store/useAppStore';
import { jsonResponse, setupTransportFixture } from './modelRequestTransport/transportFixture';

const http = vi.hoisted(() => ({ corsSafeFetch: vi.fn(), logAiResponse: vi.fn(), logAiRequest: vi.fn() }));
vi.mock('../../src/services/ai/httpTransport', () => http);
setupTransportFixture(http.corsSafeFetch);

const origin = 'https://api.openai-next.com';
const task = `audio-${process.env.NEXT_ROUTER_AUDIO_NONCE || crypto.randomUUID()}`;
const track = `https://cdn.example/${task}.mp3`;

function configure(id: string, catalogId = 'next-router') {
  const model = NEXT_ROUTER_AUDIO_MODELS.find((item) => item.id === id);
  expect(model?.category).toBe('audio');
  useAppStore.setState((state) => ({ config: {
    ...state.config,
    providers: { demo: { name: '音频连接', apiKey: 'audio-fixture', baseUrl: origin + '/v1', catalogId } },
    generalModels: [{ id, modelId: id, name: id, category: 'audio', providerConfigId: 'demo',
      executionProfile: structuredClone(model!.executionProfile) }],
  } }));
  return { model: 'general/' + id, provider: 'general', prompt: '钢琴伴奏' };
}

function submitted(path: string) {
  const [url, init] = http.corsSafeFetch.mock.calls[0];
  expect(url).toBe(origin + path);
  expect(init.method).toBe('POST');
  expect(new Headers(init.headers).get('Authorization')).toBe('Bearer audio-fixture');
  return JSON.parse(init.body);
}

describe('Next Router 音频', () => {
  it('仅包含已核对的五个 API 站音频合同', () => {
    expect(NEXT_ROUTER_AUDIO_MODELS.map((item) => item.id).sort()).toEqual([
      'eleven_v4', 'muse-podcast', 'qwen3-tts-flash', 'suno-v6.1', 'tts-1-hd',
    ]);
    for (const model of NEXT_ROUTER_AUDIO_MODELS) {
      expect(model.provider).toBe('next-router');
      expect(validateModelExecutionProtocol(model.executionProfile!.protocol!)).toEqual([]);
    }
  });

  it('TTS-1 HD 按实际音频格式落盘，Qwen 仅传文本和音色', async () => {
    const response = () => new Response(new Uint8Array([73, 68, 51, 4]), { headers: { 'Content-Type': 'audio/mpeg' } });
    http.corsSafeFetch.mockResolvedValueOnce(response());
    const request = configure('tts-1-hd');
    expect(resolveAudioParameterCapability(request.model, request.provider, useAppStore.getState().config))
      .toMatchObject({ kind: 'speech', defaultVoice: 'alloy', defaultFormat: 'mp3' });
    await expect(generateAudio({ ...request, audioVoice: 'nova', audioSpeed: 1.25 })).resolves.toMatchObject({
      format: 'mp3', bytes: new Uint8Array([73, 68, 51, 4]),
    });
    expect(submitted('/v1/audio/speech')).toEqual({ model: 'tts-1-hd', input: request.prompt, voice: 'nova',
      speed: 1.25, response_format: 'mp3' });
    expect(http.corsSafeFetch).toHaveBeenCalledOnce();
    http.corsSafeFetch.mockClear().mockResolvedValueOnce(response());
    await generateAudio(configure('qwen3-tts-flash'));
    expect(submitted('/v1/audio/speech')).toEqual({ model: 'qwen3-tts-flash', input: request.prompt, voice: 'Cherry' });
  });

  it.each([
    { id: 'eleven_v4', path: '/elevenlabs/v1/tasks', poll: '/elevenlabs/v1/tasks/', extra: { audioVoice: 'custom-id', audioSpeed: 0.9 },
      body: { model: 'eleven_v4/text-to-speech', input: { voice_id: 'custom-id', text: '钢琴伴奏', voice_settings: { speed: 0.9 } } },
      receipt: { data: { task_id: task } }, result: { status: 'completed', outputs: [track] } },
    { id: 'muse-podcast', path: '/v1/videos', poll: '/v1/videos/', extra: {},
      body: { model: 'muse-podcast', prompt: '钢琴伴奏' },
      receipt: { id: task }, result: { status: 'completed', video_url: track } },
    ...[false, true].map((lyrics) => ({
      id: 'suno-v6.1', path: '/suno-music/submit/music', poll: '/suno-music/fetch/',
      extra: lyrics ? { musicTitle: '归途', musicLyrics: '灯火阑珊' } : {},
      body: { model: 'suno-v6.1', ...(lyrics ? { input_type: '20', prompt: '灯火阑珊', tags: '钢琴伴奏', title: '归途' }
        : { input_type: '10', gpt_description_prompt: '钢琴伴奏' }) },
      receipt: { code: 'success', data: task },
      result: { data: { status: 'SUCCESS', data: { clips: [{ audio_url: track }, { audio_url: 'https://cdn.example/other.mp3' }] } } },
    })),
  ])('$id 提交、同源查询并交付第一条音频 #%#', async ({ id, path, poll, extra, body, receipt, result }) => {
    http.corsSafeFetch.mockResolvedValueOnce(jsonResponse(receipt)).mockResolvedValueOnce(jsonResponse(result));
    const audio = await generateAudio({ ...configure(id), ...extra });
    expect(audio.url).toBe(track);
    expect(submitted(path)).toEqual(body);
    expect(http.corsSafeFetch).toHaveBeenCalledTimes(2);
    expect(http.corsSafeFetch.mock.calls[1][0]).toBe(origin + poll + task);
    expect(http.corsSafeFetch.mock.calls[1][1].method).toBe('GET');
    if (process.env.NEXT_ROUTER_AUDIO_NONCE) console.info(id, audio.url);
  });

  it('从语音或音乐切换到播客时只传主题，忽略节点保留的隐藏参数', async () => {
    http.corsSafeFetch.mockResolvedValueOnce(jsonResponse({ id: task }))
      .mockResolvedValueOnce(jsonResponse({ status: 'completed', video_url: track }));
    const params = configure('muse-podcast');
    await generateAudio({ ...params, audioVoice: 'nova', audioFormat: 'mp3', musicTitle: '旧标题',
      musicBpm: 100, musicDuration: 60, autoGenerateLyrics: true });
    expect(submitted('/v1/videos')).toEqual({ model: 'muse-podcast', prompt: params.prompt });
  });

  it('不向同名自定义连接或用户修改过的合同注入音色', () => {
    const cap = () => resolveAudioParameterCapability('general/tts-1-hd', 'general', useAppStore.getState().config);
    configure('tts-1-hd', 'custom-openai');
    expect(cap()).toBeUndefined();
    configure('tts-1-hd');
    useAppStore.getState().config.generalModels![0].executionProfile!.protocol!.submit.path = '/custom';
    expect(cap()).toBeUndefined();
  });

  it('错误的语音参数、参考素材和过长歌词均在提交前拒绝', async () => {
    await expect(generateAudio({ ...configure('tts-1-hd'), audioVoice: 'Cherry' })).rejects.toThrow('音色');
    await expect(generateAudio({ ...configure('qwen3-tts-flash'), audioSpeed: 2 })).rejects.toThrow('语速');
    await expect(generateAudio({ ...configure('eleven_v4'), prompt: 'a'.repeat(5001) })).rejects.toThrow('5000');
    await expect(generateAudio({ ...configure('suno-v6.1'), musicTitle: '测试', musicLyrics: 'a'.repeat(3001) })).rejects.toThrow('3000');
    await expect(generateAudio({ ...configure('muse-podcast'), prompt: '旁白 @asset{references%2Fvoice.mp3}' })).rejects.toThrow('参考素材');
    expect(http.corsSafeFetch).not.toHaveBeenCalled();
    expect(globalThis.fetch).not.toHaveBeenCalled();
  });

  it('Suno 明确失败后不重投', async () => {
    http.corsSafeFetch.mockResolvedValueOnce(jsonResponse({ code: 'success', data: task }))
      .mockResolvedValueOnce(jsonResponse({ data: { status: 'FAILURE', fail_reason: '本次未通过' } }));
    await expect(generateAudio(configure('suno-v6.1'))).rejects.toThrow('本次未通过');
    expect(http.corsSafeFetch.mock.calls.map(([, init]) => init.method)).toEqual(['POST', 'GET']);
  });
});
