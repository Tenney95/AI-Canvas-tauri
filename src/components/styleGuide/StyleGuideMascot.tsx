/** UI Kit 内的真实吉祥物预览；仅在预览区域可见时加载并挂载 WebGL。 */
import { lazy, Suspense, useEffect, useRef, useState, type RefObject } from 'react';
import { motion, useReducedMotion } from 'framer-motion';
import { useMascotDragForce } from '../../hooks/useMascotDrag';
import LazyLoadBoundary from '../shared/LazyLoadBoundary';
import type { MascotHandle, MascotStatus } from '../shared/mascot/Mascot';
import { MASCOT_CLIPS, type MascotClipId } from '../shared/mascot/mascotClips';
import PlatformMascot from '../shared/mascot/platformMascots';
import {
  getCanvasAgentPlatformDisplayName,
  type CanvasAgentMascotPlatform,
  type CanvasAgentMascotPose,
} from '../../types/canvasAgent';

const AGENT_PLATFORMS: readonly CanvasAgentMascotPlatform[] = [
  'claude-code',
  'codex-app-server',
  'antigravity-acp',
  'cursor-acp',
  'copilot-acp',
  'kimi-acp',
  'doubao-acp',
  'workbuddy-acp',
  'opencode-acp',
  'cline-acp',
  'deepseek',
  'minimax',
  'qwen',
  'ai-canvas',
];

const AGENT_POSES: readonly { id: CanvasAgentMascotPose; label: string }[] = [
  { id: 'idle', label: '待机' },
  { id: 'thinking', label: '思考' },
  { id: 'streaming', label: '输出' },
  { id: 'handoff', label: '送信' },
  { id: 'receiving', label: '接棒' },
  { id: 'approved', label: '通过' },
  { id: 'revising', label: '修订' },
  { id: 'summoning', label: '召唤' },
  { id: 'error', label: '异常' },
];

const Mascot = lazy(() => import('../shared/mascot/Mascot'));
const PacmanDownloadMascot = lazy(() => import('../shared/mascot/PacmanDownloadMascot'));

type PreviewChoice =
  | { kind: 'status'; id: MascotStatus; label: string }
  | { kind: 'download'; id: 'downloading'; label: string }
  | { kind: 'clip'; id: MascotClipId; label: string };

const STATUS_CHOICES: readonly PreviewChoice[] = [
  { kind: 'status', id: 'idle', label: '待机' },
  { kind: 'status', id: 'thinking', label: '思考' },
  { kind: 'status', id: 'success', label: '成功' },
  { kind: 'status', id: 'error', label: '失败' },
  { kind: 'download', id: 'downloading', label: '下载' },
];
const CLIP_CHOICES: readonly PreviewChoice[] = [
  { kind: 'clip', id: 'excited', label: '兴奋' },
  { kind: 'clip', id: 'surprised', label: '惊讶' },
  { kind: 'clip', id: 'suspicious', label: '怀疑' },
  { kind: 'clip', id: 'angry', label: '生气' },
  { kind: 'clip', id: 'remind', label: '提醒' },
  { kind: 'clip', id: 'sleepy', label: '困倦' },
  { kind: 'clip', id: 'sleep', label: '睡眠' },
  { kind: 'clip', id: 'wake', label: '醒来' },
  { kind: 'clip', id: 'rest', label: '休息' },
];
const DEMO_CHOICES = [...STATUS_CHOICES, ...CLIP_CHOICES];

interface MascotPlaybackProps {
  stageRef: RefObject<HTMLDivElement | null>;
  choice: PreviewChoice;
  playbackId: number;
  pokeId: number;
  theme: 'dark' | 'light';
  reduceMotion: boolean;
}

/** 随 Mascot 一起放在 Suspense 内，复用同一个 WebGL 实例，切换表情走弹簧丝滑过渡。 */
function MascotPlayback({ stageRef, choice, playbackId, pokeId, theme, reduceMotion }: MascotPlaybackProps) {
  const handleRef = useRef<MascotHandle | null>(null);
  const { handleDrag, getDragForce, clearDragForce } = useMascotDragForce();
  const lastPokeIdRef = useRef(pokeId);
  const [readyReaction, setReadyReaction] = useState<number>();
  const isDownload = choice.kind === 'download';
  const isReaction = choice.kind === 'status' && (choice.id === 'success' || choice.id === 'error');
  const status: MascotStatus =
    choice.kind === 'status' && (!isReaction || readyReaction === playbackId) ? choice.id : 'idle';

  useEffect(() => {
    if (isDownload) return;
    if (choice.kind === 'clip') {
      handleRef.current?.playClip(choice.id, { force: true });
      return;
    }
    handleRef.current?.clearClip();
    if (!isReaction) return;
    const timer = window.setTimeout(() => setReadyReaction(playbackId), 45);
    return () => window.clearTimeout(timer);
  }, [choice, isDownload, isReaction, playbackId]);

  useEffect(() => {
    if (pokeId === lastPokeIdRef.current) return;
    lastPokeIdRef.current = pokeId;
    if (!isDownload && pokeId > 0) handleRef.current?.poke();
  }, [isDownload, pokeId]);

  if (isDownload) {
    return <PacmanDownloadMascot key={playbackId} reduceMotion={reduceMotion} />;
  }

  return (
    <motion.div
      className={reduceMotion ? 'h-full w-full' : 'h-full w-full cursor-grab touch-none active:cursor-grabbing'}
      drag={!reduceMotion}
      dragConstraints={stageRef}
      dragElastic={0}
      dragMomentum={false}
      dragSnapToOrigin
      onDrag={handleDrag}
      onDragEnd={clearDragForce}
    >
      <Mascot
        handleRef={handleRef}
        theme={theme}
        status={status}
        loading={status === 'thinking'}
        reduceMotion={reduceMotion}
        getDragForce={getDragForce}
      />
    </motion.div>
  );
}

export default function StyleGuideMascot({ theme }: { theme: 'dark' | 'light' }) {
  const stageRef = useRef<HTMLDivElement>(null);
  const [inView, setInView] = useState(false);
  const [pageVisible, setPageVisible] = useState(() => !document.hidden);
  const [choice, setChoice] = useState<PreviewChoice>(STATUS_CHOICES[0]);
  const [playbackId, setPlaybackId] = useState(0);
  const [pokeId, setPokeId] = useState(0);
  const [small, setSmall] = useState(false);
  const [looping, setLooping] = useState(false);
  const [manualReduceMotion, setManualReduceMotion] = useState(false);
  const [agentPose, setAgentPose] = useState<CanvasAgentMascotPose>('idle');
  const [agentLead, setAgentLead] = useState(false);
  const systemReduceMotion = useReducedMotion();
  const reduceMotion = Boolean(systemReduceMotion) || manualReduceMotion;
  const active = inView && pageVisible;

  useEffect(() => {
    const stage = stageRef.current;
    if (!stage) return;
    const observer = new IntersectionObserver(([entry]) => setInView(entry.isIntersecting), {
      rootMargin: '48px',
    });
    observer.observe(stage);
    const handleVisibility = () => setPageVisible(!document.hidden);
    document.addEventListener('visibilitychange', handleVisibility);
    return () => {
      observer.disconnect();
      document.removeEventListener('visibilitychange', handleVisibility);
    };
  }, []);

  useEffect(() => {
    if (!looping || !active || reduceMotion) return;
    const duration =
      choice.kind === 'clip'
        ? MASCOT_CLIPS[choice.id].duration
        : choice.kind === 'download'
          ? 2.8
          : 2.2;
    // 给一次性反应留出回落时间，困倦则播完一整次点头再切换。
    const holdSeconds = Number.isFinite(duration)
      ? duration + 0.9
      : choice.id === 'sleepy' ? 6.2 : 3.6;
    const timer = window.setTimeout(() => {
      const index = DEMO_CHOICES.findIndex((item) => item.kind === choice.kind && item.id === choice.id);
      setChoice(DEMO_CHOICES[(index + 1) % DEMO_CHOICES.length]);
      setPlaybackId((value) => value + 1);
    }, holdSeconds * 1000);
    return () => window.clearTimeout(timer);
  }, [active, choice, looping, reduceMotion]);

  const selectChoice = (next: PreviewChoice) => {
    setLooping(false);
    setChoice(next);
    setPlaybackId((value) => value + 1);
  };
  const isSelected = (item: PreviewChoice) => item.kind === choice.kind && item.id === choice.id;

  return (
    <div className="space-y-4">
      <div className="ui-card">
      <div className="flex flex-wrap items-center justify-between gap-3 border-b border-canvas-border px-4 py-3">
        <div className="flex items-center gap-2">
          <h3 className="ui-card__title">动画预览</h3>
          <span className="ui-badge ui-badge--primary">{choice.label}</span>
        </div>
        <div className="flex flex-wrap items-center gap-3">
          <div className="ui-segmented" role="group" aria-label="预览尺寸">
            <button
              type="button"
              className={`ui-segmented__item${small ? ' is-active' : ''}`}
              aria-pressed={small}
              onClick={() => setSmall(true)}
            >
              实际 100px
            </button>
            <button
              type="button"
              className={`ui-segmented__item${small ? '' : ' is-active'}`}
              aria-pressed={!small}
              onClick={() => setSmall(false)}
            >
              放大查看
            </button>
          </div>
          <div className="flex items-center gap-2">
            <span className="text-xs text-canvas-text-secondary">减少动态</span>
            <button
              type="button"
              role="switch"
              className="ui-switch"
              aria-label="减少动态"
              aria-checked={reduceMotion}
              disabled={Boolean(systemReduceMotion)}
              onClick={() => setManualReduceMotion((value) => !value)}
            />
          </div>
        </div>
      </div>

      <div
        ref={stageRef}
        className="relative flex h-72 items-center justify-center overflow-hidden bg-canvas-surface bg-[radial-gradient(circle_at_50%_46%,var(--brand-alpha-12)_0%,transparent_66%)]"
      >
        <div
          className={
            small
              ? 'h-[100px] w-[100px]'
              : choice.kind === 'download'
                ? 'h-56 w-96 max-w-full'
                : 'h-60 w-60'
          }
          role="img"
          aria-label={`吉祥物预览：${choice.label}`}
        >
          {active ? (
            <LazyLoadBoundary label="吉祥物预览">
              <Suspense fallback={<p className="text-center text-xs text-canvas-text-muted">正在加载吉祥物…</p>}>
                <MascotPlayback
                  stageRef={stageRef}
                  choice={choice}
                  playbackId={playbackId}
                  pokeId={pokeId}
                  theme={theme}
                  reduceMotion={reduceMotion}
                />
              </Suspense>
            </LazyLoadBoundary>
          ) : null}
        </div>
      </div>

      <div className="ui-card__body ui-stack">
        {[
          { label: '助手状态', choices: STATUS_CHOICES },
          { label: '表情片段', choices: CLIP_CHOICES },
        ].map((group) => (
          <div key={group.label} className="flex flex-wrap items-center gap-2" role="group" aria-label={group.label}>
            <span className="w-16 shrink-0 text-xs text-canvas-text-muted">{group.label}</span>
            {group.choices.map((item) => (
              <button
                key={item.id}
                type="button"
                className={`ui-btn ui-btn--sm${isSelected(item) ? ' is-active' : ''}`}
                aria-pressed={isSelected(item)}
                onClick={() => selectChoice(item)}
              >
                {item.label}
              </button>
            ))}
          </div>
        ))}
        <div className="flex flex-wrap items-center gap-2">
          <span className="w-16 shrink-0 text-xs text-canvas-text-muted">播放控制</span>
          <button
            type="button"
            className={`ui-btn ui-btn--sm${looping && !reduceMotion ? ' is-active' : ''}`}
            aria-pressed={looping && !reduceMotion}
            disabled={reduceMotion}
            onClick={() => setLooping((value) => !value)}
          >
            循环演示
          </button>
          <button type="button" className="ui-btn ui-btn--sm" onClick={() => selectChoice(choice)}>
            重新播放
          </button>
          <button
            type="button"
            className="ui-btn ui-btn--sm"
            disabled={reduceMotion || choice.kind === 'download'}
            onClick={() => setPokeId((value) => value + 1)}
          >
            戳一戳
          </button>
          <button type="button" className="ui-btn ui-btn--ghost ui-btn--sm" onClick={() => selectChoice(STATUS_CHOICES[0])}>
            回到待机
          </button>
        </div>
        <p className="m-0 text-xs leading-relaxed text-canvas-text-muted">
          {systemReduceMotion
            ? '系统已开启减少动态，预览保留静态表情。'
            : reduceMotion
              ? '已开启减少动态，预览保留静态表情。'
              : choice.kind === 'download'
                ? '下载状态展示模型与应用更新时的 3D 吃豆人动画，可切换 100px 与放大查看对比构图。'
                : '移动鼠标查看眼神与身体跟随，点击吉祥物可触发果冻弹跳；思考状态可查看加载彩带。'}
          {' '}明暗主题跟随窗口右上角切换。
        </p>
      </div>
      </div>

      {/* 和画布节点共用角色与表情，放大后便于查看材质和转头效果。 */}
      <div className="ui-card">
        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-canvas-border px-4 py-3">
          <div className="flex items-center gap-2">
            <h3 className="ui-card__title">画布多 Agent 平台吉祥物（14 平台独立角色）</h3>
            <span className="ui-badge ui-badge--primary">3D Canvas</span>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <span className="text-xs text-canvas-text-secondary">主 Agent 皇冠</span>
            <button
              type="button"
              role="switch"
              className="ui-switch"
              aria-label="主 Agent 皇冠"
              aria-checked={agentLead}
              onClick={() => setAgentLead((value) => !value)}
            />
          </div>
        </div>
        <div className="ui-card__body ui-stack">
          <div className="flex flex-wrap items-center gap-1.5">
            {AGENT_POSES.map((p) => (
              <button
                key={p.id}
                type="button"
                className={`ui-btn ui-btn--sm${agentPose === p.id ? ' is-active' : ''}`}
                onClick={() => setAgentPose(p.id)}
              >
                {p.label}
              </button>
            ))}
          </div>
          <div className="grid grid-cols-2 gap-2.5 sm:grid-cols-4 lg:grid-cols-7">
            {AGENT_PLATFORMS.map((platform) => (
              <div
                key={platform}
                className="flex min-w-0 flex-col items-center gap-1.5 rounded-xl border border-canvas-border bg-canvas-surface/60 px-2 py-3 text-center"
              >
                <PlatformMascot
                  platform={platform}
                  pose={agentPose}
                  size={80}
                  isLead={agentLead}
                  theme={theme}
                  reduceMotion={reduceMotion}
                />
                <span className="text-[11px] font-medium text-canvas-text truncate max-w-full">
                  {getCanvasAgentPlatformDisplayName(platform)}
                </span>
              </div>
            ))}
          </div>
        </div>
      </div>
    </div>
  );
}
