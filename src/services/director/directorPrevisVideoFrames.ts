import { blobToDataUrl } from '../../store/store.utils';
import { extractPluginVideoFrames } from '../plugins/pluginVideoFrameService';
import { createVideoInput } from '../videoEditorMediaService';

const MIN_FRAME_COUNT = 16;
const MAX_FRAME_COUNT = 24;

async function readVideoTimeline(url: string, signal: AbortSignal) {
  signal.throwIfAborted();
  const input = await createVideoInput(url);
  let disposed = false;
  const dispose = () => {
    if (disposed) return;
    disposed = true;
    input.dispose();
  };
  signal.addEventListener('abort', dispose, { once: true });
  try {
    signal.throwIfAborted();
    const track = await input.getPrimaryVideoTrack();
    if (!track || !await track.canDecode()) throw new Error('视频轨无法解码');
    const [firstTimestamp, end, duration] = await Promise.all([
      track.getFirstTimestamp(),
      track.computeDuration(),
      input.computeDuration(),
    ]);
    signal.throwIfAborted();
    const start = Math.max(0, firstTimestamp);
    if (![start, end, duration].every(Number.isFinite) || start >= end || end > duration || duration <= 0) {
      throw new Error('视频时间范围无效');
    }
    return { start, end, duration };
  } finally {
    signal.removeEventListener('abort', dispose);
    dispose();
  }
}

export async function prepareDirectorPrevisVideoFrames(
  url: string,
  signal: AbortSignal,
): Promise<{ imageUrl: string; context: string; duration: number }> {
  try {
    const { start, end, duration } = await readVideoTimeline(url, signal);
    // 视频轨终点是开区间，音轨可能在最后一个画面后仍然持续。
    const span = end - start;
    const last = end - Math.min(0.001, span / 1_000);
    const count = Math.min(MAX_FRAME_COUNT, Math.max(MIN_FRAME_COUNT, Math.ceil(span * 3)));
    const samples = Array.from({ length: count }, (_, index) => ({
      key: `frame-${String(index + 1).padStart(2, '0')}`,
      time: start + (last - start) * index / (count - 1),
    }));
    const batch = await extractPluginVideoFrames({ url, mode: 'analysis', samples, signal });
    signal.throwIfAborted();
    if (!batch.contactSheet || batch.frames.length !== samples.length || batch.frames.some((frame) => 'error' in frame)) {
      throw new Error('未能生成完整的视频抽帧图');
    }
    const { bytes, mediaType } = batch.contactSheet;
    const imageUrl = await blobToDataUrl(new Blob([new Uint8Array(bytes)], { type: mediaType }));
    signal.throwIfAborted();
    const context = [
      `附加的预演视频抽帧图来自 ${duration.toFixed(3)} 秒的原视频，按从左到右、从上到下排列。`,
      '每格标签为原视频实际解码时间。结合邻帧判断人物走位、机位变化和明显切镜，区分镜头运动与人物运动。',
      '时间标签之间的动作可做合理插值；连续相同画面可能表示停顿，避免用单张图推断未观察到的位移。',
    ].join('\n');
    return { imageUrl, context, duration };
  } catch (error) {
    signal.throwIfAborted();
    throw new Error('无法读取预演视频画面，请重新选择可播放的视频节点', { cause: error });
  }
}
