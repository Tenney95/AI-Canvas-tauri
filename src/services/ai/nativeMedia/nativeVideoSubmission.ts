/** 付费提交前冻结已保存画布基线；只返回不可逆摘要，不保存输入正文或媒体地址。 */
import type { Node, Edge } from '@xyflow/react';
import type { BaseNodeData } from '../../../types';
import type { CanvasContext } from '../../../types/project';
import { useAppStore } from '../../../store/useAppStore';
import { isProjectExpectedContextCurrent } from '../../projectExecutionContext';
import { readMediaInputBaseline, readMediaPreflightSelection } from '../../projectStore/mediaPreflight';
import { restoreProjectRecord } from '../../storageService';
import { verifyNativeVideoImageReference, type NativeVideoImageReference } from './nativeVideoImageReference';
import { sha256BytesHex } from '../../mediaDataUrl';
import { readNativeMediaMessageInput } from './nativeMediaOrigin';
import { assertNativeMediaPrepared, prepareNativeMediaTask, recordNativeMediaSubmission, type NativeMediaTaskRecord } from '../../indexedDb/nativeMediaTaskRepository';
import { nativeBuiltinVideoProtocolDigest } from './nativeBuiltinVideoProtocol';
import { projectModelSourceToken } from '../../projectModelComparisonMaterial';
import { matchesNativeCanvasMediaInputFingerprint, nativeCanvasMediaInputMaterial } from './nativeMediaInput';
import type { NativeMediaSubmissionPreparation } from '../../../types/media';
export type { NativeMediaSubmissionPreparation } from '../../../types/media';

/** 仅由画布生成入口建立；直调和后台能力不能伪造旧画布的实时提交检查。 */
export { registerNativeVideoSubmissionGuard, isNativeVideoSubmissionGuard } from './nativeVideoSubmissionGuard';

export async function captureNativeVideoSubmissionBaseline(context: CanvasContext, nodeId: string, imageReference?: NativeVideoImageReference,
  scheme: NativeMediaTaskRecord['fingerprintScheme'] = 'video-input-v1', options: { preparedReferences?: boolean; preparation?: NativeMediaSubmissionPreparation } = {}): Promise<{
  inputFingerprint: string; canvasRevision: number;
}> {
  if (context.modelGeneration !== 1 || !context.runtimeEpoch) throw new Error('原生媒体提交上下文已失效，未保存或提交');
  const assertContext = () => {
    options.preparation?.assertCurrent();
    if (options.preparation && !isProjectExpectedContextCurrent(context, options.preparation.context, { checkCanvasRevision: false })) throw new Error('原媒体准备租约归属已变化');
    if (!isProjectExpectedContextCurrent(context, useAppStore.getState(), { checkCanvasRevision: false })) {
      throw new Error('原画布已切换，未提交视频任务');
    }
  };
  assertContext();
  const message = readNativeMediaMessageInput(context.canvasId, nodeId);
  if (message) {
    if (imageReference) throw new Error('对话媒体不能借用画布参考素材');
    message.assertCurrent();
    if (!options.preparation && await useAppStore.getState().saveCurrentProjectSilent() !== context.canvasId) throw new Error('原画布保存失败');
    const saved = await readMediaPreflightSelection(context.projectId, context.canvasId);
    message.assertCurrent(); assertContext();
    if (!saved?.canvas || options.preparation && saved.canvas.revision !== options.preparation.canvasRevision
      || saved.project.epoch !== context.projectEpoch
      || saved.canvas.epoch !== context.canvasEpoch || saved.canvas.episodeId !== context.episodeId) throw new Error('原对话画布身份已变化');
    const inputFingerprint = await sha256BytesHex(new TextEncoder().encode(message.material));
    message.assertCurrent(); assertContext();
    return { inputFingerprint, canvasRevision: saved.canvas.revision };
  }
  if (!options.preparation && await useAppStore.getState().saveCurrentProjectSilent() !== context.canvasId) throw new Error('原画布未保存，未提交视频任务');
  assertContext();
  const initial = useAppStore.getState(), node = initial.nodes.find((item) => item.id === nodeId);
  const project = initial.projects.find((item) => item.id === context.canvasId);
  if (!node || !project) throw new Error('原视频节点不存在，未提交请求');
  const material = nativeCanvasMediaInputMaterial(node, initial, scheme);
  const settings = project.settings?.visualStyle;
  const styleId = settings?.locked ? settings.styleId : node.data.style || settings?.styleId;
  const links = initial.edges.filter((edge) => edge.target === nodeId);
  if (!options.preparedReferences && ((imageReference ? links.length !== 1 || links[0].source !== imageReference.sourceNodeId : links.length !== 0) || material.includes('@{') || material.includes('@drama{')
    || node.data.videoReferences?.length || node.data.comfyRefmods?.length || settings?.styleReference && settings.styleReference.enabled !== false
    || styleId && initial.customStyles.some((style) => style.id === styleId))) {
    throw new Error('新项目仅支持无引用或单张项目自有原始图片连线；其他素材引用尚不能安全续查，未提交请求');
  }
  if (imageReference) await verifyNativeVideoImageReference(context, nodeId, imageReference);
  assertContext();
  const native = await readMediaInputBaseline(context, node, initial, scheme, assertContext, options.preparation?.canvasRevision);
  assertContext();
  const canvas = native?.selection.canvas;
  if (!canvas || options.preparation && canvas.revision !== options.preparation.canvasRevision
    || native.selection.project.epoch !== context.projectEpoch || canvas.epoch !== context.canvasEpoch
    || canvas.episodeId !== context.episodeId) throw new Error('保存的画布身份已变化，未提交请求');
  const restored = await restoreProjectRecord({ ...project, nodes: canvas.nodes, edges: canvas.edges, groups: canvas.groups,
    dramaAssets: native.content.dramaAssets });
  assertContext();
  const restoredNodes = restored.nodes as Node<BaseNodeData>[], restoredEdges = restored.edges as Edge[];
  const restoredNode = restoredNodes.find((item) => item.id === nodeId);
  const latest = useAppStore.getState(), latestNode = latest.nodes.find((item) => item.id === nodeId);
  if (!restoredNode || !latestNode || material !== nativeCanvasMediaInputMaterial(latestNode, latest, scheme)
    || material !== nativeCanvasMediaInputMaterial(restoredNode, { ...latest, nodes: restoredNodes, edges: restoredEdges }, scheme)) {
    throw new Error('保存的节点或参考素材与当前输入不一致，未提交请求');
  }
  const inputFingerprint = await sha256BytesHex(new TextEncoder().encode(material));
  assertContext();
  const finalState = useAppStore.getState(), finalNode = finalState.nodes.find((item) => item.id === nodeId);
  if (!finalNode || material !== nativeCanvasMediaInputMaterial(finalNode, finalState, scheme)) throw new Error('媒体输入已变化，未提交请求');
  return { inputFingerprint, canvasRevision: canvas.revision };
}

/** Provider 的最后检查既覆盖真实节点，也覆盖仅在调用内存活的不可变对话输入。 */
export async function assertNativeVideoSubmissionInput(record: NativeMediaTaskRecord, context: CanvasContext): Promise<void> {
  const message = readNativeMediaMessageInput(context.canvasId, record.nodeId);
  if (record.origin?.deliveryMode === 'chat') {
    if (!message) throw new Error('原对话提交租约已结束，未提交请求');
    message.assertCurrent();
    const digest = await sha256BytesHex(new TextEncoder().encode(message.material));
    message.assertCurrent();
    if (digest !== record.inputFingerprint || !isProjectExpectedContextCurrent(context, useAppStore.getState(), { checkCanvasRevision: false })) throw new Error('原对话输入已变化');
    return;
  }
  const state = useAppStore.getState(), node = state.nodes.find((item) => item.id === record.nodeId);
  if (!node) throw new Error('原媒体节点不存在');
  const scheme = record.fingerprintScheme;
  const material = nativeCanvasMediaInputMaterial(node, state, scheme);
  const matches = await matchesNativeCanvasMediaInputFingerprint(node, state, scheme, material, record.inputFingerprint);
  const latest = useAppStore.getState(), next = latest.nodes.find((item) => item.id === record.nodeId);
  if (!matches || !next || material !== nativeCanvasMediaInputMaterial(next, latest, scheme)
    || !isProjectExpectedContextCurrent(context, latest, { checkCanvasRevision: false })) throw new Error('原媒体输入或画布已变化');
}

export async function prepareNativeBuiltinVideoTask(context: CanvasContext, nodeId: string,
  preparation: NativeMediaSubmissionPreparation, input: { providerConfigId: 'apimart' | 'volcengine' | 'grsai';
    providerBase: string; modelId: string; requestMaterial: unknown; imageReference?: NativeVideoImageReference }): Promise<NativeMediaTaskRecord> {
  const { providerConfigId, providerBase, modelId, requestMaterial, imageReference } = input;
  const fingerprintScheme = 'media-input-v3';
  const baseline = await captureNativeVideoSubmissionBaseline(context, nodeId, imageReference, fingerprintScheme, { preparedReferences: true, preparation });
  const protocolDigest = await nativeBuiltinVideoProtocolDigest(providerConfigId, modelId);
  return prepareNativeMediaTask({ context, operationId: crypto.randomUUID(), nodeId,
    inputFingerprint: baseline.inputFingerprint, sourceCanvasRevision: baseline.canvasRevision, fingerprintScheme,
    modelRef: `${providerConfigId}/${modelId}`, protocolDigest,
    requestFingerprint: await sha256BytesHex(new TextEncoder().encode(projectModelSourceToken(requestMaterial))),
    recovery: { kind: 'builtin-video', modelId, digest: protocolDigest },
    ...(imageReference ? { imageReference } : {}), providerConfigId, providerBase, category: 'video' });
}

export async function assertNativeBuiltinVideoPrepared(record: NativeMediaTaskRecord, context: CanvasContext | null,
  preparation: NativeMediaSubmissionPreparation | undefined): Promise<CanvasContext> {
  if (!context) throw new Error('原媒体画布已变化');
  await assertNativeVideoSubmissionInput(record, context);
  if (record.imageReference) await verifyNativeVideoImageReference(context, record.nodeId, record.imageReference);
  await assertNativeMediaPrepared(record, { preparation });
  return context;
}

export function retainNativeVideoSubmissionFailure(record: NativeMediaTaskRecord, taskId: string | undefined,
  notStarted: boolean): Promise<NativeMediaTaskRecord> {
  return recordNativeMediaSubmission(record, record.lease,
    taskId ? { taskId } : notStarted ? { notStarted: true } : { unknown: true }).catch(() => record);
}
