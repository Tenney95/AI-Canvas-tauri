/** Offline render. The live renderer retains the exact meshes used to approve the edit. */
import {
  AudioBufferSource, BufferTarget, CanvasSource, EncodedAudioPacketSource, Mp4OutputFormat, NullTarget, Output,
  canEncodeAudio, canEncodeVideo, type EncodedPacket,
} from 'mediabunny';
import { blobToDataUrl } from '../../../store/store.utils';
import type { CinemaScene } from '../../../types/directorCinema';
import type { CinemaRenderer } from './renderer';
import { CINEMA_FPS } from './schema';

const width = 1920, height = 1080;
const videoBitrate = 22_000_000, audioBitrate = 192_000;
// Eight stratified sub-pixel positions, centred on the playhead with a 148-degree shutter.
const samples = [
  [1, 6], [5, 2], [7, 5], [3, 1], [4, 7], [0, 3], [2, 0], [6, 4],
].map(([x, y], i) => ({
  offset: ((i + 0.5) / 8 - 0.5) * 0.41,
  jitter: [(x + 0.5) / 8 - 0.5, (y + 0.5) / 8 - 0.5] as const,
  weight: 1 / (i + 1),
}));

function drawExposure(renderer: CinemaRenderer, context: CanvasRenderingContext2D, frame: number) {
  for (const sample of samples) {
    renderer.draw((frame + sample.offset) / CINEMA_FPS, width, height, undefined, sample.jitter);
    context.globalAlpha = sample.weight;
    context.drawImage(renderer.canvas, 0, 0);
  }
}

// AAC frames hold 1024 samples. Keep the compressed data, but trim encoder padding from the last
// packet's presentation interval so the MP4 duration matches the number of video frames.
async function encodeScore(buffer: AudioBuffer, signal: AbortSignal) {
  const packets: { packet: EncodedPacket; meta?: EncodedAudioChunkMetadata }[] = [];
  const sink = new Output({ format: new Mp4OutputFormat(), target: new NullTarget() });
  const source = new AudioBufferSource({
    codec: 'aac', bitrate: audioBitrate,
    onEncodedPacket(packet, meta) {
      const remaining = buffer.duration - packet.timestamp;
      if (remaining <= 0) return;
      packets.push({ packet: remaining < packet.duration ? packet.clone({ duration: remaining }) : packet, meta });
    },
  });
  try {
    sink.addAudioTrack(source);
    await sink.start();
    signal.throwIfAborted();
    await source.add(buffer);
    source.close();
    await sink.finalize();
    const last = packets.at(-1)?.packet;
    return last && Math.abs(last.timestamp + last.duration - buffer.duration) < 1 / buffer.sampleRate ? packets : null;
  } catch {
    await sink.cancel().catch(() => undefined);
    signal.throwIfAborted();
    return null;
  }
}

export async function renderCinemaVideo(renderer: CinemaRenderer, scene: CinemaScene, soundtrack: AudioBuffer,
  signal: AbortSignal, progress: (ratio: number) => void): Promise<string> {
  signal.throwIfAborted();
  const count = Math.round(scene.duration * CINEMA_FPS);
  if (soundtrack.length * CINEMA_FPS !== count * soundtrack.sampleRate || soundtrack.numberOfChannels !== 2) {
    throw new Error('声音与画面时长不匹配');
  }
  const [avc, aac] = await Promise.all([
    canEncodeVideo('avc', { width, height, bitrate: videoBitrate }).catch(() => false),
    canEncodeAudio('aac', {
      numberOfChannels: soundtrack.numberOfChannels, sampleRate: soundtrack.sampleRate, bitrate: audioBitrate,
    }).catch(() => false),
  ]);
  signal.throwIfAborted();
  if (!avc) throw new Error('当前设备不支持 1080p H.264 编码');
  // WebKit adds leading samples. Match the timeline editor's PCM fallback there and if AAC is unavailable.
  const packets = aac && !/Macintosh|Mac OS X/.test(navigator.userAgent) ? await encodeScore(soundtrack, signal) : null;
  signal.throwIfAborted();
  const surface = document.createElement('canvas');
  surface.width = width;
  surface.height = height;
  const context = surface.getContext('2d', { alpha: false });
  if (!context) throw new Error('无法创建视频画布');
  const target = new BufferTarget();
  const output = new Output({ target, format: new Mp4OutputFormat() });
  const video = new CanvasSource(surface, { codec: 'avc', bitrate: videoBitrate, keyFrameInterval: 1 });
  const audio = packets ? new EncodedAudioPacketSource('aac') : new AudioBufferSource({ codec: 'pcm-s16' });
  let finalized = false;
  try {
    output.addVideoTrack(video, { frameRate: CINEMA_FPS });
    output.addAudioTrack(audio);
    await output.start();
    for (let frame = 0; frame < count; frame++) {
      signal.throwIfAborted();
      drawExposure(renderer, context, frame);
      await video.add(frame / CINEMA_FPS, 1 / CINEMA_FPS);
      signal.throwIfAborted();
      progress((frame + 1) / count);
      // Let the webview paint progress and dispatch cancellation even with a hardware encoder.
      if (frame % 2 === 0) await new Promise<void>((resolve) => setTimeout(resolve, 0));
    }
    video.close();
    signal.throwIfAborted();
    if (audio instanceof AudioBufferSource) {
      await audio.add(soundtrack);
    } else {
      for (const { packet, meta } of packets!) {
        signal.throwIfAborted();
        await audio.add(packet, meta);
      }
    }
    audio.close();
    signal.throwIfAborted();
    await output.finalize();
    finalized = true;
    signal.throwIfAborted();
    if (!target.buffer?.byteLength) throw new Error('未能生成电影文件');
    return await blobToDataUrl(new Blob([target.buffer], { type: 'video/mp4' }));
  } finally {
    video.close();
    audio.close();
    if (!finalized) await output.cancel().catch(() => undefined);
    surface.width = surface.height = 1;
  }
}
