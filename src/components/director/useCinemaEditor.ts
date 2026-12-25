import { useCallback, useEffect, useEffectEvent, useRef, useState } from 'react';
import { useAppStore } from '../../store/useAppStore';
import { isTauriEnv } from '../../services/fileService';
import { cinemaExample, engineDesign, interceptor, wingDesign } from '../../services/director/cinema/blueprints';
import { cinemaParts, cinemaSelection, CINEMA_FPS, replaceCinemaTarget } from '../../services/director/cinema/schema';
import { cinemaError, cinemaModel, hasCinemaModel, requestCinemaCandidate } from '../../services/director/cinema/generation';
import { cyclesError, exportCyclesFilm, previewCyclesFrame } from '../../services/director/cinema/cycles';
import { chooseDirectorBlenderInstallation } from '../../services/director/directorBlenderRuntimeService';
import { loadCinemaScene, saveCinemaFrame, saveCinemaScene, saveCinemaVideo, type CinemaCommit } from '../../services/director/cinema/service';
import type { CinemaReference, CinemaScene, CinemaTarget } from '../../types/directorCinema';
import type { CinemaBackend } from '../../services/director/cinema/sculta';
import { t } from '../../i18n';

interface Shot {
  scene: CinemaScene;
  reference?: CinemaReference;
}
interface Versions {
  current?: Shot;
  past: CinemaScene[];
  future: CinemaScene[];
}
interface Preview {
  scene: CinemaScene;
  source?: CinemaCommit;
  local: boolean;
  original: boolean;
}
export interface CinemaDisplay {
  scene: CinemaScene;
  backend: CinemaBackend;
  snapshot: (signal: AbortSignal) => Promise<string>;
  capture: (signal: AbortSignal) => Promise<string>;
  soundtrack: Promise<AudioBuffer>;
  movie: (signal: AbortSignal, progress: (ratio: number) => void) => Promise<string>;
}
export interface CinemaDialogProps {
  nodeId: string;
  initialAction?: 'editor' | 'frame' | 'video';
  onClose: () => void;
}
const emptyHistory = (current?: Shot): Versions => ({ current, past: [], future: [] });
const firstView = (scene: CinemaScene) => Math.round(scene.duration * CINEMA_FPS * 0.184);
const aborted = (error: unknown) => error instanceof Error && error.name === 'AbortError';

function localVariant(scene: CinemaScene, target: CinemaTarget) {
  const { actor, part } = cinemaSelection(scene, target);
  const paint = '#8b9ca9', trim = '#edac4c';
  const recolor = (pieces: typeof actor.parts[number]['pieces']) => pieces.map((piece) => ({
    ...piece, color: piece.color === trim ? '#2a5566' : trim,
  }));
  if (!part) {
    const variant = cinemaParts(interceptor('twin', 4, paint, trim, '#ff9839'));
    const parts = actor.id === 'ship' && actor.parts.some((p) => p.id === 'wings')
      ? (JSON.stringify(actor.parts) === JSON.stringify(variant) ? interceptor() : variant)
      : actor.parts.map((p) => ({ ...p, pieces: recolor(p.pieces) }));
    return replaceCinemaTarget(scene, target, { ...target, parts });
  }
  const same = (pieces: typeof part.pieces) =>
    JSON.stringify(cinemaParts([{ ...part, pieces }])[0].pieces) === JSON.stringify(part.pieces);
  const twin = wingDesign('twin', paint, trim), quad = engineDesign(4, paint, '#ff9839');
  const pieces = part.id === 'wings' ? (same(twin) ? wingDesign('delta', paint, trim) : twin)
    : part.id === 'engines' ? (same(quad) ? engineDesign(2, paint, '#69deff') : quad) : recolor(part.pieces);
  return replaceCinemaTarget(scene, target, { ...target, pieces });
}

interface PreviewClock {
  at: number;
  seconds: number;
  rate: number;
  source?: AudioBufferSourceNode;
}

function previewSeconds(clock: PreviewClock, now: number) {
  return clock.seconds + Math.max(0, now - clock.at) * clock.rate / 1000;
}

export function useCinemaEditor({ nodeId, onClose, initialAction = 'editor' }: CinemaDialogProps) {
  const projectId = useAppStore((s) => s.currentProjectId);
  const data = useAppStore((s) => s.nodes.find((n) => n.id === nodeId && n.type === 'ai-director')?.data);
  const defaultText = useAppStore((s) => s.projects.find((p) => p.id === s.currentProjectId)?.settings?.defaultModels?.text);
  const [selection, setSelection] = useState<{ model: string; provider: string }>();
  const { model, provider } = selection ?? cinemaModel(data, defaultText);
  const [description, setDescription] = useState(data?.directorCinemaPrompt ?? '');
  const reference = data?.directorCinemaScene;
  const desktop = isTauriEnv();
  const [identity] = useState(() => ({ projectId, instance: data?.directorInstanceId }));
  const [history, setHistory] = useState<Versions>(emptyHistory);
  const [preview, setPreview] = useState<Preview | undefined>();
  const [target, setTarget] = useState<CinemaTarget | null>(null);
  const [instruction, setInstruction] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState('');
  const [display, setDisplay] = useState<CinemaDisplay>();
  const [frame, setFrame] = useState(0);
  const [cycles, setCycles] = useState(false);
  const [trial, setTrial] = useState<{ scene: CinemaScene; frame: number; url: string }>();
  const [playing, setPlaying] = useState(false);
  const [progress, setProgress] = useState<number | null>(null);
  const [muted, setMuted] = useState(false);
  const [volume, setVolume] = useState(1);
  const [rate, setRate] = useState(1);
  const playback = useRef<PreviewClock | null>(null);
  const sound = useRef<{ context: AudioContext; volume: GainNode } | null>(null);
  const job = useRef<AbortController | null>(null);
  const initial = useRef(initialAction);
  const current = history.current;
  const dirty = !!current && !current.reference;
  const outdated = reference
    ? !current?.reference || current.reference.sha256 !== reference.sha256
    : !!current?.reference;
  const scene = preview && !preview.original ? preview.scene : current?.scene;
  const count = Math.max(1, Math.round((scene?.duration ?? 0) * CINEMA_FPS));
  const ready = !!display && display.scene === scene && !outdated;
  const locked = !!busy || data?.status === 'loading';
  const cancel = useCallback(() => job.current?.abort(), []);

  useEffect(() => {
    if (identity.projectId !== projectId || identity.instance !== data?.directorInstanceId
      || data?.directorRuntimeKind !== 'ai-cinema') onClose();
    return cancel;
  }, [identity, projectId, data?.directorInstanceId, data?.directorRuntimeKind, onClose, cancel]);

  const resetSelection = useCallback(() => {
    setTrial(undefined);
    setTarget(null);
    setInstruction('');
    setPreview(undefined);
    setPlaying(false);
  }, []);

  // Loading, browser previews and a candidate comparison do not write to the project.
  useEffect(() => {
    if (!outdated || busy || !projectId) return;
    const controller = new AbortController();
    void (async () => {
      const loaded = await (reference && loadCinemaScene(projectId, reference));
      if (controller.signal.aborted) return;
      setHistory(emptyHistory(loaded ? { scene: loaded, reference } : undefined));
      resetSelection();
      setFrame(loaded ? firstView(loaded) : 0);
      setError('');
    })().catch(() => {
      if (!controller.signal.aborted) setError('无法读取电影工程，请检查项目文件和摘要');
    });
    return () => controller.abort();
  }, [projectId, reference, outdated, busy, resetSelection]);

  const run = useCallback(async (label: string, operation: (signal: AbortSignal) => Promise<void>,
    message?: (error: unknown) => string) => {
    if (job.current) return;
    const controller = new AbortController();
    job.current = controller;
    setBusy(label);
    setPlaying(false);
    setError('');
    try {
      await operation(controller.signal);
    } catch (cause) {
      if (!controller.signal.aborted) {
        setError(aborted(cause) ? '画布已有变化，本次结果未写入'
          : message?.(cause) ?? '操作失败，请检查工程、所选模型和项目存储');
      }
    } finally {
      if (job.current === controller) {
        job.current = null;
        setBusy('');
      }
    }
  }, []);

  const apply = useCallback((mode: 'adopt' | 'undo' | 'redo' | 'save') => {
    if (locked || outdated || !ready || (mode === 'adopt' && preview?.original)) return;
    const { current, past, future } = history;
    const next = mode === 'adopt' ? preview?.scene : mode === 'undo' ? past.at(-1)
      : mode === 'redo' ? future.at(-1) : current?.scene;
    if (!next) return;
    void run('正在保存电影工程', async (signal) => {
      const source = mode === 'adopt' ? preview?.source : undefined;
      if (mode === 'adopt' && next.actors.some((actor) => actor.model)) {
        await display.snapshot(signal);
        signal.throwIfAborted();
      }
      const saved = desktop ? await saveCinemaScene(nodeId, next, current?.reference, signal, source) : { scene: next };
      signal.throwIfAborted();
      const adopted = { ...saved, scene: next };
      const before = current ? [...past, current.scene].slice(-32) : [];
      if (mode === 'undo' && current) setHistory({ past: past.slice(0, -1), current: adopted, future: [...future, current.scene] });
      else if (mode === 'redo') setHistory({ past: before, current: adopted, future: future.slice(0, -1) });
      else if (mode === 'adopt') setHistory({ past: before, current: adopted, future: [] });
      else setHistory({ ...history, current: adopted });
      if (mode !== 'save') {
        resetSelection();
        // Keep the replaced actor in view, but never retain a part from its previous geometry.
        if (mode === 'adopt' && target && preview?.local) {
          const oldPin = current?.scene.actors.find((a) => a.id === target.actorId)?.model;
          const replacement = next.actors.find((a) => a.id === target.actorId);
          if (replacement && (replacement.model || oldPin)) setTarget({ actorId: target.actorId });
        }
        setFrame((n) => Math.min(n, Math.round(next.duration * CINEMA_FPS) - 1));
      }
    }, (cause) => cause instanceof Error && ['精渲网格无效', '模型过于复杂，超出精渲上限'].includes(cause.message)
      ? cause.message : '操作失败，请检查工程、所选模型和项目存储');
  }, [desktop, display, history, locked, nodeId, outdated, preview, ready, resetSelection, run, target]);

  const outputFrame = useCallback(() => {
    if (!current?.reference || !ready || !display || locked || preview) return;
    const ref = current.reference;
    void run('正在同步当前帧', async (signal) => {
      await saveCinemaFrame(nodeId, ref, display.capture, signal);
      useAppStore.getState().showToast(t('当前镜头已同步到导演节点'));
    });
  }, [current, ready, display, locked, preview, run, nodeId]);

  const changeRenderer = (useCycles: boolean) => {
    if (locked) return;
    setCycles(useCycles);
    setTrial(undefined);
    setError('');
  };

  const chooseBlender = () => {
    if (!cycles || locked) return;
    void run('选择 Blender', async () => {
      try { await chooseDirectorBlenderInstallation(); }
      catch (cause) { if (!aborted(cause)) throw cause; }
    }, cyclesError);
  };

  const tryFrame = () => {
    if (!cycles || !desktop || !current || !ready || !display || locked || preview) return;
    void run('Cycles 正在试渲当前帧', async (signal) => {
      const url = await previewCyclesFrame(nodeId, current.reference, display, frame, signal);
      signal.throwIfAborted();
      setTrial({ scene: display.scene, frame, url });
    }, cyclesError);
  };

  const outputVideo = useCallback(() => {
    if (!desktop || !current?.reference || !ready || !display || locked || preview) return;
    const ref = current.reference;
    if (cycles) {
      void run('Cycles 正在精渲影片', async (signal) => {
        await exportCyclesFilm(nodeId, ref, display, signal, () => setBusy('正在封装并保存影片'));
        useAppStore.getState().showToast(t('影片已回填到视频节点'));
      }, cyclesError);
      return;
    }
    void run('正在导出影片', async (signal) => {
      setProgress(0);
      try {
        await saveCinemaVideo(nodeId, ref, (output) => display.movie(output, (ratio) => {
          if (!output.aborted) setProgress(Math.floor(100 * ratio));
        }), signal);
        useAppStore.getState().showToast(t('影片已回填到视频节点'));
      } finally {
        setProgress(null);
      }
    }, (cause) => cause instanceof Error && cause.message === '当前设备不支持 1080p H.264 编码'
      ? cause.message : '导出失败，请检查显卡、编码器和项目存储');
  }, [desktop, current, ready, display, locked, preview, run, nodeId, cycles]);

  useEffect(() => {
    if (initial.current === 'editor' || !ready || !current?.reference || locked) return;
    const start = initial.current === 'video' ? outputVideo : outputFrame;
    initial.current = 'editor';
    queueMicrotask(start);
  }, [ready, current, locked, outputFrame, outputVideo]);

  const seek = useCallback((value: number) => {
    setTrial(undefined);
    setPlaying(false);
    setFrame(Math.max(0, Math.min(count - 1, Math.round(value))));
  }, [count]);

  useEffect(() => () => {
    const audio = sound.current;
    sound.current = null;
    if (audio) void audio.context.close().catch(() => undefined);
  }, []);

  const play = useCallback(() => {
    if (!ready || locked) return;
    setTrial(undefined);
    if (!playing) {
      if (frame >= count - 1) setFrame(0);
      // Create the audio device inside a user gesture. A muted preview never changes the rendered mix.
      try {
        if (!sound.current) {
          const context = new AudioContext();
          const gain = context.createGain();
          gain.gain.value = muted ? 0 : volume;
          gain.connect(context.destination);
          sound.current = { context, volume: gain };
        }
        void sound.current.context.resume().catch(() => setError('无法播放预览声音，请检查音频设备'));
      } catch {
        setError('无法播放预览声音，请检查音频设备');
      }
    }
    setPlaying((p) => !p);
  }, [ready, locked, playing, frame, count, muted, volume]);

  const changeAudio = (level: number, silent: boolean) => {
    const audio = sound.current;
    if (audio) {
      const gain = audio.volume.gain;
      const value = silent ? 0 : level;
      if (playback.current?.source) gain.setTargetAtTime(value, audio.context.currentTime, 0.01);
      else {
        gain.cancelScheduledValues(0);
        gain.value = value;
      }
    }
    setVolume(level);
    setMuted(silent);
  };

  // Rebase at the exact playhead, including the fractional frame. Keep the live audio source.
  const changeRate = (next: number) => {
    const clock = playback.current;
    if (clock) {
      const now = performance.now();
      clock.seconds = previewSeconds(clock, now);
      clock.at = now;
      clock.rate = next;
      if (clock.source) clock.source.playbackRate.value = next;
    }
    setRate(next);
  };

  const startClock = useEffectEvent((): PreviewClock => ({
    at: performance.now(), seconds: frame / CINEMA_FPS, rate,
  }));
  useEffect(() => {
    if (!playing || !ready || locked) return;
    const clock = startClock();
    playback.current = clock;
    const audio = sound.current;
    if (audio && display) {
      void display.soundtrack.then((buffer) => {
        if (playback.current !== clock) return;
        const time = previewSeconds(clock, performance.now());
        if (time >= buffer.duration) return;
        const source = audio.context.createBufferSource();
        source.buffer = buffer;
        source.playbackRate.value = clock.rate;
        source.connect(audio.volume);
        source.start(0, time);
        clock.source = source;
      }).catch(() => {
        if (playback.current === clock) setError('无法播放预览声音，请检查音频设备');
      });
    }
    const advance = (now: number) => {
      const f = Math.floor(previewSeconds(clock, now) * CINEMA_FPS);
      setFrame(Math.min(count - 1, f));
      if (f < count - 1) ticket = requestAnimationFrame(advance);
      else setPlaying(false);
    };
    let ticket = requestAnimationFrame(advance);
    return () => {
      playback.current = null;
      cancelAnimationFrame(ticket);
      clock.source?.stop();
      clock.source?.disconnect();
    };
  }, [count, playing, ready, locked, display]);

  const select = (hit: CinemaTarget | null, exact = false) => {
    if (locked || preview || !ready) return;
    setTrial(undefined);
    setPlaying(false);
    setError('');
    const next = !hit || exact || target?.actorId === hit.actorId ? hit : { actorId: hit.actorId };
    if (next?.actorId !== target?.actorId || next?.partId !== target?.partId) setInstruction('');
    setTarget(next);
  };
  const propose = (candidate: CinemaScene, local: boolean, source?: CinemaCommit) => {
    setTrial(undefined);
    setPlaying(false);
    if (!local) { setTarget(null); setInstruction(''); setFrame(firstView(candidate)); }
    setPreview({ scene: candidate, original: false, local, source });
    setError('');
  };
  const canCreateShot = !locked && !outdated && !preview && (!current || ready);
  const openExample = (kind: 'tide' | 'rail') => {
    if (!canCreateShot) return;
    const example = cinemaExample(kind);
    if (current) return propose(example, false);
    setHistory(emptyHistory({ scene: example }));
    setFrame(firstView(example));
    setError('');
  };
  const canRequest = desktop && canCreateShot && hasCinemaModel(model, provider);
  const canGenerate = canRequest && !!description.trim() && description.length <= 12000;
  const pinnedMesh = !!target && scene?.actors.find((a) => a.id === target.actorId)?.model?.kind === 'glb';
  const canRedesign = canRequest && !!current && !!target && !pinnedMesh && !!instruction.trim() && instruction.length <= 2000;
  const generate = (local: boolean) => {
    if (!(local ? canRedesign : canGenerate)) return;
    const edit = local && current && target ? { scene: current.scene, target } : undefined;
    void run(edit ? '正在重设计选中造型' : '正在生成电影镜头', async (signal) => {
      const result = await requestCinemaCandidate({
        nodeId, description: edit ? instruction : description, model, provider,
        edit, expected: current?.reference, signal,
      });
      signal.throwIfAborted();
      result.source.assertCurrent();
      propose(result.scene, local, result.source);
    }, cinemaError);
  };
  const tryExample = () => {
    if (!target || !current || locked || preview || !ready) return;
    try { propose(localVariant(current.scene, target), true); }
    catch { setError('此对象不适用本地示例，请描述需要修改的造型'); }
  };
  const discard = () => {
    setPlaying(false);
    setPreview(undefined);
    setFrame((n) => current ? Math.min(n, Math.round(current.scene.duration * CINEMA_FPS) - 1) : 0);
    setError('');
  };
  const compare = (original: boolean) => {
    if (!preview || !current || locked) return;
    setPlaying(false);
    const length = original ? current.scene.duration : preview.scene.duration;
    setFrame((n) => Math.min(n, Math.round(length * CINEMA_FPS) - 1));
    setPreview({ ...preview, original });
  };

  return {
    nodeId, data, current, desktop, run, pinnedMesh, scene, display, setDisplay, preview, target, frame, count, playing, ready,
    busy, locked, dirty, outdated, error, setError, instruction, setInstruction, select, resetSelection,
    needsBlender: error === '未检测到唯一安装，请选择 Blender 应用' || error === 'Cycles 精渲失败，请检查 Blender、显存和项目存储',
    cycles, changeRenderer, tryFrame, chooseBlender, dismissTrial: () => setTrial(undefined),
    trial: ready && trial && trial.scene === scene && trial.frame === frame ? trial.url : undefined,
    canUndo: !!history.past.length && !preview && !locked && ready,
    canRedo: !!history.future.length && !preview && !locked && ready,
    model, provider, setSelection, description, setDescription, canCreateShot, openExample, canGenerate, canRedesign, generate,
    seek, play, muted, volume, rate, changeAudio, changeRate, cancel, apply, compare, discard, outputFrame, outputVideo, progress, tryExample, propose,
  };
}

export type CinemaEditor = ReturnType<typeof useCinemaEditor>;
