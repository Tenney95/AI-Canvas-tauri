/**
 * videoEditorSources — 回归测试：video editor source cache。
 */
import { act, createElement } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { VideoEditorClip } from '../../src/types/videoEditor';
import { createHostRenderer, node, text } from './reactHostRenderer';
import {
  pruneVideoEditorSources,
  useVideoEditorSources,
  type SourceState,
} from '../../src/components/videoEditor/useVideoEditorSources';

const media = vi.hoisted(() => ({
  createVideoInput: vi.fn(), probeVideoSource: vi.fn(), extractThumbnails: vi.fn(), extractWaveform: vi.fn(),
}));
vi.mock('../../src/services/videoEditorMediaService', () => media);
vi.mock('../../src/services/videoAudioMixer', () => ({ extractWaveform: media.extractWaveform }));

function source(url: string): SourceState {
  return { url, probe: null, thumbnails: [`${url}#thumb`] };
}

describe('video editor source cache', () => {
  it('drops sources that are no longer referenced by any clip', () => {
    const keep = source('asset://keep.mp4');
    const remove = source('asset://remove.mp4');

    expect(pruneVideoEditorSources({
      [keep.url]: keep,
      [remove.url]: remove,
    }, [keep.url])).toEqual({ [keep.url]: keep });
  });

  it('preserves object identity when no cache entry needs pruning', () => {
    const keep = source('asset://keep.mp4');
    const previous = { [keep.url]: keep };

    expect(pruneVideoEditorSources(previous, [keep.url])).toBe(previous);
  });
});

describe('video editor source loading', () => {
  const renderer = createHostRenderer();
  const video: VideoEditorClip = {
    id: 'a', kind: 'video', fileName: 'a.mp4', sourceUrl: 'asset://a.mp4',
    timelineStart: 0, sourceIn: 0, sourceOut: 3,
  };
  const dispose = vi.fn();
  const onProbed = vi.fn();
  let container = node('root');
  let root: ReturnType<typeof renderer.createRoot>;
  let finishThumbnails: (thumbnails: string[]) => void;

  function Preview({ clips, audioClipIds }: { clips: VideoEditorClip[]; audioClipIds?: ReadonlySet<string> }) {
    const { sources, loading } = useVideoEditorSources(clips, onProbed, audioClipIds);
    return createElement('output', null, JSON.stringify({ sources, loading }));
  }
  async function render(clips: VideoEditorClip[] | null, audioClipIds?: ReadonlySet<string>) {
    await act(async () => {
      renderer.updateContainer(clips ? createElement(Preview, { clips, audioClipIds }) : null, root, null);
    });
  }
  beforeEach(() => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    vi.clearAllMocks();
    container = node('root');
    root = renderer.createRoot(container);
    media.createVideoInput.mockResolvedValue({ dispose });
    media.probeVideoSource.mockResolvedValue({ duration: 3, audioCodec: 'aac' });
    media.extractThumbnails.mockImplementation(() => new Promise<string[]>((resolve) => { finishThumbnails = resolve; }));
    media.extractWaveform.mockResolvedValue([0.5]);
  });
  afterEach(async () => {
    await render(null);
    vi.unstubAllGlobals();
  });

  it('finishes pending thumbnails and waveform after splitting, reordering and adding another source', async () => {
    await render([video]);
    expect(onProbed).toHaveBeenCalledTimes(1);
    expect(JSON.parse(text(container)).loading).toBe(true);
    const image: VideoEditorClip = { ...video, kind: 'image', id: 'still', sourceUrl: 'asset://still.png' };
    const split = { ...video, id: 'split', sourceIn: 1 };
    await render([image, split, { ...video, sourceOut: 1 }]);
    expect(dispose).not.toHaveBeenCalled();
    await act(async () => { finishThumbnails(['a#thumb']); });
    expect(media.createVideoInput).toHaveBeenCalledTimes(1);
    expect(media.extractThumbnails).toHaveBeenCalledTimes(1);
    expect(JSON.parse(text(container))).toMatchObject({
      loading: false,
      sources: {
        'asset://a.mp4': { thumbnails: ['a#thumb'], waveform: [0.5] },
        'asset://still.png': { thumbnails: ['asset://still.png'] },
      },
    });
    expect(dispose).toHaveBeenCalledTimes(1);
  });

  it('disposes removed and unmounted inputs and ignores their late results after the same URL returns', async () => {
    await render([video]);
    const finishOld = finishThumbnails;
    await render([]);
    expect(dispose).toHaveBeenCalledTimes(1);
    expect(JSON.parse(text(container))).toEqual({ sources: {}, loading: false });
    await render([video]);
    expect(onProbed).toHaveBeenCalledTimes(2);
    await act(async () => { finishOld(['obsolete']); });
    expect(text(container)).not.toContain('obsolete');
    expect(media.extractWaveform).not.toHaveBeenCalled();
    await render(null);
    expect(dispose).toHaveBeenCalledTimes(2);
    await act(async () => { finishThumbnails(['unmounted']); });
    expect(media.extractWaveform).not.toHaveBeenCalled();
    expect(dispose).toHaveBeenCalledTimes(2);
  });

  it('skips video thumbnail extraction for audio-track clips while still probing duration and waveform', async () => {
    const audio: VideoEditorClip = {
      id: 'bgm-1', kind: 'video', fileName: 'score.mp3', sourceUrl: 'asset://score.mp3',
      timelineStart: 0, sourceIn: 0, sourceOut: 0,
    };
    media.probeVideoSource.mockResolvedValueOnce({ duration: 92.18, width: 0, height: 0, decodable: false, videoCodec: 'png', audioCodec: 'mp3' });
    await render([audio], new Set(['bgm-1']));
    expect(onProbed).toHaveBeenCalledWith('asset://score.mp3', expect.objectContaining({ duration: 92.18 }));
    expect(media.extractThumbnails).not.toHaveBeenCalled();
    expect(media.extractWaveform).toHaveBeenCalledTimes(1);
    expect(JSON.parse(text(container))).toMatchObject({
      loading: false,
      sources: {
        'asset://score.mp3': { thumbnails: [], waveform: [0.5] },
      },
    });
    expect(dispose).toHaveBeenCalledTimes(1);
  });
});
