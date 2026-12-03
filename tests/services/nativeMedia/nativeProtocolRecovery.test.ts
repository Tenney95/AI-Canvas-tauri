/** 原生回执的新旧协议选择；不提交生成，也不读取用户配置。 */
import { webcrypto } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ModelExecutionProfile } from '../../../src/types/aiTypes';
import { resolveNativeRecoveryProtocol } from '../../../src/services/ai/nativeMedia/nativeProtocolRecovery';
import { RELAYON_MODEL_MANIFEST, getRelayonVideoRecoveryProfiles } from '../../../src/services/ai/providers/relayonModelManifest';
import { resolveModelExecutionProfile } from '../../../src/services/ai/modelProtocol';
import { getProviderDefinition } from '../../../src/services/ai/providerCatalogService';
import { createH3QuickAdaptTemplate } from '../../../src/services/ai/h3ModelCapabilities';
import { resolvePoll } from '../../../src/services/ai/modelProtocolPoll';
import { nativeProtocolTaskDigest, nativeProtocolQueryDigest, resolveNativeProtocolContext } from '../../../src/services/ai/nativeMedia/nativeModelProtocolTask';
import { projectModelSourceToken } from '../../../src/services/projectModelComparisonMaterial';
import { sha256BytesHex } from '../../../src/services/mediaDataUrl';

beforeEach(() => vi.stubGlobal('crypto', webcrypto));
afterEach(() => vi.unstubAllGlobals());

const modelId = 'sd-2.5-c1';
const currentProfile = RELAYON_MODEL_MANIFEST.find((model) => model.id === modelId)!.executionProfile!;
const current = resolveModelExecutionProfile(currentProfile)!;
const previousProfile = getRelayonVideoRecoveryProfiles(modelId, currentProfile).find((profile) => {
  const protocol = resolveModelExecutionProfile(profile)!;
  return protocol.poll!.response.result?.urlPath === 'url';
})!;
const previous = resolveModelExecutionProfile(previousProfile)!;

function tianheJsonProfile(seconds: '{{duration}}' | '{{durationText}}'): ModelExecutionProfile {
  return { preset: 'custom', protocol: {
    version: 2, mode: 'async', auth: { type: 'bearer' },
    submit: {
      method: 'POST', path: '/v1/videos', pathMode: 'origin', bodyEncoding: 'json', maxBodyBytes: 64 * 1024 * 1024,
      body: {
        model: '{{model}}', prompt: '{{prompt}}', seconds, size: '{{seedanceResolution}}',
        metadata: { ratio: '{{aspectRatio}}', content: '{{seedanceContent}}' },
      },
    },
    response: { type: 'json', taskIdPath: 'id', errorPath: 'error.message' },
    poll: {
      method: 'GET', path: '/v1/videos/{{submit.id}}', pathMode: 'origin', intervalMs: 10_000, maxDurationMs: 1_200_000,
      response: {
        statusPath: 'status', successValues: ['completed'], failureValues: ['failed', 'cancelled'],
        errorPath: 'error.message', progressPath: 'progress',
        result: { download: { method: 'GET', path: '/v1/videos/{{submit.id}}/content', pathMode: 'origin' }, mimeType: 'video/mp4' },
      },
    },
  } };
}

describe('原生回执按冻结摘要选择协议', () => {
  it.each(['MiniMax-H3-Ref2VA', 'MiniMax-H3-FL2VA'])('天河 %s 的画布和剪辑回执都按原合同续查', async (id) => {
    const saved = createH3QuickAdaptTemplate('h3-standard', 'minimax').executionProfile;
    const oldPoll = saved.protocol!.poll!;
    oldPoll.intervalMs = 10_000;
    oldPoll.maxDurationMs = 1_200_000;
    const latest = getProviderDefinition('tianhe')!.models!.find((model) => model.id === id)!.executionProfile!;
    expect(latest.protocol?.submit).toMatchObject({ bodyEncoding: 'multipart', body: { seconds: '{{durationText}}' } });
    const profiles = [saved, tianheJsonProfile('{{duration}}'), tianheJsonProfile('{{durationText}}'), latest];
    const protocols = profiles.map((profile) => resolveModelExecutionProfile(profile)!);
    // 三个 /v1 版本查同一个地址，完整摘要还能区分 JSON、表单和原来的秒数类型。
    const queries = await Promise.all(protocols.slice(1).map((protocol) => nativeProtocolQueryDigest(id, protocol)));
    expect(new Set(queries).size).toBe(1);
    const digests = await Promise.all(protocols.map((protocol) => nativeProtocolTaskDigest(id, protocol)));
    expect(new Set(digests).size).toBe(4);
    for (const [index, original] of protocols.entries()) {
      const queryDigest = await nativeProtocolQueryDigest(id, original);
      const editorDigest = await sha256BytesHex(new TextEncoder().encode(projectModelSourceToken(original)));
      for (const profile of profiles) {
        const receipt = { catalogId: 'tianhe', modelId: id, profile, queryDigest };
        expect(await resolveNativeRecoveryProtocol({ ...receipt, protocolDigest: digests[index] })).toEqual(original);
        expect(await resolveNativeRecoveryProtocol({ ...receipt, digestKind: 'protocol',
          requireFullDigest: true, protocolDigest: editorDigest })).toEqual(original);
      }
      const baseUrl = 'https://hcc-chat.shuzhisuanwang.com/v1/';
      const poll = resolvePoll(baseUrl, original.poll!, original.auth, resolveNativeProtocolContext(original, 'original-task'));
      if (original !== protocols[0]) {
        expect(poll.url).toBe('https://hcc-chat.shuzhisuanwang.com/v1/videos/original-task');
        expect(poll.resultDownload?.url).toBe('https://hcc-chat.shuzhisuanwang.com/v1/videos/original-task/content');
      } else {
        expect(poll.url).toBe('https://hcc-chat.shuzhisuanwang.com/v2/query/video_generation/original-task');
        expect(poll.resultDownload).toBeUndefined();
      }
    }
    const custom = structuredClone(saved);
    custom.protocol!.poll!.path = '/my-tasks/{{submit.task_id}}';
    const digest = digests[3];
    expect(await resolveNativeRecoveryProtocol({ catalogId: 'tianhe', modelId: id, profile: custom, protocolDigest: digest })).toBeUndefined();
    expect(await resolveNativeRecoveryProtocol({ catalogId: 'custom-openai', modelId: id, profile: saved, protocolDigest: digest })).toBeUndefined();
  });

  it.each([previousProfile, currentProfile])('原提交的 URL 合同不会被新版 /content 覆盖', async (profile) => {
    const protocol = await resolveNativeRecoveryProtocol({ modelId, profile, catalogId: 'relayonapi',
      protocolDigest: await nativeProtocolTaskDigest(modelId, previous),
      queryDigest: await nativeProtocolQueryDigest(modelId, previous) });
    expect(protocol).toEqual(previous);
    expect(protocol!.poll!.response.result).not.toHaveProperty('download');
    const poll = resolvePoll('https://relayonapi.com/v1', protocol!.poll!, protocol!.auth,
      resolveNativeProtocolContext(protocol!, 'original-task', { submit: { id: 'original-task' } }));
    expect(poll.url).toBe('https://relayonapi.com/v1/videos/original-task');
  });

  it('保存配置仍是旧模板时，新提交冻结的新版协议可以重启续查', async () => {
    const before = structuredClone(previousProfile);
    const protocol = await resolveNativeRecoveryProtocol({ modelId, profile: previousProfile, catalogId: 'relayonapi',
      protocolDigest: await nativeProtocolTaskDigest(modelId, current),
      queryDigest: await nativeProtocolQueryDigest(modelId, current) });
    expect(protocol).toEqual(current);
    expect(protocol!.poll!.response.result?.download?.path).toBe('/videos/{{submit.id}}/content');
    expect(previousProfile).toEqual(before);
  });

  it('自定义协议和其他渠道不能借官方新旧目录绕过原摘要', async () => {
    const custom = structuredClone(previousProfile);
    custom.protocol!.poll!.path += '?custom=true';
    const expected = { protocolDigest: await nativeProtocolTaskDigest(modelId, current),
      queryDigest: await nativeProtocolQueryDigest(modelId, current) };
    expect(await resolveNativeRecoveryProtocol({ modelId, profile: custom, catalogId: 'relayonapi', ...expected })).toBeUndefined();
    expect(await resolveNativeRecoveryProtocol({ modelId, profile: previousProfile, catalogId: 'custom-openai', ...expected })).toBeUndefined();
    expect(await resolveNativeRecoveryProtocol({ modelId: 'other-model', profile: currentProfile, catalogId: 'relayonapi', ...expected })).toBeUndefined();
  });

  it('普通媒体保留既有查询摘要兜底，剪辑仍要求完整协议摘要', async () => {
    const custom: ModelExecutionProfile = structuredClone(currentProfile);
    custom.protocol!.submit.body = { model: '{{model}}', prompt: '{{prompt}}' };
    const queryDigest = await nativeProtocolQueryDigest(modelId, current);
    const protocol = await resolveNativeRecoveryProtocol({ modelId, profile: custom,
      protocolDigest: await nativeProtocolTaskDigest(modelId, current), queryDigest });
    expect(protocol).toEqual(resolveModelExecutionProfile(custom));
    const editorDigest = await sha256BytesHex(new TextEncoder().encode(projectModelSourceToken(current)));
    expect(await resolveNativeRecoveryProtocol({ modelId, profile: custom,
      protocolDigest: editorDigest, queryDigest, digestKind: 'protocol', requireFullDigest: true })).toBeUndefined();
    expect(await resolveNativeRecoveryProtocol({ modelId, profile: previousProfile, catalogId: 'relayonapi',
      protocolDigest: editorDigest, queryDigest, digestKind: 'protocol', requireFullDigest: true })).toEqual(current);
  });
});
