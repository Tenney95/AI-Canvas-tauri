import { webcrypto } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { getVideoDownloadAlternate } from '../../src/services/ai/modelProtocolPoll';
import { runConfiguredModelProtocol } from '../../src/services/ai/modelProtocolRuntime';
import { parseModelExecutionProtocol } from '../../src/services/ai/modelProtocolValidation';
import { captureNativeProtocolContext, nativeProtocolQueryDigest, nativeProtocolTaskDigest } from '../../src/services/ai/nativeMedia/nativeModelProtocolTask';
import { captureNativeQueryContractId, nativeQueryCredentialProof, resolveNativeQueryContract } from '../../src/services/ai/nativeMedia/nativeProtocolRecovery';
import { resumeNativeVolcengineTask } from '../../src/services/ai/nativeMedia/nativeVolcengineRecovery';
import * as messages from '../../src/services/ai/nativeMedia/nativeMediaMessages';
import * as persistence from '../../src/services/ai/nativeMedia/nativeMediaResultPersistence';
import * as submission from '../../src/services/ai/nativeMedia/nativeVideoSubmission';
import {
  getRelayonVideoRecoveryProfiles, RELAYON_MODEL_MANIFEST, RELAYON_VIDEO_MODEL_IDS, resolveRelayonVideoExecutionProfile,
} from '../../src/services/ai/providers/relayonModelManifest';
import * as fsCore from '../../src/services/fs/core';
import * as collection from '../../src/services/indexedDb/nativeMediaCollectionRepository';
import * as tasks from '../../src/services/indexedDb/nativeMediaTaskRepository';
import { useAppStore } from '../../src/store/useAppStore';
import { jsonResponse, setupTransportFixture } from './modelRequestTransport/transportFixture';

const transport = vi.hoisted(() => ({ corsSafeFetch: vi.fn(), logAiResponse: vi.fn() }));
vi.mock('../../src/services/ai/httpTransport', () => transport);
const http = transport.corsSafeFetch;
setupTransportFixture(http);
beforeEach(() => {
  vi.stubGlobal('crypto', webcrypto);
  vi.spyOn(fsCore, 'isTauriEnv').mockReturnValue(true);
});
afterEach(() => { vi.unstubAllGlobals(); });

const catalog = 'relayonapi', providerConfigId = 'relayon-fixture', apiKey = 'fixture-original';
const baseUrl = 'https://api.relayonapi.com/v1', taskId = process.env.RELAYON_TEST_NONCE || 'video_12';
const query = baseUrl + '/videos/' + taskId, output = 'https://media.example/12.mp4?signature=temporary';
const completed = { status: 'completed', id: taskId, video_url: output };
const requests = () => http.mock.calls.map(([url, init]) => [init.method, url]);

async function reopen(modelId: string, legacy?: 'url' | 'multipart') {
  const selected = RELAYON_MODEL_MANIFEST.find((item) => item.id === modelId)!;
  const profile = legacy === 'multipart' ? resolveRelayonVideoExecutionProfile(modelId, selected.executionProfile,
    { referenceImageUrls: ['relayon-file:0:image/png'] }, true)
    : legacy === 'url' ? getRelayonVideoRecoveryProfiles(modelId, selected.executionProfile).find((item) =>
      parseModelExecutionProtocol(item.protocol!).poll?.response.result?.urlPath === 'url') : selected.executionProfile;
  const protocol = parseModelExecutionProtocol(profile!.protocol!);
  const digest = await nativeProtocolQueryDigest(modelId, protocol);
  const operationId = crypto.randomUUID();
  const serverId = legacy ? undefined : await captureNativeQueryContractId(catalog, 'video', modelId, digest);
  const canvas = { kind: 'canvas' as const, schemaVersion: 2 as const, modelGeneration: 1 as const, runtimeEpoch: 'new-runtime',
    projectId: 'p2-' + crypto.randomUUID(), canvasId: 'c2-' + crypto.randomUUID(),
    canvasEpoch: 0, projectEpoch: 0, canvasRevision: 1, episodeId: null };
  const record: tasks.NativeMediaTaskRecord = {
    kind: 'native-media-task-v1', projectId: 'media-task:' + operationId, ownerProjectId: canvas.projectId, operationId,
    canvasId: canvas.canvasId, episodeId: null, canvasEpoch: 0, projectEpoch: 0, sourceCanvasRevision: 1,
    nodeId: 'node-12', fingerprintScheme: 'media-input-v3', inputFingerprint: 'a'.repeat(64), providerConfigId, providerBase: baseUrl,
    modelRef: 'general/original', protocolDigest: await nativeProtocolTaskDigest(modelId, protocol), category: 'video',
    submissionKind: 'async', status: 'submitted', remoteTaskId: taskId, pollContext: captureNativeProtocolContext(protocol, { id: taskId }),
    lease: crypto.randomUUID(), revision: 1, createdAt: 1, updatedAt: 1,
    recovery: { kind: 'general-protocol', modelId, digest,
      ...(serverId ? { serverId, credentialProof: await nativeQueryCredentialProof(operationId, providerConfigId, apiKey) } : {}) },
  };
  const commit = vi.fn().mockResolvedValue(undefined);
  const model = { id: 'original', providerConfigId, modelId, name: selected.name,
    category: 'video' as const, executionProfile: selected.executionProfile };
  const connect = (key: string) => useAppStore.setState(({ config }) => ({
    currentProjectId: canvas.canvasId, projectLoadStatus: 'ready', projectExecutionContext: canvas, commitNativeMediaResult: commit,
    config: { ...config, generalModels: [model],
    providers: { [providerConfigId]: { name: '万象', catalogId: catalog, baseUrl, apiKey: key } } },
  }));
  connect(apiKey);
  vi.spyOn(tasks, 'listNativeMediaTasks').mockResolvedValue([structuredClone(record)]);
  vi.spyOn(tasks, 'claimNativeMediaRecovery').mockResolvedValue(structuredClone(record));
  vi.spyOn(tasks, 'isNativeMediaLeaseCurrent').mockResolvedValue(true);
  const fail = vi.spyOn(tasks, 'failNativeMediaTask').mockResolvedValue(undefined);
  const persist = vi.spyOn(persistence, 'persistNativeMediaResult').mockResolvedValue({
    category: 'video', relativePath: 'media/12.mp4', bytes: 3, sha256: 'b'.repeat(64),
  });
  const retain = vi.spyOn(collection, 'retainNativeMediaOutputs').mockResolvedValue(record);
  vi.spyOn(messages, 'projectNativeMediaMessages').mockResolvedValue(undefined);
  const auto = () => resumeNativeVolcengineTask(operationId, undefined, {
    expectedSubmission: { lease: record.lease, revision: record.revision }, maxQueryDurationMs: 15_000,
  });
  return { auto, record, digest, serverId, protocol, connect, persist, retain, fail, commit, model };
}

describe('万象视频原生续查', () => {
  it.each(['builtin', 'custom', 'foreign'] as const)('只为官方地址的完整内置协议准备自动续查凭证 %s', async (mode) => {
    const { model, record } = await reopen('doubao-seedance-2-0-260128');
    const configured = structuredClone(model);
    if (mode === 'custom') configured.executionProfile!.protocol!.submit.path = '/custom';
    useAppStore.setState(({ config }) => ({
      beginNativeMediaSubmissionPreparation: async (context) => ({ context, canvasRevision: 1, assertCurrent: vi.fn(), release: vi.fn() }),
      config: { ...config, generalModels: [configured], providers: {
        [providerConfigId]: { ...config.providers[providerConfigId], baseUrl: mode === 'foreign' ? 'https://gateway.example/v1' : baseUrl },
      } },
    }));
    vi.spyOn(submission, 'captureNativeVideoSubmissionBaseline').mockResolvedValue({ inputFingerprint: record.inputFingerprint, canvasRevision: 1 });
    const prepare = vi.spyOn(tasks, 'prepareNativeMediaTask').mockRejectedValueOnce(new Error('模拟保存前停止'));
    await expect(runConfiguredModelProtocol({
      category: 'video', nodeId: record.nodeId, model: configured, beforeSubmit: submission.registerNativeVideoSubmissionGuard(vi.fn()),
      variables: { model: model.modelId, prompt: 'test', durationText: '5', resolution: '480p', aspectRatio: '16:9', generateAudio: false },
    })).rejects.toThrow('模拟保存前停止');
    expect(http).not.toHaveBeenCalled();
    const { recovery, operationId } = prepare.mock.calls[0][0];
    if (mode === 'builtin') {
      expect(recovery?.serverId).toBeTruthy();
      expect(recovery?.credentialProof).toBe(await nativeQueryCredentialProof(operationId, providerConfigId, apiKey));
    } else {
      expect(recovery?.serverId).toBeUndefined();
      expect(recovery?.credentialProof).toBeUndefined();
    }
  });

  it.each(RELAYON_VIDEO_MODEL_IDS)('%s 重启后仅 GET 原任务，保存一份视频并送回原画布 #12', async (id) => {
    const { auto, record, digest, serverId, protocol, persist, retain, commit } = await reopen(id);
    expect(serverId).toBeTruthy();
    const frozen = await resolveNativeQueryContract(serverId, catalog, 'video', id, digest);
    expect(frozen?.submit.path).toBe('/recovery-only');
    expect(frozen?.submit.body).toBeUndefined();
    expect(frozen?.poll).toEqual(protocol.poll);
    expect(await resolveNativeQueryContract(serverId, catalog, 'image', id, digest)).toBeUndefined();
    expect(await resolveNativeQueryContract(serverId, catalog, 'video', id, 'f'.repeat(64))).toBeUndefined();
    expect(await resolveNativeQueryContract(serverId, 'custom-openai', 'video', id, digest)).toBeUndefined();
    http.mockResolvedValueOnce(jsonResponse(completed));
    await auto();
    expect(requests()).toEqual([['GET', query]]);
    expect(persist).toHaveBeenCalledOnce();
    const [primary, canvasId, options] = persist.mock.calls[0];
    const download = !!protocol.poll!.response.result?.download;
    expect(primary).toBe(download ? query + '/content' : output);
    expect(canvasId).toBe(record.canvasId);
    expect(getVideoDownloadAlternate(options.mediaDownloadAccess, primary)).toBe(download ? output : undefined);
    expect(JSON.stringify([options.mediaDownloadAccess, retain.mock.calls, commit.mock.calls])).not.toContain(output);
    expect(commit).toHaveBeenCalledOnce();
    expect(commit.mock.calls[0][0]).toMatchObject({ operationId: record.operationId, remoteTaskId: taskId, nodeId: 'node-12' });
    expect(commit.mock.calls[0][1]).toBe('media/12.mp4');
    expect(commit.mock.calls[0][2].canvasId).toBe(record.canvasId);
    if (id === 'sd-2.6-c3' && process.env.RELAYON_TEST_NONCE) {
      const [target, path] = commit.mock.calls[0];
      console.log('RELAYON_E2E', target.remoteTaskId, target.nodeId, path);
    }
  });

  it('凭据变化时不联网、不重投', async () => {
    const { auto, connect, commit } = await reopen('sd-2.6-c3');
    connect('different-key');
    await expect(auto()).rejects.toThrow(/API Key/);
    expect(http).not.toHaveBeenCalled();
    expect(commit).not.toHaveBeenCalled();
  });

  it('旧 URL 回执无查询身份证明，拒绝自动联网，仍可手动续查原任务', async () => {
    const { auto, record, persist, commit } = await reopen('sd-2.5-c1', 'url');
    await expect(auto()).rejects.toThrow(/查询身份/);
    expect(http).not.toHaveBeenCalled();
    http.mockResolvedValueOnce(jsonResponse(completed));
    await resumeNativeVolcengineTask(record.operationId);
    expect(requests()).toEqual([['GET', query]]);
    expect(persist.mock.calls[0][0]).toBe(output);
    expect(commit).toHaveBeenCalledOnce();
  });

  it('上版参考图任务无自动续查证明，手动按原查询摘要取件并保留当次直链', async () => {
    const { auto, record, protocol, persist, commit } = await reopen('sd-2.5-c1', 'multipart');
    expect(protocol.submit.bodyEncoding).toBe('multipart');
    await expect(auto()).rejects.toThrow(/查询身份/);
    expect(http).not.toHaveBeenCalled();
    http.mockResolvedValueOnce(jsonResponse({ status: 'completed', id: taskId, content: { video_url: output } }));
    await resumeNativeVolcengineTask(record.operationId);
    expect(requests()).toEqual([['GET', query]]);
    const [primary, , options] = persist.mock.calls[0];
    expect(primary).toBe(query + '/content');
    expect(getVideoDownloadAlternate(options.mediaDownloadAccess, primary)).toBe(output);
    expect(commit.mock.calls[0][0]).toMatchObject({ nodeId: record.nodeId, remoteTaskId: taskId });
  });

  it.each([
    { title: '错号成功', result: { ...completed, id: 'another' }, failed: false },
    { title: '错号失败', result: { status: 'failed', id: 'another' }, failed: false },
    { title: '原任务失败', result: { status: 'failed', id: taskId }, failed: true },
  ])('$title 均不取件或重投，仅原任务明确失败才记失败', async ({ result, failed }) => {
    const { auto, persist, fail, commit } = await reopen('sd-2.6-c3');
    http.mockResolvedValueOnce(jsonResponse(result));
    await expect(auto()).rejects.toThrow();
    expect(requests()).toEqual([['GET', query]]);
    expect(fail).toHaveBeenCalledTimes(failed ? 1 : 0);
    expect(persist).not.toHaveBeenCalled();
    expect(commit).not.toHaveBeenCalled();
  });

  it('保存失败时保留原任务，不记远端失败或回填', async () => {
    const { auto, persist, retain, fail, commit } = await reopen('sd-2.6-c3');
    http.mockResolvedValueOnce(jsonResponse(completed));
    persist.mockRejectedValueOnce(new Error('保存中断'));
    await expect(auto()).rejects.toThrow(/保存中断/);
    expect(requests()).toEqual([['GET', query]]);
    expect(retain).not.toHaveBeenCalled();
    expect(fail).not.toHaveBeenCalled();
    expect(commit).not.toHaveBeenCalled();
  });
});
