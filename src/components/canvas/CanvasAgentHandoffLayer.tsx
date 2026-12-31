/**
 * CanvasAgentHandoffLayer — 画布多 Agent 交接信使层。
 *
 * 空闲时零订阅、零 DOM 开销；仅在有活跃交接包时挂入画布视口坐标系，
 * 让对应平台的迷你吉祥物与消息气泡沿真实连线路径滑行至下游节点。
 * 在减少动态效果或性能模式下自动退化为连线中点静态胶囊。
 */
import { memo, useEffect, useMemo, useRef, useSyncExternalStore } from 'react';
import { Position, useViewport, type Edge, type Node as RFNode } from '@xyflow/react';
import type { BaseNodeData } from '../../types';
import { useAppStore } from '../../store/useAppStore';
import { getNodeBounds } from '../../utils/nodeBounds';
import { getCanvasEdgePath } from '../../utils/canvasEdgePath';
import { useMotionLevel, type MotionLevel } from '../../utils/motion';
import {
  getCanvasAgentEphemeralSnapshot,
  subscribeCanvasAgentEphemeral,
  type CanvasAgentHandoffPacket,
} from '../../services/canvasAgent/canvasAgentHandoffStore';
import PlatformMascot from '../shared/mascot/platformMascots';

interface ResolvedHandoffGeometry {
  path: string;
  sourceX: number;
  sourceY: number;
  targetX: number;
  targetY: number;
  midX: number;
  midY: number;
}

function easeInOutCubic(t: number): number {
  return t < 0.5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2;
}

function resolveHandoffGeometry(
  packet: CanvasAgentHandoffPacket,
  nodeMap: ReadonlyMap<string, RFNode<BaseNodeData>>,
  edgeMap: ReadonlyMap<string, Edge>,
): ResolvedHandoffGeometry | null {
  const sourceNode = nodeMap.get(packet.sourceNodeId);
  const targetNode = nodeMap.get(packet.targetNodeId);
  if (!sourceNode || !targetNode) return null;

  const sourceBounds = getNodeBounds(sourceNode, nodeMap);
  const targetBounds = getNodeBounds(targetNode, nodeMap);
  const edge = edgeMap.get(packet.edgeId);

  const forwardRight = targetBounds.centerX >= sourceBounds.centerX;
  const sourcePosition = edge?.sourceHandle === 'left'
    ? Position.Left
    : edge?.sourceHandle === 'right'
      ? Position.Right
      : (forwardRight ? Position.Right : Position.Left);
  const targetPosition = edge?.targetHandle === 'right'
    ? Position.Right
    : edge?.targetHandle === 'left'
      ? Position.Left
      : (forwardRight ? Position.Left : Position.Right);

  const sourceX = sourcePosition === Position.Left ? sourceBounds.left : sourceBounds.right;
  const sourceY = sourceBounds.centerY;
  const targetX = targetPosition === Position.Left ? targetBounds.left : targetBounds.right;
  const targetY = targetBounds.centerY;

  const [path, labelX, labelY] = getCanvasEdgePath({
    sourceX,
    sourceY,
    sourcePosition,
    targetX,
    targetY,
    targetPosition,
    type: edge?.type,
    data: edge?.data,
  });

  return { path, sourceX, sourceY, targetX, targetY, midX: labelX, midY: labelY };
}

const HandoffCourierItem = memo(function HandoffCourierItem({
  packet,
  geometry,
  motionLevel,
}: {
  packet: CanvasAgentHandoffPacket;
  geometry: ResolvedHandoffGeometry;
  motionLevel: MotionLevel;
}) {
  const pathRef = useRef<SVGPathElement>(null);
  const courierRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const courier = courierRef.current;
    if (!courier) return;
    if (motionLevel !== 'full') {
      courier.style.transform = `translate3d(${geometry.midX}px, ${geometry.midY}px, 0) translate(-50%, -50%)`;
      courier.style.opacity = '1';
      return;
    }

    let rafId = 0;
    const step = () => {
      const rawProgress = Math.max(0, Math.min(1, (Date.now() - packet.startedAt) / packet.durationMs));
      const eased = easeInOutCubic(rawProgress);
      let px = geometry.midX;
      let py = geometry.midY;

      const pathEl = pathRef.current;
      if (pathEl && typeof pathEl.getTotalLength === 'function' && typeof pathEl.getPointAtLength === 'function') {
        const totalLength = pathEl.getTotalLength();
        if (Number.isFinite(totalLength) && totalLength > 0) {
          const point = pathEl.getPointAtLength(eased * totalLength);
          px = point.x;
          py = point.y;
        }
      } else {
        // 无 SVG 几何 API 的环境（如测试）按二次贝塞尔平滑插值兜底
        const inv = 1 - eased;
        px = inv * inv * geometry.sourceX + 2 * inv * eased * geometry.midX + eased * eased * geometry.targetX;
        py = inv * inv * geometry.sourceY + 2 * inv * eased * geometry.midY + eased * eased * geometry.targetY;
      }

      const fade = rawProgress < 0.12
        ? rawProgress / 0.12
        : rawProgress > 0.86
          ? (1 - rawProgress) / 0.14
          : 1;
      courier.style.transform = `translate3d(${px}px, ${py}px, 0) translate(-50%, -50%)`;
      courier.style.opacity = String(Math.max(0, Math.min(1, fade)));

      if (rawProgress < 1) {
        rafId = requestAnimationFrame(step);
      }
    };

    rafId = requestAnimationFrame(step);
    return () => cancelAnimationFrame(rafId);
  }, [geometry, motionLevel, packet.durationMs, packet.startedAt]);

  return (
    <>
      <svg className="canvas-agent-handoff-svg" aria-hidden="true" data-mascot-platform={packet.platform}>
        <path
          ref={pathRef}
          d={geometry.path}
          className="canvas-agent-handoff-trail"
          data-verdict={packet.verdict}
        />
      </svg>
      <div
        ref={courierRef}
        className="canvas-agent-handoff-courier"
        data-mascot-platform={packet.platform}
        style={{
          transform: `translate3d(${geometry.midX}px, ${geometry.midY}px, 0) translate(-50%, -50%)`,
        }}
      >
        <div className="canvas-agent-handoff-pill" data-verdict={packet.verdict}>
          <PlatformMascot
            platform={packet.platform}
            pose={packet.verdict === 'revise' ? 'revising' : 'handoff'}
            size={18}
          />
          <span className="truncate">{packet.label}</span>
        </div>
      </div>
    </>
  );
});

const CanvasAgentHandoffOverlay = memo(function CanvasAgentHandoffOverlay({
  handoffs,
}: {
  handoffs: readonly CanvasAgentHandoffPacket[];
}) {
  const { x, y, zoom } = useViewport();
  const motionLevel = useMotionLevel(true);
  const nodes = useAppStore((s) => s.nodes);
  const edges = useAppStore((s) => s.edges);

  const items = useMemo(() => {
    const nodeMap = new Map(nodes.map((node) => [node.id, node]));
    const edgeMap = new Map(edges.map((edge) => [edge.id, edge]));
    return handoffs
      .map((packet) => {
        const geometry = resolveHandoffGeometry(packet, nodeMap, edgeMap);
        return geometry ? { packet, geometry } : null;
      })
      .filter((item): item is { packet: CanvasAgentHandoffPacket; geometry: ResolvedHandoffGeometry } => item !== null);
  }, [edges, handoffs, nodes]);

  if (items.length === 0) return null;

  return (
    <div
      className="canvas-agent-handoff-layer"
      style={{
        transform: `translate(${x}px, ${y}px) scale(${zoom})`,
      }}
      aria-hidden="true"
    >
      {items.map(({ packet, geometry }) => (
        <HandoffCourierItem
          key={packet.id}
          packet={packet}
          geometry={geometry}
          motionLevel={motionLevel}
        />
      ))}
    </div>
  );
});

function CanvasAgentHandoffLayer() {
  const snapshot = useSyncExternalStore(
    subscribeCanvasAgentEphemeral,
    getCanvasAgentEphemeralSnapshot,
    getCanvasAgentEphemeralSnapshot,
  );
  if (snapshot.handoffs.length === 0) return null;
  return <CanvasAgentHandoffOverlay handoffs={snapshot.handoffs} />;
}

export default memo(CanvasAgentHandoffLayer);
