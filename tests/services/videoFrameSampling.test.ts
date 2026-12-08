/**
 * videoFrameSampling — 回归测试：video editor ordered frame sampling。
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  yielded: [] as Array<{
    canvas: { width: number; height: number };
    timestamp: number;
    duration: number;
  } | null>,
  sinkOptions: undefined as Record<string, unknown> | undefined,
  receivedTimestamps: [] as number[],
  getPrimaryVideoTrack: vi.fn(),
  disposeInput: vi.fn(),
  beforeYield: undefined as (() => void) | undefined,
}));

vi.mock('mediabunny', () => {
  class EmptyClass {}
  class Input {
    getPrimaryVideoTrack = mocks.getPrimaryVideoTrack;
    dispose = mocks.disposeInput;
  }
  class CanvasSink {
    constructor(_track: unknown, options: Record<string, unknown>) {
      mocks.sinkOptions = options;
    }

    async *canvasesAtTimestamps(timestamps: Iterable<number>) {
      mocks.receivedTimestamps = [...timestamps];
      mocks.beforeYield?.();
      for (const item of mocks.yielded) yield item;
    }
  }
  return {
    ALL_FORMATS: [],
    AudioBufferSource: EmptyClass,
    BlobSource: EmptyClass,
    BufferTarget: EmptyClass,
    CanvasSink,
    CanvasSource: EmptyClass,
    CustomSource: EmptyClass,
    EncodedAudioPacketSource: EmptyClass,
    EncodedPacketSink: EmptyClass,
    EncodedVideoPacketSource: EmptyClass,
    Input,
    Mp4OutputFormat: EmptyClass,
    Output: EmptyClass,
    QUALITY_HIGH: 0.9,
    QUALITY_MEDIUM: 0.7,
  };
});

import { decodeVideoFrameAt, extractFramesAtTimestamps } from '../../src/services/videoEditorMediaService';

describe('video editor ordered frame sampling', () => {
  it('uses one ordered CanvasSink pipeline and preserves requested versus actual timestamps', async () => {
    mocks.yielded = [
      { canvas: { width: 320, height: 180 }, timestamp: 0.96, duration: 0.04 },
      null,
      { canvas: { width: 320, height: 180 }, timestamp: 2.04, duration: 0.04 },
    ];
    const input = {
      getPrimaryVideoTrack: vi.fn(async () => ({ canDecode: vi.fn(async () => true) })),
    };

    const result = await extractFramesAtTimestamps(input as never, {
      timestamps: [1, 1.5, 2],
      height: 180,
    });

    expect(mocks.receivedTimestamps).toEqual([1, 1.5, 2]);
    expect(mocks.sinkOptions).toEqual({ height: 180, fit: 'contain', poolSize: 0 });
    expect(result[0]).toMatchObject({ requestedTime: 1, actualTime: 0.96, duration: 0.04 });
    expect(result[1]).toBeNull();
    expect(result[2]).toMatchObject({ requestedTime: 2, actualTime: 2.04 });
  });

  it('rejects non-monotonic input before constructing the sink', async () => {
    const input = { getPrimaryVideoTrack: vi.fn() };
    await expect(extractFramesAtTimestamps(input as never, {
      timestamps: [2, 1],
      height: 180,
    })).rejects.toThrow('单调递增');
    expect(input.getPrimaryVideoTrack).not.toHaveBeenCalled();
  });
});

describe('direct video frame decoding', () => {
  const source = 'https://example.test/video.mp4';
  const track = {
    displayWidth: 1920,
    displayHeight: 1080,
    canDecode: vi.fn(async () => true),
    getFirstTimestamp: vi.fn(async () => 0.125),
    computeDuration: vi.fn(async () => 4.2),
  };

  beforeEach(() => {
    mocks.getPrimaryVideoTrack.mockReset().mockResolvedValue(track);
    mocks.disposeInput.mockClear();
    mocks.beforeYield = undefined;
    mocks.receivedTimestamps = [];
    mocks.sinkOptions = undefined;
    mocks.yielded = [{ canvas: { width: 1280, height: 720 }, timestamp: 0.125, duration: 0.04 }];
  });

  it.each([[0, 0.125], [2.75, 2.75], [12, 4.199999], ['last', 4.199999]] as const)(
    'samples %s within the primary video track',
    async (time, expected) => {
      const result = await decodeVideoFrameAt(source, time, 1280, new AbortController().signal);
      expect(mocks.receivedTimestamps).toHaveLength(1);
      expect(mocks.receivedTimestamps[0]).toBeCloseTo(expected, 8);
      expect(mocks.sinkOptions).toEqual({ width: 1280, fit: 'contain', poolSize: 0 });
      expect(result).toMatchObject({ actualTime: 0.125, width: 1280, height: 720 });
      expect(result?.canvas).toBe(mocks.yielded[0]?.canvas);
      expect(mocks.disposeInput).toHaveBeenCalledOnce();
    },
  );

  it('limits the display height for portrait video with a rotated track', async () => {
    mocks.getPrimaryVideoTrack.mockResolvedValue({ ...track, displayWidth: 540, displayHeight: 1920 });
    await decodeVideoFrameAt(source, 0, 1280, new AbortController().signal);
    expect(mocks.sinkOptions).toEqual({ height: 1280, fit: 'contain', poolSize: 0 });
  });

  it('returns null and disposes the input when the source has no readable video frame', async () => {
    mocks.yielded = [null];
    await expect(decodeVideoFrameAt(source, 0, 1280, new AbortController().signal)).resolves.toBeNull();
    expect(mocks.disposeInput).toHaveBeenCalledOnce();
  });

  it('interrupts the input on abort and releases an already queued frame', async () => {
    const controller = new AbortController();
    const canvas = mocks.yielded[0]!.canvas;
    mocks.beforeYield = () => {
      controller.abort();
      expect(mocks.disposeInput).toHaveBeenCalledOnce();
    };
    await expect(decodeVideoFrameAt(source, 'last', 1280, controller.signal)).rejects.toMatchObject({ name: 'AbortError' });
    expect(mocks.disposeInput).toHaveBeenCalledOnce();
    expect(canvas).toEqual({ width: 1, height: 1 });
  });
});
