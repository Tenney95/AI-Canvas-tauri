/** 只验证本机字段保留的纯函数；不访问真实项目。 */
import { describe, expect, it } from 'vitest';
import {
  NativeUpdateDataLossConfirmationError,
  preserveNativeUpdateFields,
} from '../../src/services/nativeProjectUpdatePreservation';
import type { ProjectExchangeEntityV2, ProjectExchangeSnapshotV2 } from '../../src/types/projectArchiveV4';
import type { ProjectModelTransferAggregate, ProjectModelTransferCapture, ProjectModelTransferExchange } from '../../src/types/projectModelTransfer';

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

  it('更新把节点切换到另一个媒体文件时，不把旧本机媒体路径盖回新素材，同时保留 UI 视图字段', () => {
    const before = {
      id: 'node-img',
      selected: true,
      measured: { width: 300, height: 200 },
      data: {
        prompt: '旧提示词',
        relativePath: 'imports/old.png',
        filePath: '/local/old.png',
        assetId: 'asset-old',
        imageUrl: 'asset://localhost/local/old.png',
        output: 'asset://localhost/local/old.png',
      },
    };
    const after = {
      id: 'node-img',
      data: {
        prompt: '新提示词',
        relativePath: 'imports/new.png',
        imageUrl: 'imports/new.png',
      },
    };
    const fileA = entity('file', 'project', 'file-a', { mediaId: 'media-a' });
    const fileB = entity('file', 'project', 'file-b', { mediaId: 'media-b' });
    const mediaA = { id: 'media-a', kind: 'image' as const, extension: 'png', bytes: 4, sha256: 'a'.repeat(64) };
    const mediaB = { id: 'media-b', kind: 'image' as const, extension: 'png', bytes: 8, sha256: 'b'.repeat(64) };
    const oldNode = entity('node', 'logical-canvas', 'node-img', { data: { prompt: '旧提示词', relativePath: 'exchange-file:file-a' } });
    const newNode = entity('node', 'logical-canvas', 'node-img', { data: { prompt: '新提示词', relativePath: 'exchange-file:file-b' } });
    const { expected, next } = fixture(before, after);
    preserveNativeUpdateFields(expected, next, snapshot([oldNode, fileA], [mediaA]), snapshot([newNode, fileB], [mediaB]), exchange);
    expect(next.canvases[0].nodes[0]).toEqual({
      id: 'node-img',
      selected: true,
      measured: { width: 300, height: 200 },
      data: {
        prompt: '新提示词',
        relativePath: 'imports/new.png',
        imageUrl: 'imports/new.png',
      },
    });
  });

  it('更新合法删除公开字段或角色参考图时放行，不误报字段丢失', () => {
    const before = {
      id: 'node-note',
      data: { prompt: '待清空提示词', label: '节点' },
    };
    const after = {
      id: 'node-note',
      data: { label: '节点' },
    };
    const oldNode = entity('node', 'logical-canvas', 'node-note', { data: { prompt: '待清空提示词', label: '节点' } });
    const newNode = entity('node', 'logical-canvas', 'node-note', { data: { label: '节点' } });
    const { expected, next } = fixture(before, after, {
      dramaAssets: {
        characters: [{ id: 'c1', name: '角色', referenceImages: [{ id: 'r1', relativePath: 'a.png' }, { id: 'r2', relativePath: 'b.png' }] }],
      },
    });
    next.content = {
      dramaAssets: {
        characters: [{ id: 'c1', name: '角色', referenceImages: [{ id: 'r1', relativePath: 'a.png' }] }],
      },
    } as unknown as ProjectModelTransferAggregate['content'];
    const projectBefore = entity('project', 'project', 'project', { content: { dramaAssets: {} }, charactersIds: ['c1'] });
    const projectAfter = entity('project', 'project', 'project', { content: { dramaAssets: {} }, charactersIds: ['c1'] });
    const charBefore = entity('character', 'project', 'c1', { name: '角色', referenceImagesIds: ['r1', 'r2'] });
    const charAfter = entity('character', 'project', 'c1', { name: '角色', referenceImagesIds: ['r1'] });
    const ref1 = entity('referenceImage', 'project', 'r1', { relativePath: 'exchange-file:f1' });
    const ref2 = entity('referenceImage', 'project', 'r2', { relativePath: 'exchange-file:f2' });
    const f1 = entity('file', 'project', 'f1', { mediaId: 'm1' });
    const f2 = entity('file', 'project', 'f2', { mediaId: 'm2' });
    const m1 = { id: 'm1', kind: 'image' as const, extension: 'png', bytes: 2, sha256: '1'.repeat(64) };
    const m2 = { id: 'm2', kind: 'image' as const, extension: 'png', bytes: 3, sha256: '2'.repeat(64) };
    preserveNativeUpdateFields(
      expected,
      next,
      snapshot([projectBefore, oldNode, charBefore, ref1, ref2, f1, f2], [m1, m2]),
      snapshot([projectAfter, newNode, charAfter, ref1, f1], [m1]),
      exchange,
    );
    expect(next.canvases[0].nodes[0]).toEqual(after);
    expect((next.content as unknown as { dramaAssets: { characters: Array<{ referenceImages: unknown[] }> } }).dramaAssets.characters[0].referenceImages).toHaveLength(1);
  });

  it('存在未授权的列表项或普通字段移除时收集完整明细，用户确认对应条目后放行', () => {
    const before = {
      id: 'node-note',
      data: {
        label: '分镜卡片',
        prompt: '旧提示词',
        customNote: '本机临时批注',
        tags: [{ id: 't1', name: '保留标签' }, { id: 't2', name: '待移除标签' }],
      },
    };
    const after = {
      id: 'node-note',
      data: {
        label: '分镜卡片',
        prompt: '新提示词',
        tags: [{ id: 't1', name: '保留标签' }],
      },
    };
    const oldNode = entity('node', 'logical-canvas', 'node-note', { data: { label: '分镜卡片', prompt: '旧提示词' } });
    const newNode = entity('node', 'logical-canvas', 'node-note', { data: { label: '分镜卡片', prompt: '新提示词' } });
    const { expected, next } = fixture(before, after);

    let caught: unknown;
    try {
      preserveNativeUpdateFields(expected, next, snapshot([oldNode]), snapshot([newNode]), exchange);
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(NativeUpdateDataLossConfirmationError);
    const warnings = (caught as NativeUpdateDataLossConfirmationError).warnings;
    expect(warnings).toHaveLength(2);
    expect(warnings.map((item) => item.kind)).toEqual(['field-removed', 'list-item-removed']);
    expect(warnings[0]).toMatchObject({ scope: '画布 · 画布节点「分镜卡片 (node-note)」', path: 'data.customNote', detail: '本机临时批注' });
    expect(warnings[1]).toMatchObject({ path: 'data.tags[t2]', detail: '待移除标签 (t2)' });

    // 仅确认部分条目时仍继续拦截
    expect(() => preserveNativeUpdateFields(expected, next, snapshot([oldNode]), snapshot([newNode]), exchange, {
      confirmedDropIds: [warnings[0].id],
    })).toThrow(NativeUpdateDataLossConfirmationError);

    // 确认全部明细条目后允许继续应用
    expect(() => preserveNativeUpdateFields(expected, next, snapshot([oldNode]), snapshot([newNode]), exchange, {
      confirmedDropIds: warnings.map((item) => item.id),
    })).not.toThrow();
  });

  it('包含活跃任务或密钥的高危字段丢失不可通过确认列表绕过', () => {
    const before = {
      id: 'node-gen',
      data: {
        label: '生成节点',
        prompt: '旧提示词',
        tags: [{ id: 't1', pollTaskId: 'active-poll-1' }],
      },
    };
    const after = {
      id: 'node-gen',
      data: { label: '生成节点', prompt: '新提示词', tags: [] },
    };
    const oldNode = entity('node', 'logical-canvas', 'node-gen', { data: { label: '生成节点', prompt: '旧提示词' } });
    const newNode = entity('node', 'logical-canvas', 'node-gen', { data: { label: '生成节点', prompt: '新提示词' } });
    const { expected, next } = fixture(before, after);
    try {
      preserveNativeUpdateFields(expected, next, snapshot([oldNode]), snapshot([newNode]), exchange, {
        confirmedDropIds: ['list-item-removed|canvas:logical-canvas:node:node-gen|data.tags[t1]'],
      });
      throw new Error('应当阻止');
    } catch (error) {
      expect(error).not.toBeInstanceOf(NativeUpdateDataLossConfirmationError);
      expect(error instanceof Error ? error.message : '').toContain('未修改项目');
    }
  });
});
