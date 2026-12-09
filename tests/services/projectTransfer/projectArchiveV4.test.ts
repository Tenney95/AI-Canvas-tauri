import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { ProjectArchiveBusinessV4, ProjectArchivePayloadV4, ProjectExchangeBundleV2 } from '../../../src/types/projectArchiveV4';
import { buildProjectExchangeSnapshotV2, projectArchivePayloadFromSnapshotV2, readProjectArchiveV4, serializeProjectArchiveV4 } from '../../../src/services/projectTransfer/projectArchiveV4';
import { createProjectExchangeRevisionV2 } from '../../../src/services/projectTransfer/projectExchangeV2Format';
import { sha256BytesHex } from '../../../src/services/mediaDataUrl';

vi.mock('../../../src/services/projectTransfer/projectArchiveSerialization', () => ({
  serializeProjectArchiveEntries: vi.fn(async (entries: Array<{ path: string; value: unknown }>) =>
    entries.map((entry) => ({ path: entry.path, content: JSON.stringify(entry.value) }))),
}));

const emptySeries = (): ProjectArchiveBusinessV4 => ({
  project: { id: 'P', name: '零集剧集', kind: 'series', storageRoots: [{ id: 'shared', role: 'shared' }] },
  episodes: [], canvases: [], contents: { project: { projectId: 'P', data: { script: '全剧稿' } }, episodes: [] },
});
async function payload(business = emptySeries()): Promise<ProjectArchivePayloadV4> {
  const snapshot = buildProjectExchangeSnapshotV2(business, 'lineage', [], []);
  const revision = await createProjectExchangeRevisionV2(snapshot);
  const exchange: ProjectExchangeBundleV2 = { format: 'ai-canvas-project-exchange', version: 2,
    packageId: 'package', lineageId: 'lineage', head: { canonicalVersion: 2, revisionId: revision.revisionId },
    revisions: [revision], ancestors: [], files: [] };
  return { ...business, exchange };
}
const textsOf = (entries: Array<{ path: string; content: string }>) => Object.fromEntries(entries.map((entry) => [entry.path, entry.content]));
async function replaceEntry(texts: Record<string, string>, path: string, value: unknown) {
  const result = { ...texts, [path]: JSON.stringify(value) };
  const manifest = JSON.parse(result['manifest.json']);
  manifest.entries = await Promise.all(manifest.entries.map(async (entry: { path: string; bytes: number; sha256: string }) =>
    entry.path === path ? { path, bytes: new TextEncoder().encode(result[path]).byteLength,
      sha256: await sha256BytesHex(new TextEncoder().encode(result[path])) } : entry));
  result['manifest.json'] = JSON.stringify(manifest);
  return result;
}

beforeEach(() => { vi.clearAllMocks(); });

describe('v4 archive receiving and serialization', () => {
  it('旧无outputs包保持兼容，墓碑输出历史必须有来源画布且不恢复执行回执', async () => {
    const business = emptySeries(), target = { state: 'retired' as const, kind: 'canvas' as const, projectId: 'P', id: 'old-canvas' };
    const snapshot = buildProjectExchangeSnapshotV2(business, 'lineage', [], [], [target]);
    const head = await createProjectExchangeRevisionV2(snapshot);
    const input: ProjectArchivePayloadV4 = { ...business, exchange: { format: 'ai-canvas-project-exchange', version: 2, packageId: 'package',
      lineageId: 'lineage', head: { canonicalVersion: 2, revisionId: head.revisionId }, revisions: [head], ancestors: [], files: [] },
      history: { payload: { conversations: [], messages: [], memories: [], outputs: [{ id: 'output', archiveOriginId: 'a'.repeat(64), projectId: 'P',
        nodeId: 'deleted-node', nodeType: 'ai-image', nodeLabel: '旧图', timestamp: 0, prompt: '', output: '', model: 'general/original', provider: 'fixture',
        status: 'error', params: { originalInputUnavailable: true, originalTimestampUnavailable: true } }] },
      workbenchTargets: [], scopes: [{ kind: 'output', id: 'output', canvasId: 'old-canvas', retired: true }] } };
    const texts = textsOf(await serializeProjectArchiveV4(input, { packageId: 'package', exportedAt: 1 }));
    expect((await readProjectArchiveV4(texts)).payload.history!.payload.outputs).toEqual(input.history!.payload.outputs);
    await expect(readProjectArchiveV4(await replaceEntry(texts, 'history.json', { ...input.history, scopes: [] }))).rejects.toThrow('归属');
    const injected = structuredClone(input.history!);
    Object.assign(injected.payload.outputs![0], { recoveryTask: { taskId: 'must-not-resume' } });
    await expect(readProjectArchiveV4(await replaceEntry(texts, 'history.json', injected))).rejects.toThrow('输出历史');
    const old = { ...input.history, payload: { conversations: [], messages: [], memories: [] }, scopes: [] };
    expect((await readProjectArchiveV4(await replaceEntry(texts, 'history.json', old))).payload.history!.payload.outputs).toBeUndefined();
  });

  it('round trips a zero-episode series with the exact canonical head and no fabricated canvas', async () => {
    const input = await payload();
    const entries = await serializeProjectArchiveV4(input, { packageId: 'package', exportedAt: 1 });
    const result = await readProjectArchiveV4(textsOf(entries));
    expect(result.manifest).toMatchObject({ formatVersion: 4, projectKind: 'series', episodeCount: 0, canvasCount: 0 });
    expect(result.payload.project.kind).toBe('series');
    expect(result.payload.canvases).toEqual([]);
    expect(result.payload.contents.project.data.script).toBe('全剧稿');
    expect(result.payload.exchange.head).toEqual(input.exchange.head);
  });

  it('rejects unknown/future versions, extra sidecars, digest mismatch, and a validly rehashed sidecar that differs from head', async () => {
    const texts = textsOf(await serializeProjectArchiveV4(await payload(), { packageId: 'package', exportedAt: 1 }));
    const manifest = JSON.parse(texts['manifest.json']);
    await expect(readProjectArchiveV4({ ...texts, 'manifest.json': JSON.stringify({ ...manifest, formatVersion: 5 }) })).rejects.toThrow();
    await expect(readProjectArchiveV4({ ...texts, 'extra.json': '{}' })).rejects.toThrow('未声明');
    await expect(readProjectArchiveV4({ ...texts, 'contents.json': '{}' })).rejects.toThrow('摘要');
    const altered = await replaceEntry(texts, 'contents.json', { project: { projectId: 'P', data: { script: '篡改稿件' } }, episodes: [] });
    await expect(readProjectArchiveV4(altered)).rejects.toThrow('head');
  });

  it('refuses local URLs, credentials and runtime fields instead of silently exporting execution material', () => {
    const business = emptySeries();
    expect(() => buildProjectExchangeSnapshotV2({ ...business, contents: {
      ...business.contents, project: { projectId: 'P', data: { originalWork: { url: 'asset://private-original' } } },
    } }, 'lineage', [], [])).toThrow('本机');
    expect(() => buildProjectExchangeSnapshotV2({ ...business, contents: {
      ...business.contents, project: { projectId: 'P', data: { apiKey: 'never-export' } },
    } }, 'lineage', [], [])).toThrow();
  });

  it('keeps same-path files from different roots as distinct logical identities while deduplicating their physical media', async () => {
    const business: ProjectArchiveBusinessV4 = { project: { id: 'P', name: '多根普通项目', kind: 'standalone', standaloneCanvasId: 'C',
      storageRoots: [{ id: 'shared', role: 'shared' }, { id: 'canvas-root', role: 'canvas' }] }, episodes: [],
      canvases: [{ id: 'C', projectId: 'P', episodeId: null, storageRootRef: 'canvas-root', revisionScope: 'global',
        nodes: [{ id: 'n', type: 'source-image', position: { x: 0, y: 0 }, data: { type: 'source-image', relativePath: 'same.png' } }], edges: [], groups: [] }],
      contents: { project: { projectId: 'P', data: { originalWork: { relativePath: 'same.png' } } }, episodes: [] } };
    const media = [{ id: 'media', kind: 'image' as const, extension: 'png', bytes: 3, sha256: 'a'.repeat(64) }];
    const files = [{ id: 'F1', rootRef: 'shared', relativePath: 'same.png', mediaId: 'media' },
      { id: 'F2', rootRef: 'canvas-root', relativePath: 'same.png', mediaId: 'media' }];
    const snapshot = buildProjectExchangeSnapshotV2(business, 'lineage', media, files);
    expect(snapshot.entities.filter((entry) => entry.kind === 'file')).toHaveLength(2);
    const restored = projectArchivePayloadFromSnapshotV2(snapshot);
    expect(restored.canvases[0].revisionScope).toBe('global');
    expect(restored.canvases[0].nodes[0].data).toMatchObject({ relativePath: 'same.png' });
    expect(restored.contents.project.data.originalWork).toMatchObject({ relativePath: 'same.png' });
    const revision = await createProjectExchangeRevisionV2(snapshot);
    const exchange: ProjectExchangeBundleV2 = { format: 'ai-canvas-project-exchange', version: 2, packageId: 'package', lineageId: 'lineage',
      head: { canonicalVersion: 2, revisionId: revision.revisionId }, revisions: [revision], ancestors: [],
      files: [{ mediaId: 'media', archivePath: 'assets/payload.png' }] };
    const assets = [{ path: 'payload.png', bytes: 3, sha256: 'a'.repeat(64) }];
    const entries = await serializeProjectArchiveV4({ ...business, exchange }, { packageId: 'package', exportedAt: 1 }, assets);
    await expect(readProjectArchiveV4(textsOf(entries), assets)).resolves.toMatchObject({ files });
    await expect(readProjectArchiveV4(textsOf(entries), [{ ...assets[0], sha256: 'b'.repeat(64) }])).rejects.toThrow('素材');
    expect(() => buildProjectExchangeSnapshotV2(business, 'lineage', media,
      [files[0], { ...files[1], rootRef: 'shared' }])).toThrow('重复');
  });

  it('preserves retired history targets as read-only sources and refuses an executable or missing replacement target', async () => {
    const business = emptySeries();
    const target = { state: 'retired' as const, kind: 'episode' as const, projectId: 'P', id: 'deleted-episode' };
    const snapshot = buildProjectExchangeSnapshotV2(business, 'lineage', [], [], [target]);
    const revision = await createProjectExchangeRevisionV2(snapshot);
    const input: ProjectArchivePayloadV4 = { ...business, exchange: { format: 'ai-canvas-project-exchange', version: 2,
      packageId: 'package', lineageId: 'lineage', head: { canonicalVersion: 2, revisionId: revision.revisionId },
      revisions: [revision], ancestors: [], files: [] }, history: { payload: {
        conversations: [{ id: 'conversation', projectId: 'P', title: '旧集工作台', titleSource: 'user', pinned: false,
          archived: true, agentMode: 'plan', messageCount: 0, createdAt: 1, updatedAt: 1 }], messages: [], memories: [],
      }, workbenchTargets: [{ conversationId: 'conversation', target }] } };
    const texts = textsOf(await serializeProjectArchiveV4(input, { packageId: 'package', exportedAt: 1 }));
    expect((await readProjectArchiveV4(texts)).payload.history?.workbenchTargets[0].target).toEqual(target);
    const history = { ...input.history!, workbenchTargets: [{ conversationId: 'conversation', target: {
      state: 'active', kind: 'episode', projectId: 'P', episodeId: 'deleted-episode' } }] };
    await expect(readProjectArchiveV4(await replaceEntry(texts, 'history.json', history))).rejects.toThrow('不存在');
  });

  it('保留会话所属画布并拒绝指向其他作品的画布', async () => {
    const business: ProjectArchiveBusinessV4 = { project: { id: 'P', name: '普通项目', kind: 'standalone', standaloneCanvasId: 'C',
      storageRoots: [{ id: 'shared', role: 'shared' }] }, episodes: [],
      canvases: [{ id: 'C', projectId: 'P', episodeId: null, storageRootRef: 'shared', nodes: [], edges: [], groups: [] }],
      contents: { project: { projectId: 'P', data: {} }, episodes: [] } };
    const input = await payload(business);
    input.history = { payload: { conversations: [{ id: 'conversation', projectId: 'P', title: '画布会话', titleSource: 'user',
      pinned: false, archived: false, agentMode: 'plan', messageCount: 0, createdAt: 1, updatedAt: 1 }], messages: [], memories: [] },
      workbenchTargets: [], scopes: [{ kind: 'conversation', id: 'conversation', canvasId: 'C' }] };
    const texts = textsOf(await serializeProjectArchiveV4(input, { packageId: 'package', exportedAt: 1 }));
    expect((await readProjectArchiveV4(texts)).payload.history?.scopes).toEqual(input.history.scopes);
    const bad = { ...input.history, scopes: [{ kind: 'conversation', id: 'conversation', canvasId: 'other' }] };
    await expect(readProjectArchiveV4(await replaceEntry(texts, 'history.json', bad))).rejects.toThrow('归属');
  });

  it('已删除画布作用域只接受被 head 明确保留的历史身份', async () => {
    const business = emptySeries(), target = { state: 'retired' as const, kind: 'canvas' as const, projectId: 'P', id: 'old-canvas' };
    const snapshot = buildProjectExchangeSnapshotV2(business, 'lineage', [], [], [target]);
    const head = await createProjectExchangeRevisionV2(snapshot);
    const input: ProjectArchivePayloadV4 = { ...business, exchange: { format: 'ai-canvas-project-exchange', version: 2,
      packageId: 'package', lineageId: 'lineage', head: { canonicalVersion: 2, revisionId: head.revisionId }, revisions: [head], ancestors: [], files: [] },
      history: { payload: { conversations: [{ id: 'conversation', projectId: 'P', title: '已删除画布会话', titleSource: 'user',
        pinned: false, archived: false, agentMode: 'plan', messageCount: 0, createdAt: 1, updatedAt: 1 }], messages: [], memories: [] },
        workbenchTargets: [], scopes: [{ kind: 'conversation', id: 'conversation', canvasId: 'old-canvas', retired: true }] } };
    const texts = textsOf(await serializeProjectArchiveV4(input, { packageId: 'package', exportedAt: 1 }));
    expect((await readProjectArchiveV4(texts)).payload.history?.scopes?.[0]).toMatchObject({ canvasId: 'old-canvas', retired: true });
    const bad = { ...input.history!, scopes: [{ kind: 'conversation', id: 'conversation', canvasId: 'unknown', retired: true }] };
    await expect(readProjectArchiveV4(await replaceEntry(texts, 'history.json', bad))).rejects.toThrow('归属');
  });

  it('支持独立根遮罩/标注、方舟 asset:// 参考与可移植 @asset 正文引用往返', async () => {
    const hash = 'a'.repeat(64);
    const business: ProjectArchiveBusinessV4 = {
      project: {
        id: 'P',
        name: '可移植引用项目',
        kind: 'standalone',
        standaloneCanvasId: 'C',
        storageRoots: [{ id: 'shared', role: 'shared' }, { id: 'canvas-root', role: 'canvas' }],
      },
      episodes: [],
      canvases: [{
        id: 'C',
        projectId: 'P',
        episodeId: null,
        storageRootRef: 'canvas-root',
        nodes: [{
          id: 'n1',
          type: 'ai-video',
          position: { x: 0, y: 0 },
          data: {
            type: 'ai-video',
            relativePath: 'base.png',
            mattingMaskStorageRootRef: 'shared',
            mattingMaskRelativePath: 'mask.png',
            mattingMask: 'mask.png',
            annotationRelativePath: 'anno.png',
            annotation: 'anno.png',
            prompt: '参考 @asset{project:ref.png} 和 @asset{project-root:canvas-root:anno.png}',
            videoReferences: [{
              id: 'volc-1',
              kind: 'volcengine-asset',
              provider: 'volcengine',
              url: 'asset://volc-asset-999',
            }],
          },
        }],
        edges: [],
        groups: [],
      }],
      contents: { project: { projectId: 'P', data: {} }, episodes: [] },
    };
    const media = [{ id: 'm1', kind: 'image' as const, extension: 'png', bytes: 3, sha256: hash }];
    const files = [
      { id: 'F-base', rootRef: 'canvas-root', relativePath: 'base.png', mediaId: 'm1' },
      { id: 'F-mask', rootRef: 'shared', relativePath: 'mask.png', mediaId: 'm1' },
      { id: 'F-anno', rootRef: 'canvas-root', relativePath: 'anno.png', mediaId: 'm1' },
      { id: 'F-ref', rootRef: 'shared', relativePath: 'ref.png', mediaId: 'm1' },
    ];
    const snapshot = buildProjectExchangeSnapshotV2(business, 'lineage', media, files);
    const nodeEntity = snapshot.entities.find((entry) => entry.kind === 'node')!;
    const nodeData = nodeEntity.data.data as Record<string, unknown>;
    expect(nodeData.mattingMaskRelativePath).toBe('exchange-file:F-mask');
    expect(nodeData.annotationRelativePath).toBe('exchange-file:F-anno');
    expect(nodeData.prompt).toBe('参考 @asset{exchange-file:F-ref} 和 @asset{exchange-file:F-anno}');
    expect(nodeEntity.references).toEqual(expect.arrayContaining([
      { kind: 'file', scopeId: 'P', id: 'F-base' },
      { kind: 'file', scopeId: 'P', id: 'F-mask' },
      { kind: 'file', scopeId: 'P', id: 'F-anno' },
      { kind: 'file', scopeId: 'P', id: 'F-ref' },
    ]));

    const head = await createProjectExchangeRevisionV2(snapshot);
    const input: ProjectArchivePayloadV4 = {
      ...business,
      exchange: {
        format: 'ai-canvas-project-exchange',
        version: 2,
        packageId: 'package',
        lineageId: 'lineage',
        head: { canonicalVersion: 2, revisionId: head.revisionId },
        revisions: [head],
        ancestors: [],
        files: [{ mediaId: 'm1', archivePath: 'assets/m1.png' }],
      },
    };
    const assets = [{ path: 'm1.png', bytes: 3, sha256: hash }];
    const texts = textsOf(await serializeProjectArchiveV4(input, { packageId: 'package', exportedAt: 1 }, assets));
    const readBack = await readProjectArchiveV4(texts, assets);
    const decoded = projectArchivePayloadFromSnapshotV2(readBack.snapshot);
    const decodedNode = (decoded.canvases[0].nodes[0] as { data: Record<string, unknown> }).data;
    expect(decodedNode.mattingMaskRelativePath).toBe('mask.png');
    expect(decodedNode.annotationRelativePath).toBe('anno.png');
    expect(decodedNode.prompt).toBe('参考 @asset{project:ref.png} 和 @asset{project-root:canvas-root:anno.png}');
    expect(decodedNode.videoReferences).toMatchObject([{ url: 'asset://volc-asset-999' }]);
  });
});
