import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ selection: vi.fn(), shared: vi.fn(), episode: vi.fn() }));
vi.mock('../../src/services/indexedDb/nativeProjectRepository', () => ({
  readNativeProjectSelection: mocks.selection,
  readNativeProjectContent: mocks.shared,
  readNativeEpisodeContent: mocks.episode,
}));

import { readNativeProjectView } from '../../src/services/nativeProjectNavigation';

const project = { id: 'project', epoch: 3 };
const selectedEpisode = { id: 'episode', revision: 2 };

beforeEach(() => {
  vi.resetAllMocks();
  mocks.selection.mockResolvedValue({ project, episode: selectedEpisode, canvas: { id: 'canvas' }, changeRevision: 7 });
  mocks.shared.mockResolvedValue({ project, content: { script: '共享稿' }, changeRevision: 7 });
  mocks.episode.mockResolvedValue({ project, episode: selectedEpisode, content: { script: '本集稿' }, changeRevision: 7 });
});

describe('新项目单画布视图', () => {
  it('组合相同提交的共享资料与当前分集正文', async () => {
    const view = await readNativeProjectView('project', 'canvas');
    expect(view).toMatchObject({ selection: { canvas: { id: 'canvas' } }, content: { script: '共享稿' },
      episodeContent: { script: '本集稿' } });
    expect(mocks.episode).toHaveBeenCalledWith('project', 'episode', {});
  });

  it('零集剧集不伪造画布或分集正文', async () => {
    mocks.selection.mockResolvedValue({ project, episode: null, canvas: null, changeRevision: 7 });
    expect(await readNativeProjectView('project')).toMatchObject({ selection: { canvas: null }, episodeContent: null });
    expect(mocks.episode).not.toHaveBeenCalled();
  });

  it('任何读取结果属于不同提交时拒绝混合内容', async () => {
    mocks.shared.mockResolvedValueOnce({ project, content: {}, changeRevision: 8 });
    await expect(readNativeProjectView('project')).rejects.toThrow('打开期间发生变化');
    mocks.episode.mockResolvedValueOnce({ project, episode: { ...selectedEpisode, revision: 3 }, content: {}, changeRevision: 7 });
    await expect(readNativeProjectView('project')).rejects.toThrow('打开期间发生变化');
  });

  it('目录分集打开期间输出历史推进版本时，重新读取完整视图且只返回同一个新版本', async () => {
    const beforeRevisionRetry = vi.fn();
    mocks.selection.mockResolvedValueOnce({ project, episode: selectedEpisode, canvas: { id: 'canvas' }, changeRevision: 6 });
    mocks.shared.mockResolvedValueOnce({ project, content: { script: '首次读取' }, changeRevision: 7 });
    mocks.episode.mockResolvedValueOnce({ project, episode: selectedEpisode, content: { script: '旧稿' }, changeRevision: 6 });
    const view = await readNativeProjectView('project', 'canvas', { beforeRevisionRetry });
    expect(view).toMatchObject({ selection: { changeRevision: 7 }, content: { script: '共享稿' }, episodeContent: { script: '本集稿' } });
    expect(beforeRevisionRetry).toHaveBeenCalledOnce();
    for (const reader of Object.values(mocks)) expect(reader).toHaveBeenCalledTimes(2);
  });

  it('目录分集持续有新写入时只重读一次，不返回跨版本内容', async () => {
    mocks.selection.mockResolvedValue({ project, episode: selectedEpisode, canvas: { id: 'canvas' }, changeRevision: 6 });
    await expect(readNativeProjectView('project', 'canvas', { beforeRevisionRetry: vi.fn() })).rejects.toThrow('打开期间发生变化');
    expect(mocks.selection).toHaveBeenCalledTimes(2);
  });

  it('重读前已切走时不再访问原项目', async () => {
    mocks.shared.mockResolvedValueOnce({ project, content: {}, changeRevision: 8 });
    const beforeRevisionRetry = () => { throw new Error('项目切换已取消'); };
    await expect(readNativeProjectView('project', 'canvas', { beforeRevisionRetry })).rejects.toThrow('项目切换已取消');
    expect(mocks.selection).toHaveBeenCalledOnce();
  });

  it('即使新版本读取一致也不能换成另一个画布或接受版本倒退', async () => {
    const options = { beforeRevisionRetry: vi.fn() };
    mocks.selection.mockResolvedValueOnce({ project, episode: selectedEpisode, canvas: { id: 'old' }, changeRevision: 6 });
    await expect(readNativeProjectView('project', 'old', options)).rejects.toThrow('打开期间发生变化');
    mocks.shared.mockResolvedValueOnce({ project, content: {}, changeRevision: 8 });
    await expect(readNativeProjectView('project', 'canvas', options)).rejects.toThrow('打开期间发生变化');
  });

  it('身份异常或非导航读取遇到冲突时仍立即拒绝', async () => {
    const beforeRevisionRetry = vi.fn();
    mocks.episode.mockResolvedValueOnce({ project, episode: { ...selectedEpisode, revision: 3 }, content: {}, changeRevision: 8 });
    await expect(readNativeProjectView('project', 'canvas', { beforeRevisionRetry })).rejects.toThrow('打开期间发生变化');
    mocks.shared.mockResolvedValueOnce({ project, content: {}, changeRevision: 8 });
    await expect(readNativeProjectView('project', 'canvas')).rejects.toThrow('打开期间发生变化');
    expect(beforeRevisionRetry).not.toHaveBeenCalled();
    expect(mocks.selection).toHaveBeenCalledTimes(2);
  });

  it('重读时即使画布编号相同也不能接受已更新的画布版本', async () => {
    const selection = { project, episode: selectedEpisode, canvas: { id: 'canvas' } };
    mocks.selection
      .mockResolvedValueOnce({ ...selection, context: { canvasEpoch: 1, canvasRevision: 3 }, changeRevision: 6 })
      .mockResolvedValueOnce({ ...selection, context: { canvasEpoch: 1, canvasRevision: 4 }, changeRevision: 7 });
    await expect(readNativeProjectView('project', 'canvas', { beforeRevisionRetry: vi.fn() })).rejects.toThrow('打开期间发生变化');
    expect(mocks.selection).toHaveBeenCalledTimes(2);
    expect(mocks.shared).toHaveBeenCalledOnce();
  });
});
