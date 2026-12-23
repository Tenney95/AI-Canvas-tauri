/**
 * videoEditorService — 回归测试：videoEditor 数据层。
 */
import { createEditorCanvas, seedEditorRecord, storedEditorRecord } from './nativeEditorFixture';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const windowMocks = vi.hoisted(() => ({
  openVideoEditorWindow: vi.fn(async () => undefined),
}));

vi.mock('../../src/services/videoEditorWindowService', () => ({
  openVideoEditorWindow: windowMocks.openVideoEditorWindow,
}));

import {
  buildVideoEditorProjectId,
  getVideoEditorProject,
  listVideoEditorProjectsByProject,
  saveVideoEditorProject,
} from '../../src/services/indexedDb/videoEditorRepository';
import {
  isEditableMediaNode,
  openVideoEditorBlank,
  openVideoEditorForNodes,
  openVideoEditorForShotlist,
  type EditableMediaNode,
} from '../../src/services/videoEditorService';
import * as nativeEditor from '../../src/services/indexedDb/nativeVideoEditorRepository';
import { createShotRow } from '../../src/types/shotlist';
import {
  DEFAULT_IMAGE_CLIP_DURATION,
  VIDEO_EDITOR_SCHEMA_VERSION,
  computeTimelineDuration,
  getPrimaryClip,
  type VideoEditorProjectRecord,
  type VideoEditorTrack,
} from '../../src/types/videoEditor';
import type { BaseNodeData } from '../../src/types';
import { useAppStore } from '../../src/store/useAppStore';
import { captureLegacyCanvasContext } from '../../src/services/projectExecutionContext';

async function activateCanvas(name: string) {
  useAppStore.setState(await createEditorCanvas(name));
  const context = captureLegacyCanvasContext(useAppStore.getState());
  if (!context || context.modelGeneration !== 1) throw new Error('原生画布上下文准备失败');
  return context;
}

function buildRecord(overrides: Partial<VideoEditorProjectRecord> = {}): VideoEditorProjectRecord {
  return {
    id: 'proj-1::node-1',
    schemaVersion: VIDEO_EDITOR_SCHEMA_VERSION,
    projectId: 'proj-1',
    nodeId: 'node-1',
    name: '测试剪辑',
    tracks: [{
      id: 'video-1',
      kind: 'video',
      name: '视频轨 1',
      clips: [{
        id: 'clip-1',
        kind: 'video',
        relativePath: 'a.mp4',
        fileName: 'a.mp4',
        timelineStart: 0,
        sourceIn: 1,
        sourceOut: 5,
      }],
    }],
    createdAt: 1,
    updatedAt: 1,
    ...overrides,
  };
}

const videoNode = (id: string, label: string): EditableMediaNode => ({
  id,
  type: 'ai-video',
  data: { type: 'ai-video', filePath: `/data/${id}.mp4`, label, videoDuration: 4 },
});

beforeEach(() => { useAppStore.setState(useAppStore.getInitialState(), true); });

describe('videoEditor 数据层', () => {

  it('builds a stable project id from project + node', () => {
    expect(buildVideoEditorProjectId('proj-1', 'node-1')).toBe('proj-1::node-1');
  });

  it('round-trips a project record', async () => {
    const context = await activateCanvas('rt');
    await saveVideoEditorProject(buildRecord({ id: `${context.canvasId}::node`, projectId: context.canvasId, nodeId: 'node' }), context);
    const loaded = await getVideoEditorProject(`${context.canvasId}::node`);
    expect(loaded?.name).toBe('测试剪辑');
    expect(getPrimaryClip(loaded!.tracks)?.filePath).toBe('/data/a.mp4');
    expect(getPrimaryClip(loaded!.tracks)?.sourceOut).toBe(5);
  });

  it('rejects records written by a newer schema without altering them', async () => {
    const context = await activateCanvas('future');
    await seedEditorRecord(context, buildRecord({
      id: `${context.canvasId}::node`,
      projectId: context.canvasId, nodeId: 'node',
      schemaVersion: VIDEO_EDITOR_SCHEMA_VERSION + 1,
    }));
    await expect(getVideoEditorProject(`${context.canvasId}::node`)).rejects.toThrow('版本无效');
    expect((await storedEditorRecord(`${context.canvasId}::node`))?.schemaVersion).toBe(VIDEO_EDITOR_SCHEMA_VERSION + 1);
  });

  it('lists only the requested canvas project, newest first', async () => {
    const contextA = await activateCanvas('list-a');
    await saveVideoEditorProject(buildRecord({
      id: `${contextA.canvasId}::n1`, projectId: contextA.canvasId, nodeId: 'n1', updatedAt: 10,
    }), contextA);
    await saveVideoEditorProject(buildRecord({
      id: `${contextA.canvasId}::n2`, projectId: contextA.canvasId, nodeId: 'n2', updatedAt: 20,
    }), contextA);
    const contextB = await activateCanvas('list-b');
    await saveVideoEditorProject(buildRecord({
      id: `${contextB.canvasId}::n3`, projectId: contextB.canvasId, nodeId: 'n3', updatedAt: 30,
    }), contextB);

    const listed = await listVideoEditorProjectsByProject(contextA.canvasId);
    expect(listed.map((record) => record.nodeId)).toEqual(['n2', 'n1']);
  });
});

describe('computeTimelineDuration', () => {
  it('returns the furthest clip end across tracks', () => {
    const tracks: VideoEditorTrack[] = [
      {
        id: 'v1', kind: 'video', name: 'v', clips: [
          { id: 'c1', kind: 'video', fileName: 'a', timelineStart: 0, sourceIn: 0, sourceOut: 4 },
        ],
      },
      {
        id: 'a1', kind: 'audio', name: 'a', clips: [
          { id: 'c2', kind: 'video', fileName: 'b', timelineStart: 3, sourceIn: 2, sourceOut: 6 },
        ],
      },
    ];
    // 音频片段 3 + (6-2) = 7 超过视频轨的 4
    expect(computeTimelineDuration(tracks)).toBe(7);
  });

  it('returns 0 for empty tracks', () => {
    expect(computeTimelineDuration([])).toBe(0);
  });
});

describe('isEditableMediaNode', () => {
  it('requires a local file or a video url', () => {
    const node: EditableMediaNode = { id: 'node-1', type: 'ai-video', data: { type: 'ai-video', label: '空视频' } };
    expect(isEditableMediaNode(undefined)).toBe(false);
    expect(isEditableMediaNode(node)).toBe(false);
    expect(isEditableMediaNode({ ...node, data: { ...node.data, filePath: '/a.mp4' } })).toBe(true);
    expect(isEditableMediaNode({ ...node, data: { ...node.data, videoUrl: 'asset://a.mp4' } })).toBe(true);
  });
});

describe('openVideoEditorForNodes 单节点', () => {
  beforeEach(() => {
    windowMocks.openVideoEditorWindow.mockClear();
  });

  it('rejects when no project is open', async () => {
    await expect(openVideoEditorForNodes({
      projectId: '',
      nodes: [videoNode('node-1', '镜头一')],
    })).rejects.toThrow('请先打开一个项目');
  });

  it('rejects a node without editable media', async () => {
    const context = await activateCanvas('open-empty');
    await expect(openVideoEditorForNodes({
      projectId: context.canvasId,
      nodes: [{ id: 'node-1', type: 'ai-video', data: { type: 'ai-video', label: '空视频' } }],
    })).rejects.toThrow('选中的节点没有可编辑的素材');
  });

  it('creates the project before opening the window', async () => {
    const context = await activateCanvas('open-new');
    await openVideoEditorForNodes({
      projectId: context.canvasId,
      nodes: [{ id: 'node-1', type: 'ai-video', data: {
        type: 'ai-video', filePath: '/data/a.mp4', fileName: 'a.mp4', label: '镜头一', videoDuration: 8,
      } }],
    });

    const created = await getVideoEditorProject(`${context.canvasId}::node-1`);
    expect(created?.name).toBe('镜头一');
    const clip = getPrimaryClip(created!.tracks);
    expect(clip?.filePath).toBe('/data/a.mp4');
    expect(clip?.sourceOut).toBe(8);
    expect(windowMocks.openVideoEditorWindow).toHaveBeenCalledWith(
      expect.objectContaining({ instanceId: `${context.canvasId}::node-1`, nodeId: 'node-1', expectedContext: context, assertCurrent: expect.any(Function) }),
    );
  });

  it('leaves the out point at 0 for the editor to backfill when duration is unknown', async () => {
    const context = await activateCanvas('open-nodur');
    await openVideoEditorForNodes({
      projectId: context.canvasId,
      nodes: [{ id: 'node-2', type: 'ai-video', data: { type: 'ai-video', label: '镜头二', filePath: '/data/b.mp4' } }],
    });

    const created = await getVideoEditorProject(`${context.canvasId}::node-2`);
    expect(getPrimaryClip(created!.tracks)?.sourceOut).toBe(0);
  });

  it('reuses an existing project instead of resetting its trim', async () => {
    const context = await activateCanvas('open-reuse');
    await seedEditorRecord(context, buildRecord({
      id: `${context.canvasId}::node-1`, projectId: context.canvasId, name: '旧工程', automationRevision: 4,
    }));

    await openVideoEditorForNodes({
      projectId: context.canvasId,
      nodes: [videoNode('node-1', '新标题')],
    });

    const loaded = await getVideoEditorProject(`${context.canvasId}::node-1`);
    expect(loaded?.name).toBe('旧工程');
    expect(getPrimaryClip(loaded!.tracks)?.sourceIn).toBe(1);
    expect(loaded?.automationRevision).toBe(4);
    expect(windowMocks.openVideoEditorWindow).toHaveBeenCalled();
  });
});

describe('openVideoEditorForNodes', () => {
  beforeEach(() => {
    windowMocks.openVideoEditorWindow.mockClear();
  });

  const imageNode = (id: string) => ({
    id,
    type: 'source-image',
    data: { filePath: `/data/${id}.png`, imageUrl: `asset://localhost/data/${id}.png` } as unknown as BaseNodeData,
  });

  it('lays multiple selected clips out head to tail in selection order', async () => {
    const context = await activateCanvas('multi-a');
    await openVideoEditorForNodes({
      projectId: context.canvasId,
      nodes: [videoNode('n1', '镜头一'), videoNode('n2', '镜头二')],
    });

    const created = await getVideoEditorProject(`${context.canvasId}::n1`);
    const clips = created!.tracks[0].clips;
    expect(clips.map((clip) => clip.nodeId)).toEqual(['n1', 'n2']);
    expect(clips.map((clip) => clip.timelineStart)).toEqual([0, 4]);
    expect(created!.nodeIds).toEqual(['n1', 'n2']);
  });

  it('anchors the project on the first node so the export writes back there', async () => {
    const context = await activateCanvas('multi-b');
    await openVideoEditorForNodes({
      projectId: context.canvasId,
      nodes: [videoNode('n1', '镜头一'), videoNode('n2', '镜头二')],
    });

    const created = await getVideoEditorProject(`${context.canvasId}::n1`);
    expect(created!.nodeId).toBe('n1');
    expect(windowMocks.openVideoEditorWindow).toHaveBeenCalledWith(
      expect.objectContaining({ instanceId: `${context.canvasId}::n1`, nodeId: 'n1' }),
    );
  });

  it('accepts images alongside videos and gives them a fixed duration', async () => {
    const context = await activateCanvas('multi-c');
    await openVideoEditorForNodes({
      projectId: context.canvasId,
      nodes: [videoNode('n1', '镜头一'), imageNode('img1')],
    });

    const clips = (await getVideoEditorProject(`${context.canvasId}::n1`))!.tracks[0].clips;
    expect(clips[1].kind).toBe('image');
    expect(clips[1].sourceOut).toBe(DEFAULT_IMAGE_CLIP_DURATION);
    expect(clips[1].timelineStart).toBe(4);
  });

  it('rejects a selection that has no video at all', async () => {
    const context = await activateCanvas('multi-d');
    await expect(openVideoEditorForNodes({
      projectId: context.canvasId,
      nodes: [imageNode('img1'), imageNode('img2')],
    })).rejects.toThrow('至少需要选中一个视频节点');
  });

  it('skips nodes that carry no usable media', async () => {
    const context = await activateCanvas('multi-e');
    await openVideoEditorForNodes({
      projectId: context.canvasId,
      nodes: [
        videoNode('n1', '镜头一'),
        { id: 'empty', type: 'ai-video', data: {} as unknown as BaseNodeData },
      ],
    });

    const clips = (await getVideoEditorProject(`${context.canvasId}::n1`))!.tracks[0].clips;
    expect(clips).toHaveLength(1);
  });

  it('names the project after the anchor plus the clip count', async () => {
    const context = await activateCanvas('multi-f');
    await openVideoEditorForNodes({
      projectId: context.canvasId,
      nodes: [videoNode('n1', '镜头一'), videoNode('n2', '镜头二'), videoNode('n3', '镜头三')],
    });

    expect((await getVideoEditorProject(`${context.canvasId}::n1`))!.name).toBe('镜头一 等 3 个素材');
  });
});

describe('openVideoEditorForNodes 合并已有工程', () => {
  beforeEach(() => {
    windowMocks.openVideoEditorWindow.mockClear();
  });

  it.each(['新建', '快速剪辑', '追加', '分镜新建', '分镜重建'])('AC-3 %s 时拒绝覆盖读取后刚保存的人工剪辑', async (operation) => {
    const context = await activateCanvas('editor-cas');
    const projectId = context.canvasId;
    const nodeId = operation === '快速剪辑' ? 'canvas-quick' : 'n1';
    const id = buildVideoEditorProjectId(projectId, nodeId);
    const initial = buildRecord({ id, projectId, nodeId, nodeIds: [nodeId] });
    const existing = operation === '追加' || operation === '分镜重建';
    if (existing) await saveVideoEditorProject(initial, context);
    // 读到旧快照之后让另一个窗口先提交。人工剪辑不推进 automationRevision。
    const latest = structuredClone(initial);
    latest.tracks[0].clips[0].sourceIn = 2;
    latest.updatedAt++;
    const read = nativeEditor.readNativeVideoEditorProject;
    vi.spyOn(nativeEditor, 'readNativeVideoEditorProject').mockImplementationOnce(async (...args) => {
      const previous = await read(...args);
      expect(previous).toEqual(existing ? initial : null);
      await saveVideoEditorProject(latest, context);
      return previous;
    });
    const open = operation === '快速剪辑' ? openVideoEditorBlank({ projectId })
      : operation.startsWith('分镜') ? openVideoEditorForShotlist({ projectId, nodeId, label: '分镜', rows: [
        { ...createShotRow('shot', 1), video: { kind: 'video', nodeId: 'v', filePath: '/data/v.mp4' } },
      ] })
        : openVideoEditorForNodes({ projectId, nodes: [videoNode('n1', '镜头一'), videoNode('n2', '镜头二')] });
    await expect(open).rejects.toThrow('剪辑工程已变化');
    expect(await storedEditorRecord(id)).toEqual(latest);
    expect(windowMocks.openVideoEditorWindow).not.toHaveBeenCalled();
  });

  it('appends newly selected clips to a project opened earlier with fewer nodes', async () => {
    const context = await activateCanvas('merge-a');
    // 先只打开 n1，再多选 [n1, n2]：n2 必须出现在时间轴上
    await openVideoEditorForNodes({
      projectId: context.canvasId,
      nodes: [videoNode('n1', '镜头一')],
    });
    await openVideoEditorForNodes({
      projectId: context.canvasId,
      nodes: [videoNode('n1', '镜头一'), videoNode('n2', '镜头二')],
    });

    const merged = await getVideoEditorProject(`${context.canvasId}::n1`);
    expect(merged!.tracks[0].clips.map((clip) => clip.nodeId)).toEqual(['n1', 'n2']);
    expect(merged!.nodeIds).toEqual(['n1', 'n2']);
    expect(merged!.tracks[0].clips.map((clip) => clip.timelineStart)).toEqual([0, 4]);
  });

  it('keeps existing trims when appending', async () => {
    const context = await activateCanvas('merge-b');
    await openVideoEditorForNodes({
      projectId: context.canvasId,
      nodes: [videoNode('n1', '镜头一')],
    });

    const before = (await getVideoEditorProject(`${context.canvasId}::n1`))!;
    before.tracks[0].clips[0] = { ...before.tracks[0].clips[0], sourceIn: 1, sourceOut: 3 };
    await saveVideoEditorProject(before, context);

    await openVideoEditorForNodes({
      projectId: context.canvasId,
      nodes: [videoNode('n1', '镜头一'), videoNode('n2', '镜头二')],
    });

    const after = (await getVideoEditorProject(`${context.canvasId}::n1`))!;
    expect(after.tracks[0].clips[0].sourceIn).toBe(1);
    expect(after.tracks[0].clips[0].sourceOut).toBe(3);
    // 追加的片段接在裁剪后的时长之后
    expect(after.tracks[0].clips[1].timelineStart).toBe(2);
  });

  it('leaves the project untouched when the selection is already covered', async () => {
    const context = await activateCanvas('merge-c');
    await openVideoEditorForNodes({
      projectId: context.canvasId,
      nodes: [videoNode('n1', '镜头一'), videoNode('n2', '镜头二')],
    });
    const before = (await getVideoEditorProject(`${context.canvasId}::n1`))!;

    // 只右键其中一个节点重新打开，不该把另一段清掉
    await openVideoEditorForNodes({
      projectId: context.canvasId,
      nodes: [videoNode('n1', '镜头一')],
    });

    const after = (await getVideoEditorProject(`${context.canvasId}::n1`))!;
    expect(after.tracks[0].clips).toHaveLength(2);
    expect(after.updatedAt).toBe(before.updatedAt);
  });

  it('does not duplicate a clip when the same node is selected again', async () => {
    const context = await activateCanvas('merge-d');
    await openVideoEditorForNodes({
      projectId: context.canvasId,
      nodes: [videoNode('n1', '镜头一'), videoNode('n2', '镜头二')],
    });
    await openVideoEditorForNodes({
      projectId: context.canvasId,
      nodes: [videoNode('n1', '镜头一'), videoNode('n2', '镜头二')],
    });

    const after = (await getVideoEditorProject(`${context.canvasId}::n1`))!;
    expect(after.tracks[0].clips).toHaveLength(2);
  });
});
