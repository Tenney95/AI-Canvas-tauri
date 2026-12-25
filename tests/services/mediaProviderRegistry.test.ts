/**
 * mediaProviderRegistry — 回归测试：MediaProviderRegistry。
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  storeState: {
    config: {
      providers: {
        apimart: {
          name: 'APIMart',
          apiKey: 'secret',
          baseUrl: 'https://api.example/',
        },
      },
    },
    currentProjectId: 'project-1',
    nodes: [],
    updateNodeDataTransient: vi.fn(),
    showToast: vi.fn(),
  },
  generateApimartImagesBatch: vi.fn(),
  generateApimartVideo: vi.fn(),
  generateApimartSpeech: vi.fn(),
  getApimartAudioCapability: vi.fn(),
}));

vi.mock('../../src/store/useAppStore', () => ({
  useAppStore: { getState: () => mocks.storeState },
}));

vi.mock('../../src/services/ai/apimartGen', () => ({
  generateApimartImagesBatch: mocks.generateApimartImagesBatch,
  generateApimartVideo: mocks.generateApimartVideo,
}));

vi.mock('../../src/services/ai/apimartAudio', () => ({
  extractFlowMusicLyrics: vi.fn(),
  extractFlowMusicTrack: vi.fn(),
  generateApimartSpeech: mocks.generateApimartSpeech,
  getApimartAudioCapability: mocks.getApimartAudioCapability,
  queryApimartMusicTask: vi.fn(),
  submitFlowMusicGeneration: vi.fn(),
  submitFlowMusicLyrics: vi.fn(),
}));

import {
  MediaProviderRegistry,
  mediaProviderRegistry,
  type MediaProviderAdapter,
} from '../../src/services/ai/mediaProviderRegistry';

function imageAdapter(providerId: string): MediaProviderAdapter {
  return {
    providerId,
    capabilities: ['image'],
    generateImage: vi.fn().mockResolvedValue({
      requestedCount: 1,
      results: [{ url: 'https://cdn.example/image.png', width: 1, height: 1 }],
      failedCount: 0,
    }),
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.storeState.config.providers.apimart.apiKey = 'secret';
  mocks.storeState.config.providers.apimart.baseUrl = 'https://api.example/';
  mocks.generateApimartImagesBatch.mockResolvedValue({
    requestedCount: 2,
    results: [],
    failedCount: 2,
  });
  mocks.generateApimartVideo.mockResolvedValue({ url: 'https://cdn.example/video.mp4' });
  mocks.generateApimartSpeech.mockResolvedValue({ url: 'blob:audio' });
});

describe('MediaProviderRegistry', () => {
  it('registers GRSAI video while image generation keeps its existing contract', () => {
    expect(mediaProviderRegistry.getVideoAdapter('grsai')?.providerId).toBe('grsai');
    expect(mediaProviderRegistry.getImageAdapter('grsai')).toBeUndefined();
    expect(mediaProviderRegistry.getAudioAdapter('grsai')).toBeUndefined();
  });
  it('resolves only handlers declared by the provider capability contract', () => {
    const registry = new MediaProviderRegistry([imageAdapter('example')]);

    expect(registry.supports('example', 'image')).toBe(true);
    expect(registry.supports('example', 'video')).toBe(false);
    expect(registry.getImageAdapter('example')?.providerId).toBe('example');
    expect(registry.getVideoAdapter('example')).toBeUndefined();
  });

  it('rejects duplicate providers and mismatched capability declarations', () => {
    const registry = new MediaProviderRegistry([imageAdapter('example')]);

    expect(() => registry.register(imageAdapter('example'))).toThrow('已注册');
    expect(() => registry.register({
      providerId: 'broken',
      capabilities: ['video'],
      generateImage: vi.fn(),
    })).toThrow('capability 与 handler 不一致');
  });

  it('unregisters only the adapter instance returned by registration', () => {
    const registry = new MediaProviderRegistry();
    const unregister = registry.register(imageAdapter('temporary'));

    expect(registry.supports('temporary', 'image')).toBe(true);
    unregister();
    expect(registry.supports('temporary', 'image')).toBe(false);
  });

  it('registers APIMart as one adapter with all media capabilities', () => {
    expect(mediaProviderRegistry.supports('apimart', 'image')).toBe(true);
    expect(mediaProviderRegistry.supports('apimart', 'video')).toBe(true);
    expect(mediaProviderRegistry.supports('apimart', 'audio')).toBe(true);
  });

  it('resolves APIMart connection once and forwards cancellation, image quality and background', async () => {
    const signal = new AbortController().signal;
    const adapter = mediaProviderRegistry.getImageAdapter('apimart');

    await adapter?.generateImage({
      params: {
        prompt: 'raw prompt',
        model: 'apimart/image-model',
        provider: 'apimart',
        nodeId: 'image-node',
        imageSize: '2K',
        aspectRatio: '1:1',
        imageQuality: 'high',
        imageBackground: 'transparent',
      },
      prompt: 'resolved prompt',
      imageUrls: ['https://cdn.example/reference.png'],
      requestedCount: 2,
      signal,
    });

    expect(mocks.generateApimartImagesBatch).toHaveBeenCalledWith(
      'secret',
      'https://api.example',
      'image-model',
      'resolved prompt',
      '2K',
      '1:1',
      { width: 2048, height: 2048 },
      ['https://cdn.example/reference.png'],
      2,
      'image-node',
      signal,
      'high',
      'transparent',
      undefined,
    );
  });

  it('routes APIMart Seedance video through the registered video capability', async () => {
    const signal = new AbortController().signal;
    const adapter = mediaProviderRegistry.getVideoAdapter('apimart');

    await adapter?.generateVideo({
      params: {
        prompt: 'raw prompt',
        model: 'apimart/doubao-seedance-2.0',
        provider: 'apimart',
        nodeId: 'video-node',
        seedanceResolution: '1080p',
        seedanceRatio: '9:16',
        seedanceDuration: 8,
        generateAudio: true,
      },
      prompt: 'node-resolved prompt',
      resolveReferenceInput: vi.fn().mockResolvedValue({
        prompt: 'reference-resolved prompt',
        imageUrls: ['https://cdn.example/reference.png'],
        videoUrls: [],
        audioUrls: [],
        operation: 'image-to-video',
      }),
      signal,
    });

    expect(mocks.generateApimartVideo).toHaveBeenCalledWith(
      'secret',
      'https://api.example',
      'doubao-seedance-2.0',
      'reference-resolved prompt',
      'video-node',
      {
        resolution: '1080p',
        ratio: '9:16',
        duration: 8,
        generateAudio: true,
        imageUrls: ['https://cdn.example/reference.png'],
        firstFrameUrl: undefined,
        lastFrameUrl: undefined,
        imageWithRoles: [],
        videoUrls: [],
        audioUrls: [],
        operation: 'image-to-video',
      },
      signal,
      undefined,
    );
  });

  it('keeps legacy APIMart video generation for requests without video references', async () => {
    const resolveReferenceInput = vi.fn().mockResolvedValue({
      prompt: 'node-resolved prompt',
      imageUrls: [],
      videoUrls: [],
      audioUrls: [],
      operation: 'text-to-video',
    });
    const adapter = mediaProviderRegistry.getVideoAdapter('apimart');

    await adapter?.generateVideo({
      params: {
        prompt: 'raw prompt',
        model: 'apimart/legacy-video-model',
        provider: 'apimart',
      },
      prompt: 'node-resolved prompt',
      resolveReferenceInput,
    });

    expect(resolveReferenceInput).toHaveBeenCalledOnce();
    expect(mocks.generateApimartVideo).toHaveBeenCalledWith(
      'secret',
      'https://api.example',
      'legacy-video-model',
      'node-resolved prompt',
      undefined,
      {},
      undefined,
      undefined,
    );
  });

  it('rejects video references before submitting a legacy APIMart request', async () => {
    const adapter = mediaProviderRegistry.getVideoAdapter('apimart');

    await expect(adapter?.generateVideo({
      params: {
        prompt: 'restyle this clip',
        model: 'apimart/legacy-video-model',
        provider: 'apimart',
      },
      prompt: 'restyle this clip',
      resolveReferenceInput: vi.fn().mockResolvedValue({
        prompt: 'restyle this clip',
        imageUrls: [],
        videoUrls: ['https://cdn.example/reference.mp4'],
        audioUrls: [],
        operation: 'video-to-video',
      }),
    })).rejects.toThrow('暂不支持视频到视频生成');

    expect(mocks.generateApimartVideo).not.toHaveBeenCalled();
  });

  it('routes APIMart speech models through the registered audio capability', async () => {
    mocks.getApimartAudioCapability.mockReturnValue('speech');
    const signal = new AbortController().signal;
    const adapter = mediaProviderRegistry.getAudioAdapter('apimart');

    await adapter?.generateAudio({
      params: {
        prompt: 'raw prompt',
        model: 'apimart/gpt-4o-mini-tts',
        provider: 'apimart',
        audioVoice: 'nova',
        audioFormat: 'aac',
        audioSpeed: 1.25,
      },
      prompt: 'resolved speech',
      referenceAudioUrls: [],
      signal,
    });

    expect(mocks.generateApimartSpeech).toHaveBeenCalledWith(
      'secret',
      'https://api.example',
      {
        model: 'gpt-4o-mini-tts',
        input: 'resolved speech',
        voice: 'nova',
        format: 'aac',
        speed: 1.25,
      },
      signal,
      expect.any(Function),
    );
  });

  it('tells the user APIMart speech ignores connected voice references', async () => {
    mocks.getApimartAudioCapability.mockReturnValue('speech');
    const adapter = mediaProviderRegistry.getAudioAdapter('apimart');

    await adapter?.generateAudio({
      params: {
        prompt: 'raw prompt',
        model: 'apimart/gpt-4o-mini-tts',
        provider: 'apimart',
      },
      prompt: 'resolved speech',
      referenceAudioUrls: ['asset:///project/data/voice.mp3'],
    });

    expect(mocks.storeState.showToast).toHaveBeenCalledWith(
      expect.stringContaining('不支持音色参考'),
      'error',
    );
    // 不支持就不能编造入参：请求体保持原样
    expect(mocks.generateApimartSpeech).toHaveBeenCalledWith(
      'secret',
      'https://api.example',
      {
        model: 'gpt-4o-mini-tts',
        input: 'resolved speech',
        voice: 'alloy',
        format: 'wav',
        speed: 1,
      },
      undefined,
      expect.any(Function),
    );
  });

  it('keeps APIMart credential errors inside the adapter boundary', async () => {
    mocks.storeState.config.providers.apimart.apiKey = '';
    const adapter = mediaProviderRegistry.getAudioAdapter('apimart');

    await expect(adapter?.generateAudio({
      params: {
        prompt: 'speech',
        model: 'apimart/gpt-4o-mini-tts',
        provider: 'apimart',
      },
      prompt: 'speech',
      referenceAudioUrls: [],
    })).rejects.toThrow('未配置 apimart 的 API Key');
  });
});
