/** 内置视频原任务查询合同版本；不保存生成请求或素材地址。 */
import { getGrsaiVideoProtocol, GRSAI_H3_PROTOCOL } from '../grsaiModels';
import type { NativeMediaTaskRecord } from '../../indexedDb/nativeMediaTaskRepository';
import { projectModelSourceToken } from '../../projectModelComparisonMaterial';
import { sha256BytesHex } from '../../mediaDataUrl';

const digest = (material: unknown) => sha256BytesHex(new TextEncoder().encode(projectModelSourceToken(material)));

export async function nativeBuiltinVideoProtocolDigest(provider: string, modelId?: string): Promise<string> {
  if (provider !== 'grsai') return digest(['native-original-video-query-v1', provider]);
  const protocol = getGrsaiVideoProtocol(modelId);
  if (!modelId || !protocol) throw new Error('无法确认 GRSAI 视频模型查询合同');
  return digest(protocol === GRSAI_H3_PROTOCOL ? protocol : ['native-grsai-video-v1', modelId.replace(/^grsai\//, ''), protocol]);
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
  if (!protocol?.poll || await nativeBuiltinVideoProtocolDigest('grsai', modelId) !== protocolDigest) return undefined;
  return protocol;
}
