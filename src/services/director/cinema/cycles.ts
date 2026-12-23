/** Run only the fixed desktop Cycles job. The preview owns the geometry, the shot owns all canvas writes. */
import { useAppStore } from '../../../store/useAppStore';
import { blobToDataUrl } from '../../../store/store.utils';
import type { CinemaReference, CinemaScene } from '../../../types/directorCinema';
import { MEDIA_DATA_URL_BYTE_LIMITS } from '../../mediaDataUrl';
import { readVerifiedProjectFile } from '../../fs/projectFiles';
import { assertProjectExpectedContextCurrent, captureLegacyCanvasContext } from '../../projectExecutionContext';
import { detectDirectorBlenderInstallation, runDirectorCinemaCycles } from '../directorBlenderRuntimeService';
import { withDirectorShot } from '../directorShotService';
import { CINEMA_FPS } from './schema';
import { assertCinemaRevision, saveCinemaVideo } from './service';

interface CyclesView {
  scene: CinemaScene;
  snapshot: (signal: AbortSignal) => Promise<string>;
}

export function cyclesError(cause: unknown) {
  if (cause instanceof Error) {
    if (cause.name === 'ProjectExecutionContextError') return '画布已有变化，本次结果未写入';
    if (cause.message === '请先选择 Blender') return '未检测到唯一安装，请选择 Blender 应用';
    if (cause.message === '模型过于复杂，超出精渲上限') return cause.message;
  }
  return 'Cycles 精渲失败，请检查 Blender、显存和项目存储';
}

// Bind before waiting for audio, lazy imports or device discovery.
function captureRender(nodeId: string, signal: AbortSignal) {
  signal.throwIfAborted();
  const state = useAppStore.getState();
  const expectedContext = captureLegacyCanvasContext(state);
  const node = state.nodes.find((n) => n.id === nodeId && n.type === 'ai-director');
  if (!expectedContext || node?.data.directorRuntimeKind !== 'ai-cinema') {
    throw new DOMException('画布已有变化，本次结果未写入', 'AbortError');
  }
  return { projectId: expectedContext.canvasId, expectedContext, directorInstanceId: node.data.directorInstanceId || nodeId };
}

async function render(binding: ReturnType<typeof captureRender>, view: CyclesView, signal: AbortSignal, frame?: number) {
  const { expectedContext, projectId } = binding;
  const check = () => {
    signal.throwIfAborted();
    assertProjectExpectedContextCurrent(expectedContext, useAppStore.getState());
  };
  check();
  if (!await detectDirectorBlenderInstallation()) throw new Error('请先选择 Blender');
  check();
  const cinemaSnapshot = await view.snapshot(signal);
  check();
  const result = await runDirectorCinemaCycles({
    ...binding, cinemaSnapshot,
    ...(frame === undefined ? { operation: 'render-video' } : { operation: 'render-frame', targetFrame: frame }),
  }, { signal });
  check();
  const artifact = frame === undefined ? result.video?.artifact : result.frame?.artifact;
  if (!artifact || (artifact.kind === 'frame-image' ? artifact.frame !== frame
    : artifact.fps !== CINEMA_FPS || artifact.startFrame !== 0 ||
      artifact.endFrame !== Math.round(view.scene.duration * CINEMA_FPS) - 1)) {
    throw new Error('精渲结果与当前镜头不匹配');
  }
  const { relativePath, sha256, bytes } = artifact;
  const data = await readVerifiedProjectFile({
    projectId, reference: { relativePath, sha256, bytes },
    maxBytes: frame === undefined ? MEDIA_DATA_URL_BYTE_LIMITS.video : MEDIA_DATA_URL_BYTE_LIMITS.image,
  });
  check();
  return data;
}

export function previewCyclesFrame(nodeId: string, expected: CinemaReference | undefined, view: CyclesView,
  frame: number, signal: AbortSignal) {
  return withDirectorShot('ai-cinema', nodeId, signal, async (context) => {
    assertCinemaRevision(context, expected);
    const png = await render(captureRender(nodeId, context.signal), view, context.signal, frame);
    const url = await blobToDataUrl(new Blob([Uint8Array.from(png)], { type: 'image/png' }));
    context.assertFresh();
    return url;
  });
}

export function exportCyclesFilm(nodeId: string, expected: CinemaReference,
  view: CyclesView & { soundtrack: Promise<AudioBuffer> }, signal: AbortSignal, onMux: () => void) {
  return saveCinemaVideo(nodeId, expected, async (output) => {
    const binding = captureRender(nodeId, output);
    const [video, sound] = await Promise.all([import('./video'), view.soundtrack]);
    const mp4 = await render(binding, view, output);
    onMux();
    return video.muxCyclesVideo(mp4, view.scene, sound, output);
  }, signal);
}
