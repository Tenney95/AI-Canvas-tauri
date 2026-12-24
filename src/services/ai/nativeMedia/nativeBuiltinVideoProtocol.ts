/** 内置视频原任务查询合同版本；不保存生成请求或素材地址。 */
import { getGrsaiVideoProtocol, GRSAI_H3_PROTOCOL } from '../grsaiModels';
import type { NormalizedModelExecutionProtocol } from '../../../types/aiTypes';
import type { NativeMediaTaskRecord } from '../../indexedDb/nativeMediaTaskRepository';
import { projectModelSourceToken } from '../../projectModelComparisonMaterial';
import { sha256BytesHex } from '../../mediaDataUrl';

const digest = (material: unknown) => sha256BytesHex(new TextEncoder().encode(projectModelSourceToken(material)));
const referenceDigest = (modelId: string, protocol: NormalizedModelExecutionProtocol) =>
  digest(['native-grsai-video-v1', modelId.replace(/^grsai\//, ''), protocol]);

// 0.11.28 为提交模板增加了 audio。旧摘要覆盖完整协议，需按原模板核对，恢复只用其中的 GET。
const grsaiReferenceV01127: NormalizedModelExecutionProtocol = {
  version: 2, mode: 'async', auth: { type: 'bearer' },
  submit: {
    method: 'POST', path: '/v1/api/generate', pathMode: 'origin',
    body: {
      model: '{{model}}', prompt: '{{prompt}}', aspectRatio: '{{aspectRatio}}',
      resolution: '{{resolution}}', duration: '{{duration}}', images: '{{imageUrls}}',
      audios: '{{audioUrls}}', videos: '{{videoUrls}}', firstFrame: '{{firstImage}}',
      lastFrame: '{{lastImage}}', replyType: 'async',
    },
  },
  response: { type: 'json', taskIdPath: 'id', errorPath: 'error' },
  poll: {
    method: 'GET', path: '/v1/api/result?id={{submit.id}}', pathMode: 'origin',
    intervalMs: 5000, maxAttempts: 360, maxDurationMs: 30 * 60 * 1000,
    response: { statusPath: 'status', successValues: ['succeeded'], failureValues: ['failed', 'violation'],
      result: { urlPath: 'results.*.url' }, errorPath: 'error', progressPath: 'progress' },
  },
};

export async function nativeBuiltinVideoProtocolDigest(provider: string, modelId?: string): Promise<string> {
  if (provider !== 'grsai') return digest(['native-original-video-query-v1', provider]);
  const protocol = getGrsaiVideoProtocol(modelId);
  if (!modelId || !protocol) throw new Error('无法确认 GRSAI 视频模型查询合同');
  return protocol === GRSAI_H3_PROTOCOL ? digest(protocol) : referenceDigest(modelId, protocol);
}

export async function resolveNativeGrsaiVideoRecoveryProtocol(
  record: Pick<NativeMediaTaskRecord, 'modelRef' | 'protocolDigest' | 'recovery'>,
) {
  const { modelRef, protocolDigest, recovery } = record;
  if (!protocolDigest || recovery && (recovery.kind !== 'builtin-video' || recovery.digest !== protocolDigest)) return undefined;
  if (modelRef !== undefined && !/^grsai\/[^/]+$/.test(modelRef)) return undefined;
  const boundModel = recovery?.modelId?.replace(/^grsai\//, '');
  const referencedModel = modelRef?.slice('grsai/'.length);
  if (boundModel?.includes('/') || boundModel !== undefined && referencedModel !== undefined && boundModel !== referencedModel) return undefined;
  // 无型号的旧账本只有 H3 使用这份摘要，仍需匹配原合同才能查询。
  const modelId = boundModel ?? referencedModel ?? 'minimax-h3';
  const protocol = getGrsaiVideoProtocol(modelId);
  if (protocol?.poll && await nativeBuiltinVideoProtocolDigest('grsai', modelId) === protocolDigest) return protocol;
  if (modelId !== 'wan-3.0' && modelId !== 'agnes-video-2.5') return undefined;
  return await referenceDigest(modelId, grsaiReferenceV01127) === protocolDigest
    ? structuredClone(grsaiReferenceV01127) : undefined;
}
