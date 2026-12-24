/** 本地搭景只接收有限几何参数。预览及其生命周期均不进入节点数据。 */
import { invoke } from '@tauri-apps/api/core';
import { useAppStore } from '../../store/useAppStore';
import { generateText } from '../ai/generateText';
import { isCodexTextRef } from '../ai/codexTextModel';
import { completeCanvasDerivation, isCanvasDerivationFresh, registerCanvasDerivation } from '../canvasDerivationGuard';
import { isTauriEnv } from '../fileService';
import { getActiveDirectorNodeOperation, startDirectorNodeOperation } from './directorNodeOperationService';

export interface ScultaInstallation {
  platform: 'windows-x64' | 'macos-x64' | 'macos-arm64' | 'unsupported';
  status: 'ready' | 'missing' | 'incompatible' | 'unsupported';
}

export interface ScultaPreview {
  imageUrl: string;
  partCount: number;
  openInBlender: (signal: AbortSignal) => Promise<void>;
  discard: () => void;
}

export const SCULTA_DESCRIPTION_LIMIT = 4000;
const errors = {
  SCULTA_MISSING: '未找到 Sculta，请安装后重新检测',
  SCULTA_INCOMPATIBLE: 'Sculta 版本或文件校验不匹配，请使用官方 0.4.7 版本',
  SCULTA_INVALID: '白模参数无效，请简化场景描述后重试',
  SCULTA_BUSY: '已有任务在运行，请稍后重新生成白模',
  SCULTA_FAILED: 'Sculta 搭景失败，请检查安装或简化场景后重试',
  SCULTA_TIMEOUT: '搭景超时，请减少物件数量后重试',
  SCULTA_UNSUPPORTED: 'AI 搭景需要 Windows x64 或 macOS 桌面版',
  SCULTA_STALE: '预览已过期或工程已变化，请重新生成白模',
  SCULTA_MODEL: '白模规划失败，请检查文本模型配置后重试',
} as const;

export class ScultaError extends Error {
  constructor(code: keyof typeof errors, options?: ErrorOptions) {
    super(errors[code], options);
    this.name = 'ScultaError';
  }
}

export async function checkSculta(): Promise<ScultaInstallation> {
  if (!isTauriEnv()) return { platform: 'unsupported', status: 'unsupported' };
  return invoke<ScultaInstallation>('director_sculta', { request: { action: 'check' } });
}

function release(request: { action: 'cancel'; requestId: string } | { action: 'discard'; previewId: string }) {
  void invoke('director_sculta', { request }).catch(() => { /* 原生侧也会回收过期预览。 */ });
}

const RULES = [
  '把用户描述规划为可独立选取的 Blender 白模物件，只输出一个 JSON 对象，禁止说明、脚本、路径、URL 和建模语言。',
  '顶层仅 parts 数组，1–96 项。每项只含 name、shape、size、center，可选 yaw 和 cutouts。不同物件必须分开命名。',
  'name 唯一，以英文字母开头，仅英文、数字和下划线，最多 32 字符。shape 仅 box、cylinder 或 sphere。',
  '右手系，Z 向上，地面 z=0，单位米。size=[长,宽,高] 为 X/Y/Z 三轴全尺寸，每轴 0.01–100，圆柱沿 Z，球和圆柱可非均匀缩放。',
  'center=[x,y,z] 为物件世界中心，坐标绝对值≤100。yaw 绕 Z 轴旋转，单位度，范围 -360 到 360。',
  '只有 box 可含 cutouts 数组，最多 4 个矩形孔，仅有 size 和 center，center 相对旋转前的本体中心，开孔应略穿透墙体。',
  '室内布景尽量不封顶，镜头前方留空。支撑物接地，避免物件悬空或重叠。',
  '示例：{"parts":[{"name":"wall","shape":"box","size":[6,0.15,3],"center":[0,2,1.5],"cutouts":[{"size":[1,0.3,2.2],"center":[1,0,-0.5]}]},{"name":"stool","shape":"cylinder","size":[0.4,0.4,0.45],"center":[0,0,0.225]}]}',
].join('\n');

function invalid(): never { throw new ScultaError('SCULTA_INVALID'); }

function record(value: unknown, keys: string[]): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)
    || Object.keys(value).some((key) => !keys.includes(key))) invalid();
  return value as Record<string, unknown>;
}

function validateBox(obj: Record<string, unknown>): void {
  const vector = (value: unknown, min: number) => Array.isArray(value) && value.length === 3
    && value.every((n) => Number.isFinite(n) && n >= min && n <= 100);
  if (!vector(obj.size, 0.01) || !vector(obj.center, -100)) invalid();
}

function parseScene(reply: string) {
  if (typeof reply !== 'string' || reply.length > 96 * 1024) invalid();
  let value: unknown;
  try {
    value = JSON.parse(reply.trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, ''));
  } catch (cause) { throw new ScultaError('SCULTA_INVALID', { cause }); }
  const { parts } = record(value, ['parts']);
  if (!Array.isArray(parts) || !parts.length || parts.length > 96) invalid();
  const names = new Set<string>();
  for (const item of parts) {
    const part = record(item, ['name', 'shape', 'size', 'center', 'yaw', 'cutouts']);
    if (typeof part.name !== 'string' || !/^[A-Za-z][A-Za-z0-9_]{0,31}$/.test(part.name) || names.has(part.name)) invalid();
    names.add(part.name);
    if (part.shape !== 'box' && part.shape !== 'cylinder' && part.shape !== 'sphere') invalid();
    if (part.yaw !== undefined && (typeof part.yaw !== 'number' || !(Math.abs(part.yaw) <= 360))) invalid();
    validateBox(part);
    if (part.cutouts !== undefined) {
      if (part.shape !== 'box' || !Array.isArray(part.cutouts) || part.cutouts.length > 4) invalid();
      for (const cutout of part.cutouts) validateBox(record(cutout, ['size', 'center']));
    }
  }
  return { parts };
}

export async function generateScultaPreview(options: {
  nodeId: string; description: string; model: string; provider: string; signal: AbortSignal;
}): Promise<ScultaPreview> {
  const { nodeId, model, provider, signal } = options;
  signal.throwIfAborted();
  if (!isTauriEnv()) throw new ScultaError('SCULTA_UNSUPPORTED');
  const description = options.description.trim();
  if (!description || description.length > SCULTA_DESCRIPTION_LIMIT || /@[a-zA-Z]*\{/.test(description)) {
    throw new ScultaError('SCULTA_INVALID');
  }
  if (!provider || !model) throw new ScultaError('SCULTA_MODEL');
  const initial = useAppStore.getState();
  const data = initial.nodes.find((item) => item.id === nodeId && item.type === 'ai-director')?.data;
  if (!data || data.directorRuntimeKind !== 'blender') throw new ScultaError('SCULTA_STALE');
  const instanceId = (typeof data.directorInstanceId === 'string' && data.directorInstanceId) || nodeId;
  const requestId = crypto.randomUUID().replaceAll('-', '');
  const controller = new AbortController();
  const abort = () => controller.abort();
  const guard = registerCanvasDerivation(initial, nodeId, { onCancel: abort });
  if (!guard) throw new ScultaError('SCULTA_STALE');
  const assertFresh = () => {
    signal.throwIfAborted();
    const state = useAppStore.getState();
    const current = state.nodes.find((item) => item.id === nodeId && item.type === 'ai-director')?.data;
    if (controller.signal.aborted || !isCanvasDerivationFresh(guard, state)
      || current?.directorRuntimeKind !== 'blender' || current.directorInstanceId !== data.directorInstanceId
      || current.directorScene !== data.directorScene || current.directorResultManifest !== data.directorResultManifest) {
      throw new ScultaError('SCULTA_STALE');
    }
    if (getActiveDirectorNodeOperation(nodeId)) throw new ScultaError('SCULTA_BUSY');
  };
  signal.addEventListener('abort', abort, { once: true });
  let id: string | undefined;
  const discard = () => {
    completeCanvasDerivation(guard);
    if (id) release({ action: 'discard', previewId: id });
    id = undefined;
  };
  try {
    assertFresh();
    // 安装可能在打开面板后失效，先核实本机 CLI，再发起可能计费的模型请求。
    const { status } = await checkSculta();
    assertFresh();
    if (status !== 'ready') throw new ScultaError(status === 'missing' ? 'SCULTA_MISSING'
      : status === 'incompatible' ? 'SCULTA_INCOMPATIBLE' : 'SCULTA_UNSUPPORTED');
    // 不自动附加已连线媒体，不把用户输入当作 Sculta 指令。
    const reply = await generateText({
      prompt: RULES + '\n用户描述：' + JSON.stringify(description), provider, model, signal: controller.signal,
      ...(isCodexTextRef(model) ? { codexScope: { projectId: guard.projectId, nodeId } } : {}),
    }).catch((cause: unknown) => {
      assertFresh();
      throw new ScultaError('SCULTA_MODEL', { cause });
    });
    assertFresh();
    const scene = parseScene(reply);
    const cancel = () => release({ action: 'cancel', requestId });
    controller.signal.addEventListener('abort', cancel, { once: true });
    const result = await invoke<{ previewId: string; pngBase64: string }>('director_sculta', {
      request: { action: 'generate', requestId, projectId: guard.projectId, instanceId, scene },
    }).catch((cause: unknown) => {
      assertFresh();
      if (cause === 'SCULTA_CANCELLED') throw new DOMException('Cancelled', 'AbortError');
      const code = typeof cause === 'string' && Object.hasOwn(errors, cause) ? cause as keyof typeof errors : 'SCULTA_FAILED';
      throw new ScultaError(code, { cause });
    }).finally(() => controller.signal.removeEventListener('abort', cancel));
    if (typeof result?.previewId !== 'string' || !/^[0-9a-f]{64}$/.test(result.previewId)) throw new ScultaError('SCULTA_FAILED');
    id = result.previewId;
    assertFresh();
    if (typeof result.pngBase64 !== 'string' || !result.pngBase64.startsWith('iVBORw0KGgo')
      || result.pngBase64.length > 16 * 1024 * 1024 || !/^[A-Za-z0-9+/]+={0,2}$/.test(result.pngBase64)) {
      throw new ScultaError('SCULTA_FAILED');
    }
    const expiresAt = Date.now() + 30 * 60 * 1000;
    return {
      imageUrl: 'data:image/png;base64,' + result.pngBase64,
      partCount: scene.parts.length,
      discard,
      async openInBlender(importSignal) {
        importSignal.throwIfAborted();
        assertFresh();
        if (!id || Date.now() >= expiresAt) throw new ScultaError('SCULTA_STALE');
        // 先移交所有权，关闭弹窗时不得删除仍在启动中的任务素材。
        const previewId = id;
        id = undefined;
        completeCanvasDerivation(guard);
        try {
          await startDirectorNodeOperation({
            nodeId, operation: 'open-editor', sceneSource: data.directorResultManifest ? 'saved-blender' : 'director-scene',
          }, { source: 'ui', projectId: guard.projectId }, {
            allowSetup: true, baseRevision: guard.baseRevision, signal: importSignal, scultaPreviewId: previewId,
          });
        } catch (error) {
          release({ action: 'discard', previewId });
          throw error;
        }
      },
    };
  } catch (error) {
    discard();
    throw error;
  } finally {
    signal.removeEventListener('abort', abort);
  }
}
