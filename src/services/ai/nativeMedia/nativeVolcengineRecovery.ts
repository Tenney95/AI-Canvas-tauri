/** 新画布媒体任务只续查原远端 ID，结果与账本由项目事务一起提交。 */
import { useAppStore } from '../../../store/useAppStore';
import { captureLegacyCanvasContext, isProjectExpectedContextCurrent } from '../../projectExecutionContext';
import { claimNativeMediaRecovery, failNativeMediaTask, isNativeMediaLeaseCurrent, listNativeMediaTasks, normalizeNativeMediaProviderBase, type NativeMediaTaskRecord } from '../../indexedDb/nativeMediaTaskRepository';
import { pollVolcengineVideoTask } from '../providers/volcengineVideoQuery';
import { APIMART_BASE_URL, CCCAPI_BASE_URL, GRSAI_BASE_URL, VOLCENGINE_BASE_URL } from '../../../constants/api';
import { PollTaskFailedError } from '../../pollTask';
import { resolvePoll, pollResolvedModelProtocol, singleTaskVideoAlternates, withVideoDownloadAlternates } from '../modelProtocolPoll';
import { assertModelProtocolApiKey } from '../modelProtocolRequest';
import { queryApimartVideoResult } from '../apimartVideoResult';
import { createMediaDownloadAccess } from '../mediaDownloadAccess';
import { VIDEO_POLL_MAX_DURATION_MS } from '../../pollManager';
import { resolveNativeProtocolConnection } from './nativeProtocolConnection';
import { nativeQueryCredentialProof, resolveNativeQueryContract, resolveNativeRecoveryProtocol } from './nativeProtocolRecovery';
import { getProviderDefinition } from '../providerCatalogService';
import { nativeProtocolTaskDigest, nativeProtocolQueryDigest, resolveNativeProtocolContext } from './nativeModelProtocolTask';
import { isSavedComfyVideo, isSavedProviderVideo, nativeMediaLocalOutputs } from './nativeMediaCollection';
import { readNativeMediaLocalResult } from './nativeMediaLocalResult';
import { persistNativeMediaResult } from './nativeMediaResultPersistence';
import { retainNativeMediaOutputs } from '../../indexedDb/nativeMediaCollectionRepository';
import { nativeBuiltinVideoProtocolDigest, resolveNativeGrsaiVideoRecoveryProtocol } from './nativeBuiltinVideoProtocol';
import { getProviderPolicy, resolveProviderCatalogId } from '../providerPolicies';
import { assertMinimaxQueryResponse, usesMinimaxModelProtocol } from '../providers/minimaxModelManifest';
import { assertSandOrigin, sandSite } from '../providers/sandVideoContract';
import { assertMagiGatewayOrigin, magiVideoGateway } from '../providers/magiVideoGateways';
import { RELAYON_VIDEO_RESULT_URL_PATHS, usesRelayonModelProtocol } from '../providers/relayonModelManifest';
import { isRelayonOfficialBaseUrl } from '../relayonProviderGroups';
import { nextRouterPollOptions } from '../providers/nextRouterVideoManifest';
import { assertGrsaiVideoQueryIdentity } from '../providers/grsaiMedia';
import { assertCccMetasoV2Receipt, cccMetasoV2Protocol, isCccMetasoV2TaskId, usesCccMetasoV2Model, CCC_METASO_V2_SERVER, CCC_METASO_REFERENCES_SERVER, CCC_VIDEO_H3_MODEL_ID } from '../providers/cccVideoModelManifest';
import { isSafeNativeProtocolTaskId } from './nativeProtocolContext';
import { assertImageOutputCount, assertModelProtocolResult } from '../modelCapabilityValidation';

export async function inspectNativeVolcengineTask(operationId: string) {
  const context = captureLegacyCanvasContext(useAppStore.getState());
  if (!context || context.modelGeneration !== 1) throw new Error('请先打开原新项目画布');
  const row = (await listNativeMediaTasks(context.projectId, { canvasId: context.canvasId, operationId })).find((item) => item.operationId === operationId);
  if (!row || row.canvasId !== context.canvasId || row.projectEpoch !== context.projectEpoch || row.canvasEpoch !== context.canvasEpoch
    || row.episodeId !== context.episodeId || (!row.recovery && !row.apimartImageBatch && !row.modelRef && (!['volcengine', 'apimart', 'grsai', 'comfyui'].includes(row.providerConfigId) || row.category !== 'video'))
    || row.category !== 'video' && !['media-input-v2', 'media-input-v3'].includes(row.fingerprintScheme ?? '')) {
    throw new Error('当前画布版本没有该媒体原操作');
  }
  return row;
}

/** 切换画布或取消会立即终止查询；提交未知、结果已交付均不重新生成。 */
export async function resumeNativeVolcengineTask(operationId: string, externalSignal?: AbortSignal,
  options: {
    allowUnstartedStage?: boolean;
    expectedSubmission?: { lease: string; revision: number };
    maxQueryDurationMs?: number;
    beforeCanvasCommit?: (record: NativeMediaTaskRecord, relativePath: string) => void;
  } = {}): Promise<void> {
  externalSignal?.throwIfAborted();
  const state = useAppStore.getState(), context = captureLegacyCanvasContext(state);
  if (!context || context.modelGeneration !== 1 || !context.runtimeEpoch) throw new Error('请先打开原新项目画布');
  const found = await inspectNativeVolcengineTask(operationId);
  externalSignal?.throwIfAborted();
  if (!isProjectExpectedContextCurrent(context, useAppStore.getState(), { checkCanvasRevision: false })) throw new Error('原画布已切换，原媒体任务保留');
  if (options.expectedSubmission && (found.status !== 'submitted'
    || found.lease !== options.expectedSubmission.lease || found.revision !== options.expectedSubmission.revision)) {
    throw new Error('原任务已由其他操作更新，请检查当前状态');
  }
  if (options.expectedSubmission && (found.submissionKind !== 'async' || found.recovery?.kind !== 'general-protocol'
    || !found.recovery.credentialProof || !found.recovery.serverId || found.recovery.serverId === 'general-async-v1'
    || found.apimartImageBatch || found.providerConfigId === 'comfyui')) {
    throw new Error('原任务缺少可验证的查询身份');
  }
  if (found.status === 'delivered') {
    const { projectNativeMediaMessages } = await import('./nativeMediaMessages');
    await projectNativeMediaMessages(); return;
  }
  if (found.apimartImageBatch) {
    const { resumeNativeApimartImageBatch } = await import('./nativeApimartImageRecovery');
    return resumeNativeApimartImageBatch(operationId, externalSignal);
  }
  if (isSavedComfyVideo(found)) {
    const { deliverNativeMediaCachedResult } = await import('./nativeMediaAutoDelivery');
    if (!await deliverNativeMediaCachedResult(operationId, context, externalSignal)) {
      throw new Error('原视频节点或本机成片已变化，未回填');
    }
    return;
  }
  if (found.localResults?.length || found.syncDownload || found.submissionKind === 'sync' && found.localResult) {
    let record = await claimNativeMediaRecovery(operationId, context, { signal: externalSignal });
    if (record.syncDownload) {
      const { saveNativeSyncDownload } = await import('./nativeSyncMediaDownload');
      record = await saveNativeSyncDownload(record, { signal: externalSignal });
    }
    const files = nativeMediaLocalOutputs(record);
    for (const file of files) {
      if (file.category === 'video' && record.providerConfigId !== 'comfyui') {
        await readNativeMediaLocalResult(record.canvasId, file, { retryVideoDownload: true, signal: externalSignal,
          assertCurrent: async () => {
            if (!isProjectExpectedContextCurrent(context, useAppStore.getState(), { checkCanvasRevision: false })
              || !await isNativeMediaLeaseCurrent(record)) throw new Error('原视频节点或本机成片已变化，未回填');
          } });
      } else await readNativeMediaLocalResult(record.canvasId, file);
    }
    externalSignal?.throwIfAborted();
    if (!isProjectExpectedContextCurrent(context, useAppStore.getState(), { checkCanvasRevision: false })) throw new Error('原画布已切换，本机产物保留');
    if (record.origin?.deliveryMode === 'chat') {
      const { commitNativeMediaMessageDelivery } = await import('../../indexedDb/nativeMediaDelivery');
      await commitNativeMediaMessageDelivery(record, files[0].relativePath, { signal: externalSignal });
    } else await useAppStore.getState().commitNativeMediaResult(record, files[0].relativePath, context, externalSignal,
      isSavedProviderVideo(record) ? 'adopt-saved-video' : undefined);
    const { projectNativeMediaMessages } = await import('./nativeMediaMessages');
    await projectNativeMediaMessages(); return;
  }
  if (found.recovery?.kind === 'workflow') {
    const { resumeNativeWorkflowTask } = await import('./nativeWorkflowTasks');
    return resumeNativeWorkflowTask(operationId, externalSignal);
  }
  if (found.recovery?.kind === 'builtin-audio') {
    const { resumeNativeBuiltinAudioTask } = await import('./nativeBuiltinAudioRecovery');
    return resumeNativeBuiltinAudioTask(operationId, externalSignal, undefined, options);
  }
  if (found.recovery?.kind === 'builtin-image' || found.recovery?.kind === 'builtin-video' && found.recovery.serverId === 'dreamina-cli-v1') {
    const { resumeNativeBuiltinImageTask } = await import('./nativeBuiltinImageTask');
    return resumeNativeBuiltinImageTask(operationId, externalSignal);
  }
  if (found.recovery?.kind === 'general-protocol' && found.recovery.serverId === 'general-async-v1') {
    const { resumeNativeGeneralAsyncTask } = await import('./nativeGeneralAsyncTask');
    return resumeNativeGeneralAsyncTask(operationId, externalSignal);
  }
  if (found.submissionKind === 'sync') throw new Error('原同步调用没有已保存的本机产物，请先核对平台；不会重新提交生成');
  if (found.providerConfigId === 'comfyui') {
    const { resumeNativeComfyTask } = await import('./nativeComfyRecovery');
    return resumeNativeComfyTask(operationId, externalSignal);
  }
  if (!['submitted', 'reviewed'].includes(found.status) || !found.remoteTaskId) throw new Error('原任务未取得可确认的远端 ID，请先到原平台核对，勿重新提交');
  let record = await claimNativeMediaRecovery(operationId, context, { signal: externalSignal, expectedSubmission: options.expectedSubmission });
  if (record.imageReference) {
    const { verifyNativeVideoImageReference } = await import('./nativeVideoImageReference');
    await verifyNativeVideoImageReference(context, record.nodeId, record.imageReference);
  }
  const assertCurrent = () => {
    externalSignal?.throwIfAborted();
    if (!isProjectExpectedContextCurrent(context, useAppStore.getState(), { checkCanvasRevision: false })) throw new Error('原画布已切换，结果已保留');
  };
  assertCurrent();
  const provider = useAppStore.getState().config.providers[record.providerConfigId];
  if (!provider) throw new Error('原媒体连接不存在，请恢复原连接后续查');
  const generalExpected = record.recovery?.kind === 'general-protocol' || record.modelRef?.startsWith('general/') === true;
  const catalogId = resolveProviderCatalogId(record.providerConfigId, provider);
  const binding = record.recovery?.kind === 'general-protocol' ? record.recovery : undefined;
  if (binding?.credentialProof && binding.credentialProof !== await nativeQueryCredentialProof(record.operationId, record.providerConfigId, provider.apiKey)) {
    throw new Error('原账户的 API Key 已变化，请恢复原凭据后继续查询');
  }
  const cccReferences = binding?.serverId === CCC_METASO_REFERENCES_SERVER;
  const cccMetasoV2 = binding?.serverId === CCC_METASO_V2_SERVER || cccReferences;
  const cccModel = cccMetasoV2 && binding.modelId && usesCccMetasoV2Model(binding.modelId) ? binding.modelId : undefined;
  if (cccMetasoV2 && !cccModel) throw new Error('CCC 秘塔原生视频型号无法验证；原任务已保留');
  const cccProtocol = cccModel ? cccMetasoV2Protocol(cccModel, cccReferences) : undefined;
  if (cccProtocol && (!cccModel || record.category !== 'video' || catalogId !== 'cccapi' || record.providerBase !== CCCAPI_BASE_URL
    || provider.cccGroup?.trim() !== '视频' || !binding?.credentialProof || binding.modelId !== cccModel
    || binding.digest !== await nativeProtocolQueryDigest(cccModel, cccProtocol)
    || record.protocolDigest !== await nativeProtocolTaskDigest(cccModel, cccProtocol))) {
    throw new Error('CCC 秘塔原生视频 原任务合同或连接已变化，原任务已保留');
  }
  const frozenProtocol = cccProtocol ?? (binding?.modelId ? await resolveNativeQueryContract(
    binding.serverId, catalogId, record.category, binding.modelId, binding.digest,
  ) : undefined);
  if (binding?.serverId && !frozenProtocol) throw new Error('原媒体查询合同已变化，原任务已保留');
  const general = generalExpected && !frozenProtocol ? resolveNativeProtocolConnection(record) : undefined;
  const generalProtocol = frozenProtocol ?? (general && await resolveNativeRecoveryProtocol({
    modelId: general.model.modelId, profile: general.model.executionProfile,
    ...(record.category === 'video' ? { catalogId: resolveProviderCatalogId(record.providerConfigId, provider) } : {}),
    protocolDigest: record.protocolDigest,
    ...(record.recovery?.kind === 'general-protocol' ? { queryDigest: record.recovery.digest } : {}),
  }));
  if (generalExpected && !frozenProtocol && (!general || !generalProtocol || general.providerConfigId !== record.providerConfigId
    || general.model.category !== record.category)) throw new Error('原模型或查询协议已变化，请恢复原配置后续查');
  const apiKey = provider.apiKey || '';
  assertModelProtocolApiKey(generalProtocol?.auth, apiKey);
  const isVolcengine = !generalExpected && record.providerConfigId === 'volcengine';
  const isGrsai = !generalExpected && record.providerConfigId === 'grsai';
  const grsaiProtocol = isGrsai ? await resolveNativeGrsaiVideoRecoveryProtocol(record) : undefined;
  if (isGrsai && !grsaiProtocol) throw new Error('原视频查询协议已变化，请核对原任务，不会自动重投');
  if (!isGrsai && record.recovery?.kind === 'builtin-video' && (await nativeBuiltinVideoProtocolDigest(record.providerConfigId) !== record.protocolDigest
    || record.recovery.digest !== record.protocolDigest)) throw new Error('原内置视频查询合同已变化，未重新提交生成');
  const configuredBaseUrl = general?.baseUrl || provider.baseUrl?.trim()
    || (frozenProtocol ? getProviderDefinition(record.providerConfigId, provider)?.defaultBaseUrl : undefined)
    || (isVolcengine ? VOLCENGINE_BASE_URL : isGrsai ? GRSAI_BASE_URL : APIMART_BASE_URL);
  const frozenModelId = frozenProtocol ? binding?.modelId : undefined;
  if (catalogId === 'next-router' && frozenModelId && !binding?.credentialProof) {
    throw new Error('Next Router 原任务缺少凭据证明，请到原平台核对');
  }
  if (catalogId === 'relayonapi' && frozenModelId && (!binding?.credentialProof || !isRelayonOfficialBaseUrl(configuredBaseUrl))) {
    throw new Error('万象原任务的连接或凭据无法核对，原任务已保留');
  }
  const sand = frozenModelId ? sandSite(catalogId, frozenModelId) : undefined;
  const gateway = frozenModelId ? magiVideoGateway(catalogId, frozenModelId) : undefined;
  if ((sand || gateway) && !binding?.credentialProof) throw new Error('MAGI-2 原任务缺少凭据证明，请到原平台核对');
  const baseUrl = sand ? assertSandOrigin(sand.id, configuredBaseUrl)
    : gateway ? assertMagiGatewayOrigin(gateway, configuredBaseUrl) : configuredBaseUrl;
  if (normalizeNativeMediaProviderBase(baseUrl) !== record.providerBase) {
    throw new Error('视频连接地址已变化，请恢复原连接后继续查询');
  }
  const controller = new AbortController();
  const stop = () => controller.abort();
  externalSignal?.addEventListener('abort', stop, { once: true });
  if (externalSignal?.aborted) controller.abort();
  let remoteFailed: 'failed' | 'cancelled' | undefined;
  const isConnectionCurrent = () => {
    const current = useAppStore.getState().config.providers[record.providerConfigId];
    return current?.apiKey === provider.apiKey && current?.baseUrl === provider.baseUrl && current?.catalogId === provider.catalogId
      && (!cccMetasoV2 || current?.cccGroup?.trim() === '视频');
  };
  const unsubscribe = useAppStore.subscribe(() => {
    if (!isProjectExpectedContextCurrent(context, useAppStore.getState(), { checkCanvasRevision: false }) || !isConnectionCurrent()) controller.abort();
  });
  try {
    controller.signal.throwIfAborted();
    if (!isConnectionCurrent()) throw new Error('查询开始前原连接配置已变化');
    if (options.expectedSubmission && !await isNativeMediaLeaseCurrent(record)) throw new Error('原媒体租约已变化');
    type QueryResult = Awaited<ReturnType<typeof pollVolcengineVideoTask>> | {
      urls: string[];
      videoDownloadAlternates?: Awaited<ReturnType<typeof pollResolvedModelProtocol>>['videoDownloadAlternates'];
    };
    const privateCccH3 = catalogId === 'cccapi' && record.category === 'video' && record.providerBase === CCCAPI_BASE_URL
      && (binding?.modelId ?? general?.model.modelId) === CCC_VIDEO_H3_MODEL_ID;
    const query = async (taskId: string): Promise<QueryResult> => generalProtocol ? await (async () => {
      if (cccMetasoV2 && !isCccMetasoV2TaskId(taskId)) throw new Error('CCC 秘塔原生视频 原任务 ID 无法核对');

      const resolved = resolvePoll(baseUrl, generalProtocol.poll!, generalProtocol.auth, resolveNativeProtocolContext(generalProtocol, taskId, record.pollContext));
      const poll = { ...resolved,
        ...nextRouterPollOptions(catalogId, binding?.modelId ?? general?.model.modelId),
        ...(options.maxQueryDurationMs === undefined ? {} : { maxDurationMs: Math.min(resolved.maxDurationMs ?? Infinity, options.maxQueryDurationMs) }),
        ...(catalogId === 'relayonapi' && record.category === 'video'
          && (frozenModelId || general && usesRelayonModelProtocol(general.model.modelId, general.model.executionProfile))
          ? { resultUrlFallbackPaths: [...RELAYON_VIDEO_RESULT_URL_PATHS] } : {}) };
      // Same original query for public and staged H3 inputs. The server redacts
      // staging links; opt out of query request/response debug tracing as well.
      const sensitive = cccMetasoV2 || getProviderPolicy(catalogId).upload === 'volcengine-tos'
        || privateCccH3 && poll.method === 'GET' && poll.url === CCCAPI_BASE_URL + '/videos/' + taskId;
      const result = await pollResolvedModelProtocol(poll, apiKey, controller.signal, baseUrl,
        cccMetasoV2 ? (payload) => assertCccMetasoV2Receipt(payload, taskId)
          : catalogId === 'minimax' && general && usesMinimaxModelProtocol(general.model.modelId, general.model.executionProfile) ? assertMinimaxQueryResponse : undefined,
        sensitive, taskId,
        record.category === 'video' ? catalogId : undefined);
      assertModelProtocolResult(record.category, result);
      if (!result.urls?.length || result.urls.length > 128) throw new Error('原媒体产物集合为空或超过安全上限，原任务保留');
      assertImageOutputCount(binding?.imageOutputCountRange, result.urls.length);
      return { urls: result.urls, videoDownloadAlternates: result.videoDownloadAlternates };
    })() : isVolcengine
      ? await pollVolcengineVideoTask({ apiKey, baseUrl, taskId, signal: controller.signal,
        maxDuration: VIDEO_POLL_MAX_DURATION_MS, onFailed: (status) => { remoteFailed = status; } })
      : grsaiProtocol ? await (async () => {
        if (!/^[A-Za-z0-9_-]{1,160}$/.test(taskId)) throw new Error('原任务 ID 不能安全用于查询，请到原平台核对');
        const poll = resolvePoll(baseUrl, grsaiProtocol.poll!, grsaiProtocol.auth, { submit: { id: taskId } });
        try {
          const result = await pollResolvedModelProtocol(poll, apiKey, controller.signal, baseUrl,
            (payload) => assertGrsaiVideoQueryIdentity(payload, taskId));
          if (!result.urls?.length || result.urls.length > 128) throw new Error('原视频任务产物集合为空或超过安全上限');
          return { urls: result.urls };
        } catch (error) {
          if (error instanceof PollTaskFailedError) remoteFailed = 'failed';
          throw error;
        }
      })() : {
        urls: await queryApimartVideoResult(apiKey, baseUrl, taskId, {
          onFailed: (status) => { remoteFailed = status; },
          failureMessage: () => '原视频任务已确认失败或取消',
          missingResult: '原视频任务产物集合为空或超过安全上限',
          maxDuration: VIDEO_POLL_MAX_DURATION_MS,
          signal: controller.signal,
        }),
      };
    const savedIds = !generalExpected && record.pollContext?.taskIds;
    const taskIds = Array.isArray(savedIds) ? savedIds : [record.remoteTaskId!];
    if (!taskIds.length || taskIds.length > 128 || taskIds[0] !== record.remoteTaskId
      || taskIds.some((id) => !isSafeNativeProtocolTaskId(id, [apiKey]))) throw new Error('原任务集合无效，未发起查询');
    const results: { taskId: string; result: QueryResult }[] = [];
    let failedTasks = 0;
    for (const taskId of taskIds as string[]) {
      controller.signal.throwIfAborted(); assertCurrent(); remoteFailed = undefined;
      try { results.push({ taskId, result: await query(taskId) }); }
      catch (error) { if (remoteFailed || error instanceof PollTaskFailedError) { failedTasks++; continue; } throw error; }
    }
    if (!results.length) { remoteFailed = 'failed'; throw new Error('原媒体任务均已确认失败'); }
    remoteFailed = undefined;
    const candidates = results.flatMap(({ taskId, result }) => ('urls' in result ? result.urls : [result.url])
      .map((url, ordinal) => ({ url, taskId, ordinal })));
    if (candidates.length > 128) throw new Error('原媒体完整候选集合超过安全上限，未截断交付');
    const first = results[0].result;
    const downloadAlternates = singleTaskVideoAlternates(taskIds.length, 'urls' in first ? first : undefined);
    const completionTokens = 'completionTokens' in first && typeof first.completionTokens === 'number' ? first.completionTokens : undefined;
    assertCurrent();
    if (!await isNativeMediaLeaseCurrent(record)) throw new Error('原媒体租约已变化，结果已保留');
    const { findBillingRunByTask, updateBillingRun } = await import('../../billing/volcengineBillingService');
    const run = isVolcengine ? await findBillingRunByTask(record.remoteTaskId!, record.canvasId).catch(() => null) : null;
    if (run) {
      const { quoteVolcengineVideo } = await import('../../billing/volcenginePricing');
      const input = JSON.parse(run.inputJson) as { durationSeconds?: number; resolution?: string; ratio?: string; referenceType?: string };
      const quote = completionTokens === undefined ? null : quoteVolcengineVideo({ modelId: run.modelId,
        durationSeconds: input.durationSeconds ?? -1, resolution: input.resolution ?? '720p', ratio: input.ratio ?? '16:9',
        inputVideoSeconds: input.referenceType === 'video-reference' ? 1 : undefined, completionTokens });
      await updateBillingRun(run, { status: 'succeeded', finishedAt: Date.now(), calculatedMicros: quote?.amountMicros ?? null,
        amountConfidence: quote?.amountMicros == null ? 'unknown' : 'usage',
        inputJson: JSON.stringify({ ...input, completionTokens: completionTokens ?? null }) });
    }
    assertCurrent();
    const label = record.namedRootImageLabel || record.namedRootVideoLabel || useAppStore.getState().nodes.find((node) => node.id === record.nodeId)?.data.label || '媒体';
    const files = [];
    const assertStorageCurrent = async () => {
      assertCurrent();
      if (!await isNativeMediaLeaseCurrent(record)) throw new Error('原媒体租约已变化，结果已保留');
    };
    for (const { url, taskId, ordinal } of candidates) {
      files.push(await persistNativeMediaResult(url, record.canvasId, { category: record.category, label,
        candidate: { record, taskId, ordinal },
        signal: controller.signal, assertCurrent: assertStorageCurrent, namedRootVideo: record.namedRootVideo,
        namedRootImage: Boolean(record.namedRootImageLabel), missingFileMessage: '原媒体文件未保存，结果已保留',
        ...(isVolcengine ? {} : { mediaDownloadAccess: withVideoDownloadAlternates(createMediaDownloadAccess(record.providerConfigId,
          baseUrl, sand || gateway ? { type: 'none' } : generalProtocol?.auth ?? { type: 'bearer' }), downloadAlternates) }) }));
      await assertStorageCurrent();
    }
    record = await retainNativeMediaOutputs(record, files, { completion: { taskCount: taskIds.length, failedTasks } });
    const relative = files[0].relativePath;
    assertCurrent();
    if (record.origin?.deliveryMode === 'chat') {
      const { commitNativeMediaMessageDelivery } = await import('../../indexedDb/nativeMediaDelivery');
      await commitNativeMediaMessageDelivery(record, relative, { signal: controller.signal });
    } else {
      options.beforeCanvasCommit?.(record, relative);
      await useAppStore.getState().commitNativeMediaResult(record, relative, context, controller.signal);
    }
    const { projectNativeMediaMessages } = await import('./nativeMediaMessages');
    await projectNativeMediaMessages().catch(() => { /* 完成回执已耐久提交，重开原对话可再次投影。 */ });
  } catch (error) {
    if (generalProtocol && error instanceof PollTaskFailedError) remoteFailed = 'failed';
    if (remoteFailed) {
      await failNativeMediaTask(record).catch(() => undefined);
      const { findBillingRunByTask, updateBillingRun } = await import('../../billing/volcengineBillingService');
      const run = isVolcengine ? await findBillingRunByTask(record.remoteTaskId!, record.canvasId).catch(() => null) : null;
      await updateBillingRun(run, { status: remoteFailed, finishedAt: Date.now(), calculatedMicros: 0,
        amountConfidence: 'calculated', errorMessage: '火山任务已确认失败或取消' });
      throw new Error('服务商已确认原任务失败或取消，原回执已保留', { cause: error });
    }
    throw error;
  } finally { unsubscribe(); controller.abort(); externalSignal?.removeEventListener('abort', stop); }
}
