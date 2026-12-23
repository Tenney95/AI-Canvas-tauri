import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { NativeProjectAggregate } from '../../src/services/indexedDb/nativeProjectRepository';

const mocks = vi.hoisted(() => ({
  listNativeProjectIdentities: vi.fn(),
  readNativeProjectIdentityCatalog: vi.fn(),
  readNativeProject: vi.fn(),
}));
vi.mock('../../src/services/indexedDb/nativeProjectRepository', () => ({
  listNativeProjectIdentities: mocks.listNativeProjectIdentities,
  readNativeProjectIdentityCatalog: mocks.readNativeProjectIdentityCatalog,
  readNativeProject: mocks.readNativeProject,
}));

import { listProjectCatalog, readOccupiedProjectIds, resolveProjectModel } from '../../src/services/projectModelRouter';

const native = {
  project: { id: 'native-root', name: '新作品', kind: 'series', createdAt: 1, updatedAt: 1 },
  content: {},
  canvas: null,
  episodes: [{ id: 'native-episode' }],
  episodeContents: [],
  canvases: [{ id: 'native-canvas' }],
} as unknown as NativeProjectAggregate;
const directory = {
  project: native.project,
  episodes: native.episodes,
  episodeIds: ['native-episode'],
  canvasIds: ['native-canvas'],
};

beforeEach(() => {
  vi.clearAllMocks();
  mocks.listNativeProjectIdentities.mockResolvedValue([directory]);
  mocks.readNativeProjectIdentityCatalog.mockResolvedValue({ entries: [directory], unavailableIds: new Set<string>() });
  mocks.readNativeProject.mockResolvedValue(native);
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe('项目只读路由（单轨原生模型）', () => {
  it('目录读取只返回轻量身份，不读取完整画布内容', async () => {
    const result = await listProjectCatalog();
    expect(result).toEqual([{ dataModel: 'native', ...directory }]);
    expect(mocks.readNativeProject).not.toHaveBeenCalled();
  });

  it('启动列表按隔离模式跳过损坏作品，完整目录仍报告错误', async () => {
    mocks.listNativeProjectIdentities.mockRejectedValueOnce(new Error('invalid-membership'));
    mocks.readNativeProjectIdentityCatalog.mockResolvedValue({
      entries: [directory],
      unavailableIds: new Set(['unavailable-project']),
    });
    await expect(listProjectCatalog({ isolateInvalidNativeProjects: true })).resolves.toEqual([
      { dataModel: 'native', ...directory },
    ]);
    await expect(listProjectCatalog()).rejects.toThrow('invalid-membership');
    await expect(resolveProjectModel('unavailable-project')).rejects.toThrow('身份不可用');
    await expect(resolveProjectModel('native-canvas')).resolves.toMatchObject({ dataModel: 'native', target: 'canvas' });
  });

  it('批量核对已占用身份时保留损坏作品的占用，且不加载完整聚合', async () => {
    mocks.readNativeProjectIdentityCatalog.mockResolvedValue({
      entries: [directory],
      unavailableIds: new Set(['quarantined-canvas']),
    });
    await expect(readOccupiedProjectIds(['free', 'native-episode', 'quarantined-canvas', 'free']))
      .resolves.toEqual(new Set(['native-episode', 'quarantined-canvas']));
    expect(mocks.readNativeProjectIdentityCatalog).toHaveBeenCalledOnce();
    expect(mocks.readNativeProject).not.toHaveBeenCalled();
  });

  it.each([['native-root', 'project'], ['native-episode', 'episode'], ['native-canvas', 'canvas']] as const)(
    '解析 %s 时只读取所属作品并核对身份',
    async (id, target) => {
      expect(await resolveProjectModel(id)).toEqual({ dataModel: 'native', target, aggregate: native });
      expect(mocks.readNativeProject).toHaveBeenCalledExactlyOnceWith('native-root');
    },
  );

  it('目录与正文身份在读取期间变化、或存在重复身份时失败关闭', async () => {
    mocks.readNativeProject.mockResolvedValueOnce({ ...native, canvases: [] });
    await expect(resolveProjectModel('native-root')).rejects.toThrow('读取期间变化');
    mocks.readNativeProject.mockResolvedValueOnce({
      ...native,
      episodes: [{ ...native.episodes[0], name: '更新后的分集' }],
    });
    await expect(resolveProjectModel('native-root')).rejects.toThrow('读取期间变化');
    mocks.readNativeProjectIdentityCatalog.mockResolvedValueOnce({
      entries: [directory, directory],
      unavailableIds: new Set(),
    });
    await expect(resolveProjectModel('native-root')).rejects.toThrow('身份重复');
  });

  it('记录不存在时返回 missing', async () => {
    mocks.readNativeProjectIdentityCatalog.mockResolvedValue({ entries: [], unavailableIds: new Set<string>() });
    await expect(resolveProjectModel('missing-id')).resolves.toEqual({ dataModel: 'missing' });
    await expect(resolveProjectModel('   ')).rejects.toThrow('项目身份无效');
  });
});
