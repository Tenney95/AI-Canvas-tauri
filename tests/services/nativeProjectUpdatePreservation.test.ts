/** 只验证本机字段保留的纯函数；不访问真实项目。 */
import { describe, expect, it } from 'vitest';
import { preserveNativeUpdateFields } from '../../src/services/nativeProjectUpdatePreservation';
import type { ProjectExchangeEntityV2, ProjectExchangeSnapshotV2 } from '../../src/types/projectArchiveV4';
import type { ProjectModelTransferAggregate, ProjectModelTransferCapture, ProjectModelTransferExchange } from '../../src/types/projectModelTransfer';
import { buildShotlistRowMentionId } from '../../src/types/shotlist';

const entity = (kind: ProjectExchangeEntityV2['kind'], scopeId: string, id: string, data: ProjectExchangeEntityV2['data']): ProjectExchangeEntityV2 =>
  ({ kind, scopeId, id, data, references: [] });
const snapshot = (entities: ProjectExchangeEntityV2[], media: ProjectExchangeSnapshotV2['media'] = []): ProjectExchangeSnapshotV2 =>
  ({ format: 'ai-canvas-project-snapshot', canonicalVersion: 2, lineageId: 'lineage', rootProjectId: 'project',
    complete: true, entities, media, historicalTargets: [] });
const exchange = { identities: [{ kind: 'canvas', sourceId: 'logical-canvas', localId: 'local-canvas' }] } as unknown as ProjectModelTransferExchange;
function fixture(before: unknown, after: unknown, content: unknown = {}): {
  expected: ProjectModelTransferCapture; next: ProjectModelTransferAggregate;
} {
  const canvas = { id: 'local-canvas', nodes: [before], edges: [], groups: [] };
  const aggregate = { project: { id: 'project' }, content, canvases: [canvas], episodes: [], episodeContents: [] };
  return { expected: { aggregate } as unknown as ProjectModelTransferCapture,
    next: { ...structuredClone(aggregate), canvases: [{ ...canvas, nodes: [after] }] } as unknown as ProjectModelTransferAggregate };
}

describe('新项目更新保留本机字段', () => {
  it('分镜父实体不变但子行内容变化时，保留新行内容，不覆盖为旧节点', () => {
    const before = { id: 'sheet', data: { shotlistRows: [{ id: 'row', description: '旧镜头' }] } };
    const after = { id: 'sheet', data: { shotlistRows: [{ id: 'row', description: '新镜头' }] } };
    const parent = entity('node', 'logical-canvas', 'sheet', { data: {}, shotlistRowsIds: ['row'] });
    const oldRow = entity('shot', 'logical-canvas', 'row', { description: '旧镜头' });
    const newRow = entity('shot', 'logical-canvas', 'row', { description: '新镜头' });
    const { expected, next } = fixture(before, after);
    preserveNativeUpdateFields(expected, next, snapshot([parent, oldRow]), snapshot([parent, newRow]), exchange);
    expect(next.canvases[0].nodes[0]).toEqual(after);
  });

  it('子行引用的文件字节变化时不能复用旧节点掩盖变化', () => {
    const before = { id: 'sheet', data: { shotlistRows: [{ id: 'row', relativePath: 'old.png', pollTaskId: 'old-task' }] } };
    const after = { id: 'sheet', data: { shotlistRows: [{ id: 'row', relativePath: 'new.png' }] } };
    const parent = entity('node', 'logical-canvas', 'sheet', { data: {}, shotlistRowsIds: ['row'] });
    const row = entity('shot', 'logical-canvas', 'row', { relativePath: 'exchange-file:file' });
    const file = entity('file', 'project', 'file', { mediaId: 'media' });
    const oldMedia = { id: 'media', kind: 'image' as const, extension: 'png', bytes: 2, sha256: 'a'.repeat(64) };
    const newMedia = { ...oldMedia, sha256: 'b'.repeat(64) };
    const { expected, next } = fixture(before, after);
    expect(() => preserveNativeUpdateFields(expected, next, snapshot([parent, row, file], [oldMedia]),
      snapshot([parent, row, file], [newMedia]), exchange)).toThrow();
  });

  it('共享素材父 ID 不变但子实体变化时，不覆盖所选更新', () => {
    const before = { dramaAssets: { scenes: [{ id: 'scene', name: '旧场景' }] } };
    const after = { dramaAssets: { scenes: [{ id: 'scene', name: '新场景' }] } };
    const { expected, next } = fixture({ id: 'node' }, { id: 'node' }, before);
    next.content = after as unknown as ProjectModelTransferAggregate['content'];
    const project = entity('project', 'project', 'project', { content: { dramaAssets: {} }, scenesIds: ['scene'] });
    const node = entity('node', 'logical-canvas', 'node', {});
    const oldScene = entity('scene', 'project', 'scene', { name: '旧场景' });
    const newScene = entity('scene', 'project', 'scene', { name: '新场景' });
    preserveNativeUpdateFields(expected, next, snapshot([project, node, oldScene]), snapshot([project, node, newScene]), exchange);
    expect(next.content).toEqual(after);
  });

  it('两份素材均在场且字节未变时，仍采用所选节点的新素材绑定', () => {
    const oldNode = { id: 'image', data: { relativePath: 'imports/a.png', imageUrl: 'imports/a.png', assetId: 'old-index' } };
    const newNode = { id: 'image', data: { relativePath: 'imports/b.png', imageUrl: 'imports/b.png' } };
    const files = ['a', 'b'].map((id) => entity('file', 'project', id, { mediaId: `media-${id}` }));
    const media = ['a', 'b'].map((id) => ({ id: `media-${id}`, kind: 'image' as const, extension: 'png', bytes: 8, sha256: id.repeat(64) }));
    const representation = (id: string) => snapshot([
      entity('node', 'logical-canvas', 'image', { data: { relativePath: `exchange-file:${id}`, imageUrl: `exchange-file:${id}` } }),
      ...files,
    ], media);
    const { expected, next } = fixture(oldNode, structuredClone(newNode));
    preserveNativeUpdateFields(expected, next, representation('a'), representation('b'), exchange);
    expect(next.canvases[0].nodes[0]).toEqual(newNode);
  });

  it('没有素材的文本节点保留选中的正文及公开字段删除', () => {
    const oldNode = { id: 'text', data: { output: '旧稿正文', caption: '删去的说明' } };
    const newNode = { id: 'text', data: { output: '新稿正文' } };
    const { expected, next } = fixture(oldNode, structuredClone(newNode));
    const before = snapshot([entity('node', 'logical-canvas', 'text', { data: oldNode.data })]);
    const after = snapshot([entity('node', 'logical-canvas', 'text', { data: newNode.data })]);
    preserveNativeUpdateFields(expected, next, before, after, exchange);
    expect(next.canvases[0].nodes[0]).toEqual(newNode);
  });

  it('只移除所选快照明确删除的场景参考图', () => {
    const keep = { id: 'keep', prompt: '保留参考图' };
    const remove = { id: 'remove', prompt: '删除参考图' };
    const library = (referenceImages: Array<typeof keep>) => ({ dramaAssets: { scenes: [{ id: 'scene', referenceImages }] } });
    const { expected, next } = fixture({ id: 'node' }, { id: 'node' }, library([keep, remove]));
    const newContent = library([keep]);
    next.content = structuredClone(newContent) as unknown as ProjectModelTransferAggregate['content'];
    const project = entity('project', 'project', 'project', { content: { dramaAssets: {} }, scenesIds: ['scene'] });
    const node = entity('node', 'logical-canvas', 'node', {});
    const entry = entity('referenceImage', 'project', keep.id, { prompt: keep.prompt });
    const representation = (ids: string[]) => [project, node, entry, entity('scene', 'project', 'scene', { referenceImagesIds: ids })];
    const local = snapshot([...representation([keep.id, remove.id]), entity('referenceImage', 'project', remove.id, { prompt: remove.prompt })]);
    const selected = snapshot(representation([keep.id]));
    preserveNativeUpdateFields(expected, next, local, selected, exchange);
    expect(next.content).toEqual(newContent);
  });

  it('按分镜表比较归档别名，并把选中的镜头和引用映回本机身份', () => {
    const alias = 'archived-shot-other-table';
    const mention = (row: string) => `@{${buildShotlistRowMentionId('second', row)}:第二表镜头}`;
    const table = (id: string, row: string, description: string) => ({ id, data: { shotlistRows: [{ id: row, description }] } });
    const oldFirst = table('first', 'row', '第一表镜头');
    const oldSecond = table('second', 'row', '第二表原稿');
    const { expected, next } = fixture(oldFirst, structuredClone(oldFirst), { script: mention('row') });
    expected.aggregate.project.kind = 'standalone';
    next.project.kind = 'standalone';
    expected.aggregate.canvases[0].nodes.push(oldSecond, { id: 'text', data: { prompt: '看 ' + mention('row') } });
    next.canvases[0].nodes.push(table('second', alias, '第二表新稿'), { id: 'text', data: { prompt: '参照 ' + mention(alias) } });
    next.content.script = '新正文 ' + mention(alias);
    const representation = (description: string, prompt: string, script: string) => snapshot([
      entity('project', 'project', 'project', { content: { script } }),
      entity('node', 'logical-canvas', 'first', { data: {}, shotlistRowsIds: ['row'] }),
      entity('node', 'logical-canvas', 'second', { data: {}, shotlistRowsIds: [alias] }),
      entity('node', 'logical-canvas', 'text', { data: { prompt } }),
      entity('shot', 'logical-canvas', 'row', { description: '第一表镜头' }),
      entity('shot', 'logical-canvas', alias, { description }),
    ]);
    preserveNativeUpdateFields(expected, next, representation('第二表原稿', '看 ' + mention(alias), mention(alias)),
      representation('第二表新稿', '参照 ' + mention(alias), '新正文 ' + mention(alias)), exchange);
    expect(next.canvases[0].nodes).toEqual([
      oldFirst, table('second', 'row', '第二表新稿'), { id: 'text', data: { prompt: '参照 ' + mention('row') } },
    ]);
    expect(next.content.script).toBe('新正文 ' + mention('row'));
  });

  it('幸存节点的未知本机字段和活动状态仍不能随公开编辑丢失', () => {
    const before = snapshot([entity('node', 'logical-canvas', 'node', { data: { prompt: '旧', status: 'idle' } })]);
    const after = snapshot([entity('node', 'logical-canvas', 'node', { data: { prompt: '新', status: 'idle' } })]);
    for (const local of [{ customLocalState: 42 }, { status: 'running' }, { filePath: 'C:/别处/asset.png' }]) {
      const { expected, next } = fixture({ id: 'node', data: { prompt: '旧', ...local } }, { id: 'node', data: { prompt: '新', status: 'idle' } });
      expect(() => preserveNativeUpdateFields(expected, next, before, after, exchange)).toThrow(/未修改项目|原项目未改变/);
    }
  });

  it('画布节点仅更新提示词且已生成图片字节不变时，保留 node 与 node.data 内的本机路径、素材身份与生成元数据', () => {
    const before = {
      id: 'node-setup-scene-001',
      selected: false,
      measured: { width: 360, height: 240 },
      data: {
        prompt: '旧提示词',
        status: 'success',
        relativePath: 'imports/scene.png',
        filePath: '/local/scene.png',
        assetId: 'asset-scene-1',
        imageUrl: 'asset://localhost/scene.png',
        output: 'asset://localhost/scene.png',
        generationStartedAt: 1796643886000,
        mediaVersion: 2,
        artifactId: 'art-1',
        mediaTaskState: 'completed',
      },
    };
    const after = {
      id: 'node-setup-scene-001',
      data: {
        prompt: '@drama{char-003:座钟} 新提示词',
        status: 'success',
        relativePath: 'imports/scene.png',
      },
    };
    const file = entity('file', 'project', 'file-1', { mediaId: 'media-1' });
    const media = { id: 'media-1', kind: 'image' as const, extension: 'png', bytes: 8, sha256: 'c'.repeat(64) };
    const oldNode = entity('node', 'logical-canvas', 'node-setup-scene-001', { data: { prompt: '旧提示词', relativePath: 'exchange-file:file-1' } });
    const newNode = entity('node', 'logical-canvas', 'node-setup-scene-001', { data: { prompt: '@drama{char-003:座钟} 新提示词', relativePath: 'exchange-file:file-1' } });
    const { expected, next } = fixture(before, after);
    preserveNativeUpdateFields(expected, next, snapshot([oldNode, file], [media]), snapshot([newNode, file], [media]), exchange);
    expect(next.canvases[0].nodes[0]).toEqual({
      id: 'node-setup-scene-001',
      selected: false,
      measured: { width: 360, height: 240 },
      data: {
        prompt: '@drama{char-003:座钟} 新提示词',
        status: 'success',
        relativePath: 'imports/scene.png',
        filePath: '/local/scene.png',
        assetId: 'asset-scene-1',
        imageUrl: 'asset://localhost/scene.png',
        output: 'asset://localhost/scene.png',
        generationStartedAt: 1796643886000,
        mediaVersion: 2,
        artifactId: 'art-1',
        mediaTaskState: 'completed',
      },
    });
  });
});
