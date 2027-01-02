/**
 * 按素材维度解析播放地址、探测参数并抽取缩略图。
 *
 * 多个片段可能来自同一个素材（分割后尤其常见），因此以解析后的 URL 为键做缓存，
 * 避免重复探测同一个文件。
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { getConvertFileSrc } from '../../services/fileService';
import {
  createVideoInput,
  probeVideoSource,
  extractThumbnails,
} from '../../services/videoEditorMediaService';
import { extractWaveform } from '../../services/videoAudioMixer';
import type { VideoEditorClip, VideoEditorSourceProbe } from '../../types/videoEditor';

// 时间轴放大时仍需保持清晰；抽帧只做一次，同源片段会复用缓存。
const THUMBNAIL_COUNT = 48;
const THUMBNAIL_HEIGHT = 96;
const WAVEFORM_BUCKETS = 240;

export interface SourceState {
  url: string;
  probe: VideoEditorSourceProbe | null;
  thumbnails: string[];
  /** 音频峰值包络，用于在音频片段上画波形 */
  waveform?: number[];
  error?: string;
  loading?: boolean;
}

interface SourceJob {
  input?: Awaited<ReturnType<typeof createVideoInput>>;
  cancel?: () => void;
}

export function pruneVideoEditorSources(
  previous: Record<string, SourceState>,
  activeUrls: Iterable<string>,
): Record<string, SourceState> {
  const active = new Set(activeUrls);
  const entries = Object.entries(previous).filter(([url]) => active.has(url));
  return entries.length === Object.keys(previous).length
    ? previous
    : Object.fromEntries(entries);
}

/** 片段对应的可播放地址：优先本地文件，回落到片段自带 URL */
export function resolveClipUrl(clip: VideoEditorClip): string {
  const convertFileSrc = getConvertFileSrc();
  if (clip.filePath && convertFileSrc) return convertFileSrc(clip.filePath);
  return clip.sourceUrl ?? '';
}

export function useVideoEditorSources(
  clips: VideoEditorClip[],
  /** 探测出真实时长后回调，供调用方回填片段出点 */
  onProbed?: (url: string, probe: VideoEditorSourceProbe) => void,
  /** 归属音频轨的片段 ID，纯音频来源跳过视频抽帧 */
  audioClipIds?: ReadonlySet<string>,
) {
  const wanted = useMemo(() => {
    const urls = new Map<string, { kind: VideoEditorClip['kind']; audioOnly: boolean }>();
    for (const clip of clips) {
      const url = resolveClipUrl(clip);
      if (!url) continue;
      const isAudio = audioClipIds?.has(clip.id) ?? false;
      const existing = urls.get(url);
      if (!existing) {
        urls.set(url, { kind: clip.kind, audioOnly: isAudio });
      } else if (!isAudio && existing.audioOnly) {
        urls.set(url, { kind: clip.kind, audioOnly: false });
      }
    }
    return urls;
  }, [audioClipIds, clips]);
  const [cached, setSources] = useState<Record<string, SourceState>>({});
  const sources = useMemo(() => pruneVideoEditorSources(cached, wanted.keys()), [cached, wanted]);
  if (sources !== cached) setSources(sources);
  const loading = useMemo(
    () => [...wanted.keys()].some((url) => !sources[url] || sources[url].loading),
    [sources, wanted],
  );
  const onProbedRef = useRef(onProbed);
  useEffect(() => { onProbedRef.current = onProbed; }, [onProbed]);

  // 同一 URL 只排一次队。任务完成后留一个空标记，直到最后一个同源片段被移走。
  const jobsRef = useRef(new Map<string, SourceJob | null>());
  const queueRef = useRef(Promise.resolve());
  useEffect(() => {
    const jobs = jobsRef.current;
    return () => {
      for (const job of jobs.values()) job?.cancel?.();
      jobs.clear();
    };
  }, []);

  useEffect(() => {
    const jobs = jobsRef.current;
    for (const [url, job] of jobs) {
      if (wanted.has(url)) continue;
      jobs.delete(url);
      job?.cancel?.();
    }

    for (const [url, { kind, audioOnly }] of wanted) {
      if (jobs.has(url)) continue;
      const job: SourceJob = {};
      jobs.set(url, job);
      const active = () => jobs.get(url) === job;
      const publish = (state: SourceState) => setSources((previous) => ({ ...previous, [url]: state }));
      const load = async () => {
        try {
          if (kind === 'image') {
            publish({ url, probe: null, thumbnails: [url] });
            return;
          }

          const input = await createVideoInput(url);
          if (!active()) {
            input.dispose();
            return;
          }
          job.input = input;
          const probe = await probeVideoSource(input);
          if (!active()) return;
          publish({ url, probe, thumbnails: [], loading: true });
          onProbedRef.current?.(url, probe);

          const thumbnails = !audioOnly && probe.videoCodec !== null
            ? await extractThumbnails(input, {
              count: THUMBNAIL_COUNT,
              height: THUMBNAIL_HEIGHT,
              duration: probe.duration,
            })
            : [];
          if (!active()) return;
          if (thumbnails.length > 0) publish({ url, probe, thumbnails, loading: true });

          // 先让时间轴显示画面，再补上计算较慢的波形。
          const waveform = probe.audioCodec
            ? await extractWaveform(input, { buckets: WAVEFORM_BUCKETS, duration: probe.duration })
            : [];
          if (!active()) return;
          publish({ url, probe, thumbnails, waveform });
        } catch (reason) {
          if (active()) publish({
            url,
            probe: null,
            thumbnails: [],
            error: reason instanceof Error ? reason.message : String(reason),
          });
        } finally {
          if (active()) {
            job.input?.dispose();
            jobs.set(url, null);
          }
        }
      };
      const run = () => {
        if (!active()) return;
        // 移走素材后就让出解码队列，即使旧的抽帧还没返回。
        const cancelled = new Promise<void>((release) => {
          job.cancel = () => { job.input?.dispose(); release(); };
        });
        return Promise.race([load(), cancelled]);
      };
      queueRef.current = queueRef.current.then(run, run);
    }
  }, [wanted]);

  const getSource = useCallback(
    (clip: VideoEditorClip): SourceState | undefined => sources[resolveClipUrl(clip)],
    [sources],
  );

  return { sources, getSource, loading };
}
