import { describe, expect, it, vi } from 'vitest';
import { useAppStore } from '../../src/store/useAppStore';
import type { MediaReference } from '../../src/types/aiTypes';
import { generateImage } from '../../src/services/ai/generateImage';
import { generateVideo } from '../../src/services/ai/generateVideo';
import * as protocol from '../../src/services/ai/modelProtocol';
import * as frames from '../../src/services/ai/nativeMedia/nativeVideoImageReference';
import { IMAGINEART_BASE_URL, IMAGINEART_MODEL_MANIFEST } from '../../src/services/ai/providers/imagineartModelManifest';
import * as files from '../../src/services/fileService';
import { submitNativeEditorTransition } from '../../src/services/nativeEditorTransitionService';
import * as upload from '../../src/services/uploadService';
import { jsonResponse, setupTransportFixture } from './modelRequestTransport/transportFixture';

const transport = vi.hoisted(() => ({ corsSafeFetch: vi.fn(), logAiResponse: vi.fn() }));
vi.mock('../../src/services/ai/httpTransport', () => transport);
vi.mock('@tauri-apps/plugin-fs', async (original) => ({
  ...await original<typeof import('@tauri-apps/plugin-fs')>(), stat: async () => ({ size: 1 }),
}));
setupTransportFixture(transport.corsSafeFetch);

const first = 'https://images.example/first.png?signature=fixture';
const last = 'https://images.example/last.png';
const local = 'data:image/png;base64,AQ==';
const insecure = 'http://images.example/frame.png';
const probe = process.env.AC64_PROBE || '镜头缓慢推进';
const frame = (role: MediaReference['role'], url: string): MediaReference => ({ kind: 'image', origin: 'connection', role, url });

function configure(id: string) {
  const selected = IMAGINEART_MODEL_MANIFEST.find((item) => item.id === id)!;
  const connectionId = 'imagineart-fixture';
  useAppStore.getState().saveProviderConfig(connectionId, {
    catalogId: 'imagineart', name: 'ImagineArt', baseUrl: IMAGINEART_BASE_URL, apiKey: 'fixture-key', selectedModels: [selected],
  });
  const model = useAppStore.getState().config.generalModels!.find((item) => item.providerConfigId === connectionId)!;
  const url = selected.category === 'video' ? 'https://cdn.example/out.mp4' : 'https://cdn.example/out.png';
  transport.corsSafeFetch.mockResolvedValueOnce(jsonResponse({ data: { id: 'gen_test', status: 'pending' } }))
    .mockResolvedValueOnce(jsonResponse({ data: { status: 'completed', [selected.category + 's']: [{ url }] } }));
  return { provider: 'general', model: 'general/' + model.id, prompt: '镜头推近' };
}

function submittedInput() {
  expect(transport.corsSafeFetch).toHaveBeenCalledTimes(2);
  const [submit, poll] = transport.corsSafeFetch.mock.calls;
  expect(submit[1].method).toBe('POST');
  expect(poll[0]).toBe(IMAGINEART_BASE_URL + '/generations/gen_test/status');
  return JSON.parse(String(submit[1].body)).input;
}

describe('ImagineArt 画布生成', () => {
  it.each(['480p', '720p', '1080p'])('旧节点档位 %s 按清单的大小写发包', async (seedanceResolution) => {
    await generateVideo({ ...configure('happy-wan'), seedanceResolution });
    expect(submittedInput().resolution).toBe(seedanceResolution.toUpperCase());
  });

  it('2160p 仍在提交前拒绝', async () => {
    await expect(generateVideo({ ...configure('happy-wan'), seedanceResolution: '2160p' }))
      .rejects.toMatchObject({ code: 'UNSUPPORTED_RESOLUTION' });
    expect(transport.corsSafeFetch).not.toHaveBeenCalled();
  });

  it('仅首帧保留 HTTPS 签名，省略尾帧 ' + probe, async () => {
    await generateVideo({ ...configure('happy-wan-frames'), seedanceResolution: '720p', prompt: probe,
      referenceMedia: [frame('first_frame', first)] });
    const input = submittedInput();
    expect(input).toMatchObject({ prompt: probe, resolution: '720P', image_url: first });
    expect(input).not.toHaveProperty('end_image_url');
  });

  it('同一张图兼作首尾帧时只上传一次，保留两个角色', async () => {
    const resolve = vi.spyOn(upload, 'resolveMediaReferenceUrl').mockResolvedValue(first);
    await generateVideo({ ...configure('happy-wan-frames'), referenceMedia: [
      frame('first_frame', local), frame('last_frame', local),
    ] });
    expect(resolve).toHaveBeenCalledTimes(1);
    expect(submittedInput()).toMatchObject({ image_url: first, end_image_url: first });
  });

  it.each([
    { label: '无帧', references: [] },
    { label: '仅尾帧', references: [frame('last_frame', local)] },
    { label: '重复首帧', references: [frame('first_frame', local), frame('first_frame', last)] },
    { label: '重复尾帧', references: [frame('last_frame', local), frame('last_frame', last)] },
    { label: '普通参考图', references: [frame('reference', local)] },
  ])('$label 在上传和提交前拒绝', async ({ references }) => {
    const resolve = vi.spyOn(upload, 'resolveMediaReferenceUrl').mockResolvedValue(first);
    await expect(generateVideo({ ...configure('happy-wan-frames'), referenceMedia: references })).rejects.toThrow(/首帧|尾帧|参考/);
    expect(resolve).not.toHaveBeenCalled();
    expect(transport.corsSafeFetch).not.toHaveBeenCalled();
  });

  it.each(['Edit', 'Frames'])('%s 保留直链和本地图床结果的顺序', async (kind) => {
    const resolve = vi.spyOn(upload, 'resolveMediaReferenceUrl').mockImplementation(async (url) => url === local ? last : url);
    if (kind === 'Edit') {
      await generateImage({ ...configure('imagineart-2.0-edit'), image_urls: [first, local] });
      expect(submittedInput().image_urls).toEqual([first, last]);
    } else {
      await generateVideo({ ...configure('happy-wan-frames'), referenceMedia: [frame('first_frame', first), frame('last_frame', local)] });
      expect(submittedInput()).toMatchObject({ image_url: first, end_image_url: last });
    }
    expect(resolve).toHaveBeenCalledWith(local, expect.objectContaining({ provider: 'imagineart-fixture' }));
  });

  it.each(['Edit', 'Frames'])('%s 拒绝 HTTP 直链及图床返回的 HTTP 或本地地址', async (kind) => {
    const params = configure(kind === 'Edit' ? 'imagineart-2.0-edit' : 'happy-wan-frames');
    const generate = (url: string) => kind === 'Edit' ? generateImage({ ...params, image_urls: [url] })
      : generateVideo({ ...params, referenceMedia: [frame('first_frame', url)] });
    const resolve = vi.spyOn(upload, 'resolveMediaReferenceUrl').mockResolvedValue(insecure);
    await expect(generate(insecure)).rejects.toThrow(/HTTPS/);
    expect(resolve).not.toHaveBeenCalled();
    await expect(generate(local)).rejects.toThrow(/HTTPS/);
    resolve.mockResolvedValue(local);
    await expect(generate(local)).rejects.toThrow(/HTTPS/);
    expect(transport.corsSafeFetch).not.toHaveBeenCalled();
  });
});

describe('ImagineArt 原生剪辑转场', () => {
  it.each([insecure, last])('图床尾帧 %s 在创建原生任务前检查', async (end) => {
    const params = configure('happy-wan-frames');
    const projectId = 'p2-11111111-1111-4111-8111-111111111111', canvasId = 'c2-22222222-2222-4222-8222-222222222222';
    useAppStore.setState({ currentProjectId: canvasId, projectLoadStatus: 'ready',
      projectExecutionContext: { kind: 'canvas', schemaVersion: 2, modelGeneration: 1,
        projectId, canvasId, projectEpoch: 1, canvasEpoch: 1, canvasRevision: 0, episodeId: null, runtimeEpoch: 'run' },
      nodes: [{ id: 'anchor', type: 'ai-video', position: { x: 0, y: 0 },
        data: { type: 'ai-video', label: '原视频', role: 'source', status: 'success' } }],
    });
    vi.spyOn(files, 'getProjectDataDir').mockResolvedValue('/project');
    vi.spyOn(frames, 'readNativeVideoImageReference').mockImplementation(async (_, ref) => Uint8Array.of(ref.sha256[0] === 'a' ? 1 : 2));
    const resolve = vi.spyOn(upload, 'resolveMediaReferenceUrl').mockResolvedValueOnce(first).mockResolvedValueOnce(end);
    // 截停在请求构造处，禁止创建真实账本或提交媒体。
    const build = vi.spyOn(protocol, 'buildModelProtocolRequest').mockImplementation(() => { throw new Error('停止于建账前'); });
    const request = submitNativeEditorTransition({ ...params, requestId: 'transition', beforeClipId: 'clip',
      firstFrameUrl: first, lastFrameUrl: last, firstFrameFilePath: '/project/media/' + 'a'.repeat(64) + '.png',
      lastFrameFilePath: '/project/media/' + 'b'.repeat(64) + '.png' }, 'anchor');
    await expect(request).rejects.toThrow(end === last ? /停止于建账前/ : /HTTPS/);
    expect(resolve).toHaveBeenCalledTimes(2);
    if (end === last) expect(build.mock.calls[0][0].variables).toMatchObject({ firstImage: first, lastImage: last });
    else expect(build).not.toHaveBeenCalled();
    expect(transport.corsSafeFetch).not.toHaveBeenCalled();
  });
});
