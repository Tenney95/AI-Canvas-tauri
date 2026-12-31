import type {
  CanvasAgentLeadProposal,
  CanvasAgentMascotPlatform,
  CanvasAgentMascotPose,
  CanvasAgentVerdict,
} from '../../types/canvasAgent';

export interface CanvasAgentHandoffPacket {
  id: string;
  edgeId: string;
  sourceNodeId: string;
  targetNodeId: string;
  platform: CanvasAgentMascotPlatform;
  verdict?: CanvasAgentVerdict;
  label: string;
  startedAt: number;
  durationMs: number;
}

export interface CanvasAgentNodeBubble {
  id: string;
  nodeId: string;
  text: string;
  tone: 'neutral' | 'pass' | 'revise' | 'error';
  pose: CanvasAgentMascotPose;
  expiresAt: number;
}

export interface CanvasAgentEphemeralSnapshot {
  handoffs: readonly CanvasAgentHandoffPacket[];
  bubbles: Readonly<Record<string, CanvasAgentNodeBubble>>;
  activeRunNodeIds: ReadonlySet<string>;
  proposals: readonly CanvasAgentLeadProposal[];
}

interface ActiveRunEntry {
  runId: string;
  projectId: string;
  controller: AbortController;
  nodeIds: Set<string>;
}

const listeners = new Set<() => void>();
const handoffTimers = new Map<string, ReturnType<typeof setTimeout>>();
const bubbleTimers = new Map<string, ReturnType<typeof setTimeout>>();
const activeRuns = new Map<string, ActiveRunEntry>();

let handoffs: CanvasAgentHandoffPacket[] = [];
let bubbles: Record<string, CanvasAgentNodeBubble> = {};
let proposals: CanvasAgentLeadProposal[] = [];
let snapshot: CanvasAgentEphemeralSnapshot = {
  handoffs,
  bubbles,
  activeRunNodeIds: new Set(),
  proposals,
};

function rebuildSnapshot() {
  const activeRunNodeIds = new Set<string>();
  for (const run of activeRuns.values()) {
    for (const nodeId of run.nodeIds) activeRunNodeIds.add(nodeId);
  }
  snapshot = {
    handoffs: [...handoffs],
    bubbles: { ...bubbles },
    activeRunNodeIds,
    proposals: [...proposals],
  };
  for (const listener of listeners) listener();
}

export function subscribeCanvasAgentEphemeral(listener: () => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

export function getCanvasAgentEphemeralSnapshot(): CanvasAgentEphemeralSnapshot {
  return snapshot;
}

export function emitCanvasAgentHandoff(packet: Omit<CanvasAgentHandoffPacket, 'id' | 'startedAt' | 'durationMs'> & {
  durationMs?: number;
}): string {
  const id = `handoff-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
  const durationMs = Math.max(300, Math.min(2000, packet.durationMs ?? 760));
  const full: CanvasAgentHandoffPacket = {
    ...packet,
    id,
    startedAt: Date.now(),
    durationMs,
  };
  // 控制同时飞行的信使上限，防止高频批量触发时 DOM 堆积
  if (handoffs.length >= 24) {
    const oldest = handoffs.shift();
    if (oldest) {
      const oldTimer = handoffTimers.get(oldest.id);
      if (oldTimer) clearTimeout(oldTimer);
      handoffTimers.delete(oldest.id);
    }
  }
  handoffs = [...handoffs, full];
  rebuildSnapshot();

  const timer = setTimeout(() => {
    handoffTimers.delete(id);
    const next = handoffs.filter((item) => item.id !== id);
    if (next.length !== handoffs.length) {
      handoffs = next;
      rebuildSnapshot();
    }
  }, durationMs + 120);
  handoffTimers.set(id, timer);
  return id;
}

export function showCanvasAgentBubble(input: {
  nodeId: string;
  text: string;
  tone?: CanvasAgentNodeBubble['tone'];
  pose: CanvasAgentMascotPose;
  durationMs?: number;
}): void {
  const prevTimer = bubbleTimers.get(input.nodeId);
  if (prevTimer) clearTimeout(prevTimer);

  const durationMs = Math.max(600, Math.min(5000, input.durationMs ?? 2400));
  const id = `bubble-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
  bubbles = {
    ...bubbles,
    [input.nodeId]: {
      id,
      nodeId: input.nodeId,
      text: input.text.trim().slice(0, 40),
      tone: input.tone ?? 'neutral',
      pose: input.pose,
      expiresAt: Date.now() + durationMs,
    },
  };
  rebuildSnapshot();

  const timer = setTimeout(() => {
    bubbleTimers.delete(input.nodeId);
    if (bubbles[input.nodeId]?.id === id) {
      const next = { ...bubbles };
      delete next[input.nodeId];
      bubbles = next;
      rebuildSnapshot();
    }
  }, durationMs);
  bubbleTimers.set(input.nodeId, timer);
}

export function registerCanvasAgentRun(
  runId: string,
  projectId: string,
  nodeIds: Iterable<string>,
): AbortController {
  const controller = new AbortController();
  activeRuns.set(runId, {
    runId,
    projectId,
    controller,
    nodeIds: new Set(nodeIds),
  });
  rebuildSnapshot();
  return controller;
}

export function unregisterCanvasAgentRun(runId: string): void {
  if (!activeRuns.delete(runId)) return;
  rebuildSnapshot();
}

export function cancelCanvasAgentRunsForNode(nodeId: string): boolean {
  let cancelled = false;
  for (const run of activeRuns.values()) {
    if (run.nodeIds.has(nodeId)) {
      run.controller.abort();
      cancelled = true;
    }
  }
  return cancelled;
}

export function cancelAllCanvasAgentRuns(projectId?: string): void {
  for (const run of activeRuns.values()) {
    if (!projectId || run.projectId === projectId) {
      run.controller.abort();
    }
  }
}

export function isCanvasAgentNodeRunning(nodeId: string): boolean {
  for (const run of activeRuns.values()) {
    if (run.nodeIds.has(nodeId)) return true;
  }
  return false;
}

export function upsertCanvasAgentLeadProposal(proposal: CanvasAgentLeadProposal): void {
  // 每个主 Agent 同时保留最新一份待处理提案；画布上多个主 Agent 互不覆盖
  proposals = [
    ...proposals.filter((item) => item.leadNodeId !== proposal.leadNodeId && item.id !== proposal.id),
    proposal,
  ];
  rebuildSnapshot();
}

export function removeCanvasAgentLeadProposal(proposalId: string): void {
  const next = proposals.filter((item) => item.id !== proposalId);
  if (next.length === proposals.length) return;
  proposals = next;
  rebuildSnapshot();
}

export function removeCanvasAgentLeadProposalsForLead(leadNodeId: string): void {
  const next = proposals.filter((item) => item.leadNodeId !== leadNodeId);
  if (next.length === proposals.length) return;
  proposals = next;
  rebuildSnapshot();
}

export function getCanvasAgentLeadProposal(proposalId: string): CanvasAgentLeadProposal | undefined {
  return proposals.find((item) => item.id === proposalId);
}

export function clearCanvasAgentEphemeralState(): void {
  cancelAllCanvasAgentRuns();
  for (const timer of handoffTimers.values()) clearTimeout(timer);
  for (const timer of bubbleTimers.values()) clearTimeout(timer);
  handoffTimers.clear();
  bubbleTimers.clear();
  handoffs = [];
  bubbles = {};
  proposals = [];
  activeRuns.clear();
  rebuildSnapshot();
}
