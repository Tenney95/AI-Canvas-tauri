/**
 * videoEditorControl — 回归测试：MCP 剪辑工程。
 */
import { advanceEditorEpoch, createEditorCanvas, storedEditorRecord } from './nativeEditorFixture';
import type { CanvasContext } from '../../src/types/project';
import type { Node } from '@xyflow/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { BaseNodeData } from '../../src/types';
import { createShotRow } from '../../src/types/shotlist';
import type { VideoEditorTrackInput } from '../../src/types/videoEditorControl';
const mocks = vi.hoisted(() => ({
  store: { currentProjectId: '', nodes: [] as Node<BaseNodeData>[], getCurrentRevision: () => 1,
    projectLoadStatus: 'ready', switchingProjectName: null,
    projectExecutionContext: undefined as CanvasContext | undefined,
    projects: [] as Awaited<ReturnType<typeof createEditorCanvas>>['projects'] },
  windows: vi.fn(async (): Promise<Array<{ label: string }>> => []),
  probe: vi.fn(async () => ({ duration: 8 })),
}));
vi.mock('../../src/store/useAppStore', () => ({ useAppStore: { getState: () => mocks.store } }));
vi.mock('../../src/services/mcp/mcpUiRuntimeService', () => ({ listAppWindows: mocks.windows }));
vi.mock('../../src/services/videoEditorWindowService', () => ({ openVideoEditorWindow: vi.fn() }));
vi.mock('../../src/services/videoEditorInspectionService', () => ({ probeControlledNode: mocks.probe }));
import { bindVideoEditorTracks, createControlledEditor, describeControlledEditor, listControlledEditors, readControlledEditor, updateControlledEditor, validateVideoEditorOutput,
  videoEditorVersion } from '../../src/services/videoEditorControlService';
import { compareAndSaveVideoEditorProject, getVideoEditorProject, saveVideoEditorProject } from '../../src/services/indexedDb/videoEditorRepository';
import { clearAgentToolRegistryForTests, getAgentTool, getAvailableAgentTools } from '../../src/services/chat/toolRegistry';
import { registerVideoEditorAgentTools } from '../../src/services/chat/tools/videoEditorTools';
import { validateAgentToolInput } from '../../src/services/chat/agentToolSchemas';
import { searchMcpToolCatalog } from '../../src/services/mcp/mcpToolCatalog';
import { captureLegacyCanvasContext } from '../../src/services/projectExecutionContext';

const context = () => ({ projectId: mocks.store.currentProjectId, baseRevision: 1, signal: new AbortController().signal });
const canvasContext = () => {
  const expected = captureLegacyCanvasContext(mocks.store);
  if (!expected) throw new Error('测试画布上下文未就绪');
  return expected;
};
const mediaNode = (id: string, type: BaseNodeData['type'] = 'source-image'): Node<BaseNodeData> => ({ id, type,
  position: { x: 0, y: 0 }, data: { type, label: id, status: 'success', filePath: `/data/private/${id}.png`, imageUrl: `asset://localhost/data/private/${id}.png` } });
const track = (): VideoEditorTrackInput => ({ id: 'main', kind: 'video', name: '主轨', clips: [
  { id: 'c1', kind: 'image', nodeId: 'image', sourceIn: 0, sourceOut: 4, timelineStart: 0 },
] });
beforeEach(async () => {
  Object.assign(mocks.store, await createEditorCanvas());
  mocks.store.nodes = [mediaNode('image'), mediaNode('audio', 'source-audio')];
  mocks.windows.mockReset().mockResolvedValue([]); mocks.probe.mockReset().mockResolvedValue({ duration: 8 });
});

describe('MCP 剪辑工程', () => {
  it('creates an independent image timeline and never exposes media locations', async () => {
    const first = await createControlledEditor(context(), { nodeIds: ['image'] });
    const second = await createControlledEditor(context(), { nodeIds: ['image'] });
    expect(first.editorId).not.toBe(second.editorId);
    expect(first.duration).toBe(3);
    expect(JSON.stringify(first)).not.toMatch(/private|asset:|filePath|sourceUrl/);
    expect(first.anchorNodeId).toBe('image');
    expect(first.version).toBe(await videoEditorVersion(await readControlledEditor(context(), first.editorId)));
    expect(first.version).toMatch(/^[a-f\d]{64}$/);
    const renamed = await updateControlledEditor(context(), { editorId: first.editorId, expectedVersion: first.version, name: '第一版' });
    expect(renamed.anchorNodeId).toBe('image');
    const latest = await updateControlledEditor(context(), { editorId: first.editorId, expectedVersion: renamed.version, name: '第二版' });
    expect(latest.version).toBe(await videoEditorVersion(await readControlledEditor(context(), first.editorId)));
    await expect(updateControlledEditor(context(), { editorId: first.editorId, expectedVersion: first.version, name: '旧版本' })).rejects.toThrow('版本');
    expect((await readControlledEditor(context(), first.editorId)).name).toBe('第二版');
    expect(await videoEditorVersion(await readControlledEditor(context(), second.editorId))).toBe(second.version);
  });
  it('falls back to the original node for records without an automation anchor', async () => {
    const created = await createControlledEditor(context(), { nodeIds: ['image'] });
    const record = await readControlledEditor(context(), created.editorId);
    const legacy = { ...record, nodeId: 'image', id: `${record.projectId}::image` };
    delete legacy.automationAnchorNodeId;
    delete legacy.automationRevision;
    await saveVideoEditorProject(legacy, canvasContext());
    const loaded = await readControlledEditor(context(), legacy.id);
    expect(loaded.automationAnchorNodeId).toBeUndefined();
    expect((await describeControlledEditor(loaded)).anchorNodeId).toBe('image');
    const { editors } = await listControlledEditors(context());
    expect(editors.find((entry) => entry.editorId === legacy.id)?.anchorNodeId).toBe('image');
    expect(editors.find((entry) => entry.editorId === created.editorId)?.anchorNodeId).toBe('image');
  });
  it('rejects empty automation anchors and forged anchors on regular projects without writing', async () => {
    const created = await createControlledEditor(context(), { nodeIds: ['image'] });
    const record = await readControlledEditor(context(), created.editorId);
    const before = await storedEditorRecord(record.id);
    for (const automationAnchorNodeId of ['', '   ']) {
      await expect(saveVideoEditorProject({ ...record, automationAnchorNodeId }, canvasContext())).rejects.toThrow('身份或版本无效');
    }
    expect(await storedEditorRecord(record.id)).toEqual(before);
    const forged = { ...record, nodeId: 'regular', id: `${record.projectId}::regular` };
    await expect(saveVideoEditorProject(forged, canvasContext())).rejects.toThrow('身份或版本无效');
    expect(await storedEditorRecord(forged.id)).toBeUndefined();
  });
  it('uses real probe duration for videos and retains all-or-nothing creation on a failed probe', async () => {
    mocks.store.nodes.push(mediaNode('video', 'source-video'));
    const created = await createControlledEditor(context(), { nodeIds: ['video'] });
    expect(created.duration).toBe(8);
    const before = await listControlledEditors(context());
    mocks.probe.mockRejectedValueOnce(new Error('decode'));
    await expect(createControlledEditor(context(), { nodeIds: ['video'] })).rejects.toThrow('decode');
    expect(await listControlledEditors(context())).toEqual(before);
  });
  it('builds shot timing and optional dialogue overlays from the real shotlist type', async () => {
    const video = mediaNode('shot-video', 'source-video');
    video.data.videoUrl = 'asset://localhost/data/private/shot-video.mp4'; video.data.filePath = '/data/private/shot-video.mp4';
    const rows = [{ ...createShotRow('r1', '1'), duration: 4, content: '真实界面', dialogue: '开始创作',
      frame: { nodeId: 'image', kind: 'image' as const }, video: { nodeId: video.id, kind: 'video' as const } }];
    const node = mediaNode('shots', 'ai-shotlist'); node.data.shotlistRows = rows;
    mocks.store.nodes.push(video, node);
    const created = await createControlledEditor(context(), { shotlistNodeId: 'shots', includeDialogueCaptions: true });
    expect(created.duration).toBe(4); expect(created.tracks).toHaveLength(2);
    expect(created.tracks[1].clips[0].textStyle?.content).toBe('开始创作');
    expect(created.tracks[0].clips[0]).toMatchObject({ kind: 'video', nodeId: video.id });
  });

  it('MCP 分镜时间轴只装配回填视频，缺失镜头的字幕不串入后续镜头', async () => {
    const video = mediaNode('ready-shot-video', 'ai-video'); video.data.videoUrl = 'asset://localhost/data/private/ready-shot-video.png';
    const sheet = mediaNode('filtered-shots', 'ai-shotlist');
    sheet.data.shotlistRows = [
      { ...createShotRow('missing', '1'), duration: 9, dialogue: '缺失成片', frame: { nodeId: 'image', kind: 'image' } },
      { ...createShotRow('ready', '2'), duration: 2, dialogue: '有效镜头', video: { nodeId: video.id, kind: 'video' } },
    ];
    mocks.store.nodes.push(video, sheet);
    const created = await createControlledEditor(context(), { shotlistNodeId: sheet.id, includeDialogueCaptions: true });
    expect(created.duration).toBe(2);
    expect(created.tracks[0].clips).toHaveLength(1);
    expect(created.tracks[0].clips[0]).toMatchObject({ nodeId: video.id, kind: 'video', timelineStart: 0, sourceOut: 2 });
    expect(created.tracks[1].clips).toHaveLength(1);
    expect(created.tracks[1].clips[0]).toMatchObject({ timelineStart: 0, textStyle: { content: '有效镜头' } });
  });

  it('MCP 分镜无回填视频时拒绝空工程，画面列旧视频也不作兜底', async () => {
    const frame = mediaNode('old-frame-video', 'source-video'); frame.data.videoUrl = 'asset://old-frame-video';
    const sheet = mediaNode('no-output-shots', 'ai-shotlist');
    sheet.data.shotlistRows = [{ ...createShotRow('row', '1'), content: '有参考但没成片',
      frame: { nodeId: frame.id, kind: 'video', url: frame.data.videoUrl } }];
    mocks.store.nodes.push(frame, sheet);
    const before = (await listControlledEditors(context())).total;
    await expect(createControlledEditor(context(), { shotlistNodeId: sheet.id })).rejects.toThrow('没有可推送的生成视频');
    expect((await listControlledEditors(context())).total).toBe(before);
  });

  it('MCP 继续拒绝已删除来源的成片快照，不扩大为任意素材路径装配', async () => {
    const sheet = mediaNode('deleted-source-shots', 'ai-shotlist');
    sheet.data.shotlistRows = [{ ...createShotRow('row', '1'), video: {
      nodeId: 'deleted-video', kind: 'video', url: 'asset://deleted-video', filePath: '/data/private/deleted.mp4',
    } }];
    mocks.store.nodes.push(sheet);
    const before = (await listControlledEditors(context())).total;
    await expect(createControlledEditor(context(), { shotlistNodeId: sheet.id })).rejects.toThrow('素材节点不存在');
    expect((await listControlledEditors(context())).total).toBe(before);
  });
  it('preserves overlay timing and envelopes across versioned track edits', async () => {
    const created = await createControlledEditor(context(), { nodeIds: ['image'] });
    const main = track(); main.clips.push({ ...main.clips[0], id: 'c2', timelineStart: 99, sourceOut: 20 });
    const points = [{ t: 0, gain: 0 }, { t: 1, gain: 1 }, { t: 24, gain: 0 }];
    const music: VideoEditorTrackInput = { id: 'bgm', kind: 'audio', name: '音乐', clips: [
      { id: 'music', kind: 'video', nodeId: 'audio', sourceIn: 2, sourceOut: 26, timelineStart: 4.5, volume: 0.4, volumePoints: points },
    ] };
    const next = await updateControlledEditor(context(), { editorId: created.editorId, expectedVersion: created.version,
      tracks: [main, music], output: { width: 1920, height: 1080, frameRate: 24 } });
    expect(next.duration).toBe(28.5); expect(next.tracks[0].clips[1].timelineStart).toBe(4);
    expect(next.tracks[1].clips[0]).toMatchObject({ timelineStart: 4.5, volumePoints: points });
    expect(next.version).not.toBe(created.version);
    await expect(updateControlledEditor(context(), { editorId: created.editorId, expectedVersion: created.version, name: 'stale' })).rejects.toThrow('版本');
    delete music.clips[0].volumePoints;
    const cleared = await updateControlledEditor(context(), { editorId: created.editorId, expectedVersion: next.version, tracks: [main, music] });
    expect(cleared.tracks[1].clips[0].volumePoints).toBeUndefined();
    const removed = await updateControlledEditor(context(), { editorId: created.editorId, expectedVersion: cleared.version, tracks: [main] });
    expect(removed.tracks.map((item) => item.id)).toEqual(['main']);
    expect(removed.duration).toBe(24);
  });
  it('binds an authorized video node as an audio-only track for preserving the original sound', () => {
    const video = mediaNode('original', 'source-video');
    video.data.videoUrl = 'asset://original-video'; video.data.audioUrl = 'asset://unrelated-audio';
    mocks.store.nodes.push(video);
    const tracks = bindVideoEditorTracks([track(), { id: 'original-sound', kind: 'audio', name: '原声', clips: [
      { id: 'original-audio', kind: 'video', nodeId: video.id, sourceIn: 0, sourceOut: 4, timelineStart: 0 },
    ] }]);
    expect(tracks[1].clips[0].sourceUrl).toBe('asset://original-video');
    expect(tracks[1].clips[0].filePath).toBe(video.data.filePath);
    expect(tracks[1].kind).toBe('audio');
    expect(() => bindVideoEditorTracks([track(), { id: 'invalid-sound', kind: 'audio', name: '错误', clips: [
      { id: 'wrong-audio', kind: 'video', nodeId: 'image', sourceIn: 0, sourceOut: 4, timelineStart: 0 },
    ] }])).toThrow('类型');
  });
  it('CAS allows exactly one concurrent writer and rejects a stale human window save', async () => {
    const created = await createControlledEditor(context(), { nodeIds: ['image'] });
    const original = (await getVideoEditorProject(created.editorId))!;
    const next = { ...original, name: 'A', automationRevision: 2 };
    const expected = canvasContext();
    const results = await Promise.allSettled([compareAndSaveVideoEditorProject(next, original, expected),
      compareAndSaveVideoEditorProject({ ...next, name: 'B' }, original, expected)]);
    expect(results.filter((result) => result.status === 'fulfilled')).toHaveLength(1);
    expect(results.find((result) => result.status === 'rejected')?.reason).toMatchObject({ message: '剪辑工程已变化，请重新读取后提交' });
    const winner = results[0].status === 'fulfilled' ? 'A' : 'B';
    await expect(saveVideoEditorProject({ ...original, name: 'old window' }, expected)).rejects.toThrow('MCP');
    expect(await getVideoEditorProject(created.editorId)).toMatchObject({ name: winner, automationRevision: 2 });
    await saveVideoEditorProject({ ...(await getVideoEditorProject(created.editorId))!, name: 'fresh window' }, expected);
  });
  it.each(['owner-p', 'p'])('repository writers reject a stale %s epoch without changing the editor', async (projectId) => {
    const created = await createControlledEditor(context(), { nodeIds: ['image'] });
    const original = (await getVideoEditorProject(created.editorId))!;
    const expected = canvasContext();
    await advanceEditorEpoch(expected, projectId === 'owner-p' ? 'owner' : 'canvas');
    await expect(compareAndSaveVideoEditorProject({ ...original, name: 'stale CAS' }, original, expected)).rejects.toThrow('代际');
    await expect(saveVideoEditorProject({ ...original, name: 'stale window' }, expected)).rejects.toThrow('代际');
    expect(await getVideoEditorProject(created.editorId)).toEqual(original);
  });
  it('repository writers require the captured owner and canvas context', async () => {
    const created = await createControlledEditor(context(), { nodeIds: ['image'] });
    const original = (await getVideoEditorProject(created.editorId))!;
    const expected = canvasContext();
    await expect(saveVideoEditorProject({ ...original, name: 'missing context' })).rejects.toThrow();
    await expect(compareAndSaveVideoEditorProject({ ...original, name: 'wrong canvas' }, original,
      { ...expected, canvasId: 'foreign' })).rejects.toThrow('画布');
    await expect(saveVideoEditorProject({ ...original, name: 'wrong owner' },
      { ...expected, projectId: 'foreign' })).rejects.toThrow('画布');
    expect(await getVideoEditorProject(created.editorId)).toEqual(original);
  });
  it('refuses foreign projects, stale canvas revisions, aborted requests and open editor windows', async () => {
    const created = await createControlledEditor(context(), { nodeIds: ['image'] });
    await expect(readControlledEditor({ ...context(), projectId: 'foreign' }, created.editorId)).rejects.toThrow('项目');
    await expect(readControlledEditor({ ...context(), baseRevision: 0 }, created.editorId)).rejects.toThrow('画布');
    const controller = new AbortController(); controller.abort();
    await expect(createControlledEditor({ ...context(), signal: controller.signal }, { nodeIds: ['image'] })).rejects.toThrow('取消');
    vi.stubGlobal('window', {}); mocks.windows.mockResolvedValue([{ label: 'video-editor' }]);
    await expect(updateControlledEditor(context(), { editorId: created.editorId, expectedVersion: created.version, name: 'x' })).rejects.toThrow('关闭');
  });
  it.each([
    (tracks: VideoEditorTrackInput[]) => { tracks[0].overlay = true; },
    (tracks: VideoEditorTrackInput[]) => { tracks[0].clips[0].timelineStart = -1; },
    (tracks: VideoEditorTrackInput[]) => { tracks[0].clips[0].sourceOut = 0; },
    (tracks: VideoEditorTrackInput[]) => { tracks[0].clips[0].sourceOut = 301; },
    (tracks: VideoEditorTrackInput[]) => { tracks[0].clips[0].nodeId = 'missing'; },
    (tracks: VideoEditorTrackInput[]) => { tracks[0].clips[0].id = 'main'; },
    (tracks: VideoEditorTrackInput[]) => { tracks[0].clips[0].volumePoints = [{ t: 1, gain: 1 }, { t: 0, gain: 1 }]; },
    (tracks: VideoEditorTrackInput[]) => { tracks[0].clips[0].volumePoints = [{ t: 1, gain: 1 }, { t: 1, gain: 0.5 }]; },
    (tracks: VideoEditorTrackInput[]) => { tracks[0].clips[0].transitionIn = { kind: 'fade', duration: 5 }; },
  ])('rejects invalid cuts, missing media, IDs, envelopes and transitions', (edit) => {
    const tracks = [track()]; edit(tracks); expect(() => bindVideoEditorTracks(tracks)).toThrow();
  });
  it('bounds output allocation and fingerprints all record content', async () => {
    for (const output of [{ width: 1920, height: 1920, frameRate: 30 }, { width: 1919, height: 1080, frameRate: 30 },
      { width: 1920, height: 1080, frameRate: 61 }]) expect(() => validateVideoEditorOutput(output)).toThrow();
    const created = await createControlledEditor(context(), { nodeIds: ['image'] });
    const record = (await getVideoEditorProject(created.editorId))!;
    expect(await videoEditorVersion({ ...record, name: 'changed' })).not.toBe(created.version);
  });
});

describe('MCP 剪辑工具合同', () => {
  it('discovers all ten tools only in MCP contexts, with safe effects and strict nested schemas', () => {
    clearAgentToolRegistryForTests(); const unregister = registerVideoEditorAgentTools();
    const ctx = { ...context(), taskId: 't', conversationId: `mcp-control-${mocks.store.currentProjectId}`, mode: 'autonomous' as const };
    expect(getAvailableAgentTools(ctx)).toHaveLength(10);
    expect(getAvailableAgentTools({ ...ctx, conversationId: 'chat' })).toHaveLength(0);
    expect(searchMcpToolCatalog(ctx, { category: 'video' }).total).toBe(10);
    const update = getAgentTool('video_editor_update')!;
    expect(update.effect).toBe('file_write');
    expect(getAgentTool('video_editor_export')?.effect).toBe('canvas_write');
    const input = { editorId: 'editor', expectedVersion: 'a'.repeat(64), tracks: [track()] };
    expect(validateAgentToolInput(update.inputSchema, input).valid).toBe(true);
    const unsafe = structuredClone(input) as typeof input & { script?: string };
    unsafe.script = 'execute'; expect(validateAgentToolInput(update.inputSchema, unsafe).valid).toBe(false);
    Object.assign(input.tracks[0].clips[0], { sourceUrl: 'https://external.example', filePath: 'G:/secret' });
    expect(validateAgentToolInput(update.inputSchema, input).valid).toBe(false);
    for (const off of unregister) off();
  });
});
