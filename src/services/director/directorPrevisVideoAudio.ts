import { AudioBufferSink } from 'mediabunny';
import { createVideoInput } from '../videoEditorMediaService';

const WINDOW_SECONDS = 2;
const MAX_WINDOWS = 12;
const MAX_BUFFERS_PER_WINDOW = 600;
const SAMPLES_PER_SECOND = 1_000;

function describeAudioLevel(sumSquares: number, samples: number): string {
  if (!samples) return '无可用采样';
  const level = Math.sqrt(sumSquares / samples);
  if (level < 0.0032) return '接近静音';
  if (level < 0.032) return '声音较轻';
  return '声音较明显';
}

/** 仅采样原片时间轴上的音量，用于辅助判断节奏和停顿。 */
export async function prepareDirectorPrevisVideoAudio(url: string, duration: number, signal: AbortSignal): Promise<string> {
  signal.throwIfAborted();
  if (!Number.isFinite(duration) || duration <= 0) return '音轨状态未知，无法标记时间。';

  let input: Awaited<ReturnType<typeof createVideoInput>> | undefined;
  const dispose = () => {
    input?.dispose();
    input = undefined;
  };
  try {
    input = await createVideoInput(url);
    signal.addEventListener('abort', dispose, { once: true });
    signal.throwIfAborted();
    const track = await input.getPrimaryAudioTrack();
    signal.throwIfAborted();
    if (!track) return '未检测到音轨。';
    const canDecode = await track.canDecode();
    signal.throwIfAborted();
    if (!canDecode) return '音轨无法解码，按画面分析。';

    const sink = new AudioBufferSink(track);
    const windowCount = Math.min(MAX_WINDOWS, Math.ceil(duration / WINDOW_SECONDS));
    const spacing = duration / windowCount;
    const windowLength = Math.min(WINDOW_SECONDS, spacing);
    const observations: string[] = [];
    for (let windowIndex = 0; windowIndex < windowCount; windowIndex += 1) {
      signal.throwIfAborted();
      const start = windowIndex * spacing + (spacing - windowLength) / 2;
      const end = Math.min(duration, start + windowLength);
      let sumSquares = 0;
      let samples = 0;
      let bufferCount = 0;
      for await (const { buffer, timestamp } of sink.buffers(start, end)) {
        signal.throwIfAborted();
        const { sampleRate, numberOfChannels, length } = buffer;
        if (++bufferCount > MAX_BUFFERS_PER_WINDOW || !Number.isFinite(timestamp)
          || !Number.isFinite(sampleRate) || sampleRate < 8_000 || sampleRate > 192_000
          || numberOfChannels < 1 || numberOfChannels > 32
          || length < 1 || length > sampleRate * 4) {
          throw new Error('音轨采样超出分析范围');
        }
        const first = Math.max(0, Math.ceil((start - timestamp) * sampleRate));
        const last = Math.min(length, Math.ceil((end - timestamp) * sampleRate));
        const stride = Math.max(1, Math.floor(sampleRate / SAMPLES_PER_SECOND));
        for (let channel = 0; channel < numberOfChannels; channel += 1) {
          const values = buffer.getChannelData(channel);
          for (let index = first; index < last; index += stride) {
            const value = values[index];
            sumSquares += value * value;
            samples += 1;
          }
        }
      }
      if (!Number.isFinite(sumSquares)) throw new Error('音轨采样无效');
      observations.push(`${start.toFixed(2)}–${end.toFixed(2)} 秒 ${describeAudioLevel(sumSquares, samples)}`);
    }
    signal.throwIfAborted();
    return ['原片音轨音量抽样。仅用于辅助判断停顿和节奏，未识别对白、音乐或音效。', ...observations].join('\n');
  } catch (error) {
    signal.throwIfAborted();
    if (error instanceof Error && error.name === 'AbortError') throw error;
    return '音轨活动无法分析，按画面分析。';
  } finally {
    signal.removeEventListener('abort', dispose);
    dispose();
  }
}
