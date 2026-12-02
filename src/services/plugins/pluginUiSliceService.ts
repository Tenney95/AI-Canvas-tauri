import { invoke, isTauri } from '@tauri-apps/api/core';
import type { PluginInvocationResources } from '../../types/plugin';
import { resolvePluginUiSliceSource, type PluginResourceReadContext } from './pluginResourceService';

import { getNativeProjectOwner, getProjectDataDir, joinPath, saveDataUrlToProjectData, stageProjectTrashPath } from '../fileService';
import { ProjectFileStaging } from '../fs/projectFileStaging';
import type { UiSliceGenerationTarget, UiSliceImageCandidate, UiSlicePreparedImage } from './pluginUiSliceImageTask';
import { isNativeMediaContentPath } from '../ai/nativeMedia/nativeMediaContentPath';
import { captureNativeMediaLocalResult } from '../ai/nativeMedia/nativeMediaLocalResult';

export const UI_SLICE_PLUGIN_ID = 'ai-canvas.ui-slice';
export const UI_SLICE_TOOL_ID = 'slice-image';

const CANDIDATE_ID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/u;
const MAX_PLACED_PNG_BYTES = 32 * 1024 * 1024;
const MAX_PLACED_PNG_BASE64 = Math.ceil(MAX_PLACED_PNG_BYTES / 3) * 4;

type UiSliceEffect = 'image.uiSlice.inspect' | 'image.uiSlice.publish' | 'image.uiSlice.openDraft' | 'image.uiSlice.ocr';

export function isUiSliceEffect(type: unknown): type is UiSliceEffect {
  return type === 'image.uiSlice.inspect' || type === 'image.uiSlice.publish'
    || type === 'image.uiSlice.openDraft' || type === 'image.uiSlice.ocr';
}

interface ImageSnapshot {
  sourceSha256: string;
  width: number;
  height: number;
}

export interface UiSliceSessionState {
  snapshot?: ImageSnapshot & { verifiedColorInterpretations: Set<boolean> };
}

function rememberSnapshot(state: UiSliceSessionState, snapshot: ImageSnapshot, assumeSrgb: boolean) {
  if (state.snapshot?.sourceSha256 === snapshot.sourceSha256) state.snapshot.verifiedColorInterpretations.add(assumeSrgb);
  else state.snapshot = { ...snapshot, verifiedColorInterpretations: new Set([assumeSrgb]) };
}

interface Options {
  type: UiSliceEffect;
  payload: unknown;
  context: PluginResourceReadContext;
  resources: PluginInvocationResources;
  state: UiSliceSessionState;
  candidates?: ReadonlyMap<string, UiSliceImageCandidate>;
  signal: AbortSignal;
  assertFresh: () => void;
}

function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('切图参数格式无效');
  return value as Record<string, unknown>;
}

function readItems(value: unknown, snapshot: ImageSnapshot, allowEmpty = false) {
  if (!Array.isArray(value) || (!allowEmpty && !value.length) || value.length > 128) throw new Error('请选择 1–128 个素材');
  let totalPixels = 0;
  return value.map((input: unknown) => {
    const { label, rect, rings } = object(input);
    if (typeof label !== 'string' || !label.trim() || [...label].length > 80 || /\p{Cc}/u.test(label)) {
      throw new Error('素材名称无效');
    }
    const coordinates = object(rect);
    const { x0, y0, x1, y1 } = coordinates;
    if (typeof x0 !== 'number' || typeof y0 !== 'number' || typeof x1 !== 'number' || typeof y1 !== 'number'
      || ![x0, y0, x1, y1].every(Number.isSafeInteger) || x0 < 0 || y0 < 0 || x0 >= x1 || y0 >= y1
      || x1 > snapshot.width || y1 > snapshot.height) throw new Error('素材坐标超出原图范围');
    const pixels = (x1 - x0) * (y1 - y0);
    totalPixels += pixels;
    if (pixels > 8_000_000 || totalPixels > 64_000_000) throw new Error('单片或整批输出像素超限');
    let vertices = 0;
    if (!Array.isArray(rings) || rings.length > 16) throw new Error('套索环数超限');
    const polygon = rings.map((ring: unknown) => {
      if (!Array.isArray(ring) || ring.length < 3 || (vertices += ring.length) > 128) {
        throw new Error('套索顶点数量无效');
      }
      return ring.map((point: unknown) => {
        if (!Array.isArray(point) || point.length !== 2 || !point.every(Number.isSafeInteger)
          || point[0] < x0 || point[0] > x1 || point[1] < y0 || point[1] > y1) {
          throw new Error('套索顶点超出素材框');
        }
        return [point[0], point[1]];
      });
    });
    return { label, rect: { x0, y0, x1, y1 }, rings: polygon };
  });
}

function readMissing(value: unknown) {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.length > 256) throw new Error('待补项超过 256 项');
  return value.map((entry: unknown) => {
    const { name, reason, box } = object(entry);
    if (typeof name !== 'string' || !name.trim() || [...name].length > 64 || /\p{Cc}/u.test(name)
      || typeof reason !== 'string' || !reason.trim() || [...reason].length > 120 || /\p{Cc}/u.test(reason)) {
      throw new Error('待补项名称或原因无效');
    }
    if (box !== undefined && (!Array.isArray(box) || box.length !== 4
      || !box.every((coordinate) => Number.isInteger(coordinate) && coordinate >= 0 && coordinate <= 1000)
      || box[0] >= box[2] || box[1] >= box[3])) throw new Error('待补项位置无效');
    return box === undefined ? { name, reason } : { name, reason, box };
  });
}

type UiSliceHostIdentity = Pick<PluginResourceReadContext, 'pluginId' | 'sourceDigest' | 'revisionDigest' | 'invocationId'>;

export async function openPluginUiSliceSession(context: UiSliceHostIdentity, nativeWindow: boolean) {
  if (!isTauri()) return;
  const identity = { ...context, toolId: UI_SLICE_TOOL_ID };
  await invoke('execute_plugin_host_effect', {
    identity, requestId: crypto.randomUUID(), effect: { type: 'image.uiSlice.sessionOpen', nativeWindow },
  });
  return async () => {
    await invoke('execute_plugin_host_effect', {
      identity, requestId: crypto.randomUUID(), effect: { type: 'image.uiSlice.sessionClose' },
    });
  };
}

export function bindUiSliceGenerationTarget(context: PluginResourceReadContext, resources: PluginInvocationResources,
  snapshot: NonNullable<UiSliceSessionState['snapshot']>, selection: Record<string, unknown>,
  placement: unknown, assumeSrgb: unknown, cropReference: boolean): UiSliceGenerationTarget {
  if ((placement !== 'subject' && placement !== 'frame') || (placement === 'subject' && !cropReference)
    || typeof assumeSrgb !== 'boolean' || !snapshot.verifiedColorInterpretations.has(assumeSrgb)) {
    throw new Error('生成尺寸或原图色彩设置未确认，请重新核对选区');
  }
  const subject = placement === 'subject';
  let item;
  if (cropReference) item = readItems([selection], snapshot)[0];
  else {
    const [gap] = readMissing([{ name: selection.name, reason: selection.reason, box: selection.normalizedBox }]);
    const box = gap.box;
    if (!box) throw new Error('请先确认待补区域的像素位置');
    const rect = { x0: Math.floor(box[0] * snapshot.width / 1000), y0: Math.floor(box[1] * snapshot.height / 1000),
      x1: Math.ceil(box[2] * snapshot.width / 1000), y1: Math.ceil(box[3] * snapshot.height / 1000) };
    item = readItems([{ label: gap.name, rect, rings: [] }], snapshot)[0];
  }
  const width = item.rect.x1 - item.rect.x0, height = item.rect.y1 - item.rect.y0;
  const canvasId = context.expectedContext?.canvasId ?? context.projectId;
  const owner = getNativeProjectOwner(canvasId);
  const expectedOwner = context.expectedContext?.modelGeneration === 1 ? context.expectedContext.projectId : undefined;
  const ownershipError = '切图素材目录归属未能确认。请重新打开原项目后重试。';
  if (context.expectedContext && owner !== expectedOwner) throw new Error(ownershipError);
  return { width, height, cropReference, subject, async prepare(file, { root: projectRoot, assertRoot }, signal, assertCurrent) {
    const assertOwner = () => {
      signal.throwIfAborted();
      assertCurrent();
      if (getNativeProjectOwner(canvasId) !== owner) throw new Error(ownershipError);
    };
    const assertDestination = async () => {
      assertOwner();
      try { await assertRoot(); }
      finally { assertOwner(); }
    };
    assertOwner();
    if (!isNativeMediaContentPath(file.relativePath, file.sha256)) throw new Error('生成原图缺少完整的项目内容身份');
    const sourcePath = await resolvePluginUiSliceSource(context, resources);
    await assertDestination();
    const identity = { pluginId: context.pluginId, toolId: UI_SLICE_TOOL_ID, sourceDigest: context.sourceDigest,
      revisionDigest: context.revisionDigest, invocationId: context.invocationId };
    const requestId = crypto.randomUUID();
    const cancel = () => { void invoke('cancel_plugin_host_effect', { pluginId: context.pluginId, requestId }).catch(() => undefined); };
    type GenerationReceipt = Omit<UiSlicePreparedImage, 'file'> & {
      file?: UiSlicePreparedImage['file']; pngBase64?: string; pngSha256?: string;
    };
    let receipt: GenerationReceipt;
    assertOwner();
    signal.addEventListener('abort', cancel, { once: true });
    try {
      receipt = await invoke<GenerationReceipt>('execute_plugin_host_effect', { identity, requestId,
        effect: { type: 'image.uiSlice.prepareGeneration', expectedRoot: projectRoot, ...(owner === undefined ? { legacyOutput: true } : {}),
          request: { projectId: owner ?? canvasId, sourcePath, sourceSha256: snapshot.sourceSha256,
          assumeSrgb, item, subject, generatedPath: joinPath(projectRoot, file.relativePath), outputSha256: file.sha256 } } });
    } catch (error) {
      assertOwner();
      throw typeof error === 'string' ? new Error(error, { cause: error }) : error;
    } finally {
      signal.removeEventListener('abort', cancel);
    }

    await assertDestination();
    const { file: nativeFile, pngBase64, pngSha256, ...result } = receipt;
    if (result.targetWidth !== width || result.targetHeight !== height || result.placement?.algorithm !== 'selection-v1'
      || !result.previewPngBase64) throw new Error('生图成品与原选区的像素尺寸不一致');
    const checkedResult = (placedFile: UiSlicePreparedImage['file'] | undefined) => {
      if (!placedFile || !isNativeMediaContentPath(placedFile.relativePath, placedFile.sha256)
        || !placedFile.relativePath.endsWith('.png') || !Number.isSafeInteger(placedFile.bytes) || placedFile.bytes < 1
        || placedFile.bytes > MAX_PLACED_PNG_BYTES) throw new Error('宿主未确认原位成品的文件身份');
      return { ...result, file: placedFile };
    };
    if (owner !== undefined) return checkedResult(nativeFile);
    if (typeof pngBase64 !== 'string' || !pngBase64 || pngBase64.length > MAX_PLACED_PNG_BASE64
      || typeof pngSha256 !== 'string' || !/^[a-f0-9]{64}$/u.test(pngSha256)) {
      throw new Error('宿主未返回旧项目的原位 PNG');
    }
    const rootUnchanged = async () => {
      try { await assertRoot(); return true; }
      catch { return false; }
    };
    const staging = new ProjectFileStaging(async (path) => {
      if (await rootUnchanged()) await stageProjectTrashPath(path, projectRoot, rootUnchanged);
    });
    try {
      let placedFile: UiSlicePreparedImage['file'];
      try {
        const saved = await saveDataUrlToProjectData('data:image/png;base64,' + pngBase64, canvasId,
          'UI切图成品-' + pngSha256.slice(0, 16) + '.png', {
            assertCurrent: assertDestination, deduplicateByContent: true, throwOnError: true, staging,
          });
        if (!saved?.filePath) throw new Error('未取得成品文件');
        await assertDestination();
        placedFile = await captureNativeMediaLocalResult(canvasId, saved.filePath);
      } catch (cause) {
        await assertDestination();
        throw new Error('切图素材目录写入失败。请检查原项目的目录权限和剩余空间。', { cause });
      }
      await assertDestination();
      if (placedFile.sha256 !== pngSha256) throw new Error('原位成品保存后内容已变化，未使用该文件');
      const validated = checkedResult(placedFile);
      staging.commit();
      return validated;
    } finally { await staging.discard(); }
  } };
}

export async function executePluginUiSlice(options: Options) {
  const { type, context, resources, signal, assertFresh, state } = options;
  if (!isTauri()) throw new Error('切图需要 AI Canvas 桌面端');
  const input = object(options.payload);
  const sourcePath = await resolvePluginUiSliceSource(context, resources);
  const requestId = crypto.randomUUID();
  const identity = {
    pluginId: context.pluginId, toolId: UI_SLICE_TOOL_ID, sourceDigest: context.sourceDigest,
    revisionDigest: context.revisionDigest, invocationId: context.invocationId,
  };
  const assertActive = () => {
    if (signal.aborted) throw new Error('切图操作已取消');
    assertFresh();
  };
  const execute = <T,>(effect: Record<string, unknown>) => {
    assertActive();
    return invoke<T>('execute_plugin_host_effect', { identity, requestId, effect });
  };
  let cancellation: Promise<unknown> | undefined;
  const cancel = () => cancellation ??= invoke('cancel_plugin_host_effect', {
    pluginId: context.pluginId, requestId,
  }).catch(() => undefined);
  signal.addEventListener('abort', cancel, { once: true });
  let selectionPending = false;
  try {
    if (type === 'image.uiSlice.inspect') {
      if (typeof input.assumeSrgb !== 'boolean') throw new Error('色彩确认参数无效');
      const info = await execute<ImageSnapshot & { previewPngBase64: string }>(
        { type, sourcePath, assumeSrgb: input.assumeSrgb },
      );
      assertActive();
      rememberSnapshot(state, { sourceSha256: info.sourceSha256, width: info.width, height: info.height }, input.assumeSrgb);
      return { ...info, supportsDraftSaveAs: true, supportsDraftFileName: true };
    }
    if (type === 'image.uiSlice.openDraft') {
      if (typeof input.assumeSrgb !== 'boolean') throw new Error('色彩确认参数无效');
      const selectionId = await execute<string | null>({ type: 'image.uiSlice.pick', purpose: 'openDraft' });
      if (typeof selectionId !== 'string') return { cancelled: true };
      selectionPending = true;
      const info = await execute<ImageSnapshot & {
        previewPngBase64: string; items: unknown; missing: unknown; draftRef: string; fileName?: string; textWorkpack?: unknown;
        generationPreviews?: Record<string, string>;
      }>(
        { type, sourcePath, selectionId, assumeSrgb: input.assumeSrgb },
      );
      selectionPending = false;
      assertActive();
      const currentPath = await resolvePluginUiSliceSource(context, resources);
      assertActive();
      if (currentPath !== sourcePath) throw new Error('源图已改变，请重新打开切图界面');
      const snapshot = { sourceSha256: info.sourceSha256, width: info.width, height: info.height };
      if (!Array.isArray(info.items)) throw new Error('工作稿选区无效');
      const items = readItems(info.items.map((item: unknown) => {
        const entry = object(item);
        return { ...entry, rings: entry.rings ?? [] };
      }), snapshot, info.textWorkpack !== undefined);
      const missing = readMissing(info.missing);
      rememberSnapshot(state, snapshot, input.assumeSrgb);
      return { ...info, items, missing, supportsDraftSaveAs: true, supportsDraftFileName: true };
    }
    const snapshot = state.snapshot;
    const { assumeSrgb } = input;
    if (!snapshot || snapshot.sourceSha256 !== input.sourceSha256 || typeof assumeSrgb !== 'boolean'
      || !snapshot.verifiedColorInterpretations.has(assumeSrgb)) {
      throw new Error('图片或色彩解释已变化，请重新分析并审核选区');
    }
    if (type === 'image.uiSlice.ocr') {
      const { limit } = input;
      if (typeof limit !== 'number' || !Number.isInteger(limit) || limit < 1 || limit > 128) {
        throw new Error('文字候选数量无效');
      }
      const result = await execute({ type, sourcePath, sourceSha256: snapshot.sourceSha256, assumeSrgb, limit });
      assertActive();
      return result;
    }
    const includeSource = input.includeSource === true;
    const textWorkpack = input.textWorkpack === undefined ? undefined : object(input.textWorkpack);
    const items = readItems(input.items, snapshot, includeSource && textWorkpack !== undefined);
    const missing = readMissing(input.missing);
    const history: unknown = textWorkpack?.generationHistory ?? [];
    if (!Array.isArray(history) || history.length > 128) throw new Error('生成历史数量无效');
    if (textWorkpack !== undefined && (!includeSource || !Array.isArray(textWorkpack.images)
      || textWorkpack.images.length !== items.length || !Array.isArray(textWorkpack.texts)
      || (!textWorkpack.texts.length && !items.length && !history.length) || textWorkpack.texts.length + items.length > 128
      || new TextEncoder().encode(JSON.stringify(textWorkpack)).length > 896 * 1024)) {
      throw new Error('文字工作包格式或容量无效');
    }
    const historyDraftRef = input.historyDraftRef;
    if (historyDraftRef !== undefined && (typeof historyDraftRef !== 'string' || !/^[a-f0-9]{64}$/u.test(historyDraftRef))) throw new Error('生成历史工作包引用无效');
    const generationFiles: { id: string; path: string; placedSha256?: string }[] = [];
    if (history.length) {
      let root: string | null | undefined;
      for (const rawVersion of history) {
        const version = object(rawVersion);
        if (typeof version.id !== 'string' || !CANDIDATE_ID.test(version.id)) throw new Error('生成版本身份无效');
        const candidate = options.candidates?.get(version.id);
        if (!candidate) {
          if (!historyDraftRef) throw new Error('生成原图未绑定到当前会话或工作包');
          continue;
        }
        const selection = object(JSON.parse(candidate.selection));
        let recordedRect: unknown[];
        if (version.reference === 'crop') {
          const { x0, y0, x1, y1 } = object(selection.rect);
          recordedRect = [x0, y0, x1, y1];
          if (version.name !== selection.label || version.layer !== selection.index
            || JSON.stringify(version.rings) !== JSON.stringify(selection.rings)) throw new Error('生成版本与提交时的裁片不匹配');
        } else {
          const box = selection.normalizedBox;
          if (version.reference !== 'source' || version.name !== selection.name || !Array.isArray(box) || box.length !== 4
            || !Array.isArray(version.rings) || version.rings.length) throw new Error('生成版本与提交时的待补选区不匹配');
          recordedRect = [Math.floor(box[0] * snapshot.width / 1000), Math.floor(box[1] * snapshot.height / 1000),
            Math.ceil(box[2] * snapshot.width / 1000), Math.ceil(box[3] * snapshot.height / 1000)];
        }
        if (candidate.sourceSha256 !== snapshot.sourceSha256 || candidate.file.sha256 !== version.outputSha256
          || candidate.model !== version.model || candidate.provider !== version.provider || candidate.prompt !== version.prompt
          || candidate.description !== version.description || JSON.stringify(recordedRect) !== JSON.stringify(version.rect)
          || candidate.width !== version.width || candidate.height !== version.height || !isNativeMediaContentPath(candidate.file.relativePath, candidate.file.sha256)) {
          throw new Error('生成版本与原图回执不匹配');
        }
        const placed = candidate.placed;
        if (JSON.stringify(placed?.placement) !== JSON.stringify(version.placement)
          || (placed && placed.subject !== (version.reference === 'crop' && typeof version.ownerKey === 'string' && !!version.ownerKey))) {
          throw new Error('生成版本的尺寸校验状态与该候选不匹配');
        }
        root ??= await getProjectDataDir(context.expectedContext?.canvasId ?? context.projectId);
        if (!root) throw new Error('找不到生成原图所在的项目目录');
        generationFiles.push({ id: candidate.id, path: joinPath(root, candidate.file.relativePath),
          ...(placed ? { placedSha256: placed.file.sha256 } : {}) });
      }
    }
    const newDraft = includeSource && input.newDraft === true;
    const fileName = input.fileName;
    if (fileName !== undefined && (!includeSource || input.draftRef !== undefined
      || typeof fileName !== 'string' || !fileName.length || fileName.length > 255)) {
      throw new Error('新工作包文件名无效');
    }
    let draftRef: string | undefined;
    let selectionId: string | undefined;
    if (includeSource && input.draftRef !== undefined) {
      if (typeof input.draftRef !== 'string' || !/^[a-f0-9]{64}$/u.test(input.draftRef) || newDraft) {
        throw new Error('当前草稿关联已失效，请重新打开草稿或另存为');
      }
      draftRef = input.draftRef;
    } else {
      const selected = await execute<string | null>({
        type: 'image.uiSlice.pick', purpose: includeSource ? 'saveDraft' : 'export',
        ...(fileName !== undefined ? { fileName } : {}),
      });
      if (typeof selected !== 'string') return { cancelled: true };
      selectionPending = true;
      selectionId = selected;
    }
    await resolvePluginUiSliceSource(context, resources).then((currentPath) => {
      if (currentPath !== sourcePath) throw new Error('源图已改变，请重新打开切图界面');
    });
    const receipt = await execute<{ draftRef?: string; fileName: string; assetCount: number }>(
      { type, sourcePath, selectionId, items, missing, includeSource, newDraft, draftRef, textWorkpack,
        ...(history.length ? { generationFiles, historyDraftRef } : {}), sourceSha256: snapshot.sourceSha256, assumeSrgb },
    );
    selectionPending = false;
    assertActive();
    return receipt;
  } finally {
    signal.removeEventListener('abort', cancel);
    if (selectionPending) await cancel();
  }
}
