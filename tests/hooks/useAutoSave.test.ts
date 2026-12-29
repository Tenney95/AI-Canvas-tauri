/**
 * useAutoSave — 回归测试：useAutoSave node data tracking。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Node } from '@xyflow/react';
import type { BaseNodeData } from '../../src/types';

const driver = vi.hoisted(() => ({
  effects: [] as Array<() => void | (() => void)>,
  pending: vi.fn(async (_projectId: string) => [] as import('../../src/services/indexedDb/mediaRelocations').MediaRelocation[]),
  directory: vi.fn(async (id: string) => `D:/data/${id}`),
  move: vi.fn(async (path: string | undefined, dir: string, folder: string | null) => {
    if (!path) return null;
    const name = path.replaceAll('\\', '/').split('/').pop();
    const target = `${dir}/${folder ? `${folder}/` : ''}${name}`;
    return path === target ? null : target;
  }),
  finish: vi.fn(async () => undefined),
  waitForSaves: vi.fn(async (_projectId: string) => true),
  invoke: vi.fn(async (_command: string, _args?: unknown): Promise<unknown> => undefined),
  manualSaveListeners: new Set<(projectId: string) => void>(),
}));

vi.mock('@tauri-apps/api/core', async (original) => ({
  ...await original<typeof import('@tauri-apps/api/core')>(),
  invoke: driver.invoke,
}));

// 在 Node 环境驱动 effect 生命周期；Hook 和分组 Store 使用生产实现。
vi.mock('react', async (original) => ({
  ...await original<typeof import('react')>(),
  useRef: <T,>(value: T) => ({ current: value }),
  useEffect: (effect: () => void | (() => void)) => { driver.effects.push(effect); },
}));
vi.mock('../../src/services/fileService', async (original) => ({
  ...await original<typeof import('../../src/services/fileService')>(),
  getProjectDataDir: driver.directory,
  moveProjectFileToFolder: driver.move,
  finishProjectFileRelocation: driver.finish,
  getAssetUrlFromPath: vi.fn(async (path: string) => `asset://${path}`),
  ensureGroupFolder: vi.fn(async () => null),
  removeEmptyProjectGroupFolder: vi.fn(async () => undefined),
}));
vi.mock('../../src/services/indexedDb/mediaRelocations', async (original) => ({
  ...await original<typeof import('../../src/services/indexedDb/mediaRelocations')>(),
  pendingMediaRelocations: driver.pending,
  persistMediaRelocation: vi.fn(async () => undefined),
  completeMediaRelocation: vi.fn(async () => undefined),
}));
vi.mock('../../src/store/store.projects', async (original) => ({
  ...await original<typeof import('../../src/store/store.projects')>(),
  waitForPendingProjectSaves: driver.waitForSaves,
  subscribeManualProjectSaveSuccess: (listener: (projectId: string) => void) => {
    driver.manualSaveListeners.add(listener);
    return () => { driver.manualSaveListeners.delete(listener); };
  },
}));

import {
  captureNodeDataReferences,
  hasNodeDataReferenceChanges,
  flushPendingAutoSave,
  useAutoSave as mountAutoSave,
} from '../../src/hooks/useAutoSave';
import { useAppStore, withLiveNamedImageMoveFence } from '../../src/store/useAppStore';
import { createNodeFileDeletionContext } from '../../src/store/store.nodes';
import { deleteNodeFiles, PROJECT_DISK_CHANGED_EVENT, stageDeletedNativeGeneratedMedia } from '../../src/services/fileService';
import * as fsCore from '../../src/services/fs/core';
import * as nativeTrash from '../../src/services/fs/nativeNodeTrash';

let cleanup: (() => void) | undefined;
const mediaNode = (): Node<BaseNodeData> => ({
  id: 'a', type: 'ai-image', position: { x: 0, y: 0 },
  data: { label: 'a', type: 'ai-image', filePath: 'D:/data/p1/a.png', imageUrl: 'asset://D:/data/p1/a.png' },
});
function mount() {
  mountAutoSave();
  const effect = driver.effects.pop()!;
  cleanup = effect() || undefined;
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal('window', new EventTarget());
  vi.clearAllMocks();
  driver.effects = [];
  driver.manualSaveListeners.clear();
  driver.pending.mockReset().mockResolvedValue([]);
  driver.waitForSaves.mockReset().mockResolvedValue(true);
  driver.invoke.mockReset().mockResolvedValue(undefined);
  useAppStore.setState(useAppStore.getInitialState(), true);
  useAppStore.setState({ currentProjectId: 'p1', projectLoadStatus: 'ready',
    projects: [{ id: 'p1', name: '项目一', createdAt: 1, updatedAt: 1 }, { id: 'p2', name: '项目二', createdAt: 1, updatedAt: 1 }], nodes: [mediaNode()],
    saveCurrentProjectSilent: vi.fn(async () => 'p1') });
});
afterEach(async () => {
  cleanup?.();
  cleanup = undefined;
  await vi.advanceTimersByTimeAsync(0);
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('useAutoSave node data tracking', () => {
  it('detects immutable node content updates', () => {
    const originalData = { label: '原内容', output: '第一版' };
    const baseline = captureNodeDataReferences([{ id: 'node-1', data: originalData }]);

    expect(hasNodeDataReferenceChanges([
      { id: 'node-1', data: { ...originalData, output: '第二版' } },
    ], baseline)).toBe(true);
  });

  it('ignores node wrapper changes when data is unchanged', () => {
    const data = { label: '文本节点', output: '内容' };
    const baseline = captureNodeDataReferences([{ id: 'node-1', data }]);

    expect(hasNodeDataReferenceChanges([{ id: 'node-1', data }], baseline)).toBe(false);
  });

  it('detects added nodes', () => {
    const baseline = captureNodeDataReferences([]);

    expect(hasNodeDataReferenceChanges([
      { id: 'node-1', data: { label: '新节点' } },
    ], baseline)).toBe(true);
  });
});

describe('useAutoSave with the group file Store', () => {
  const context = { kind: 'canvas', schemaVersion: 2, modelGeneration: 1, runtimeEpoch: 'fixture', projectId: 'owner',
    projectEpoch: 0, canvasId: 'p1', canvasRevision: 0, canvasEpoch: 0, episodeId: null } as const;

  function startAttachmentCheck(removed: Node<BaseNodeData>, fail = false) {
    let finish!: () => void;
    const wait = new Promise<void>((resolve) => { finish = resolve; });
    vi.spyOn(nativeTrash, 'createNativeNodeTrashGuard').mockImplementationOnce(async () => {
      await wait;
      if (fail) throw new Error('引用读取失败');
      return { references: new Set([removed.data.filePath!]), chatImagePaths: new Map(), isCurrent: async () => true };
    });
    const scope = createNodeFileDeletionContext(useAppStore.getState, [removed], new Set([removed.id]), 'p1');
    const operation = deleteNodeFiles([removed.data], new Set(), 'p1', [], scope);
    return async () => { finish(); await operation; };
  }

  it('打开后的首次归档等切换结束，即使节点引用没有变化也只执行一次', async () => {
    useAppStore.setState({ currentProjectId: null, nodes: [] });
    mount();
    useAppStore.setState({ switchingProjectName: '项目一' });
    useAppStore.setState({ currentProjectId: 'p1', projectExecutionContext: context, nodes: [mediaNode()] });
    await vi.advanceTimersByTimeAsync(0);
    expect(driver.pending).not.toHaveBeenCalled();

    useAppStore.setState({ switchingProjectName: null });
    await vi.advanceTimersByTimeAsync(0);
    expect(driver.pending).toHaveBeenCalledExactlyOnceWith('p1');
    useAppStore.setState({ switchingProjectName: '取消切换' });
    useAppStore.setState({ switchingProjectName: null });
    await vi.advanceTimersByTimeAsync(4000);
    expect(driver.pending).toHaveBeenCalledOnce();
    expect(useAppStore.getState().saveCurrentProjectSilent).not.toHaveBeenCalled();
  });

  it('挂载时在加载或新建流程中，等画布就绪和导航结束再归档', async () => {
    useAppStore.setState({ isCreatingProject: true, projectLoadStatus: 'loading', projectExecutionContext: null });
    mount();
    useAppStore.setState({ projectLoadStatus: 'ready' });
    useAppStore.setState({ projectExecutionContext: context });
    await vi.advanceTimersByTimeAsync(2000);
    expect(driver.pending).not.toHaveBeenCalled();
    useAppStore.setState({ isCreatingProject: false });
    await vi.advanceTimersByTimeAsync(0);
    expect(driver.pending).toHaveBeenCalledExactlyOnceWith('p1');
  });

  it('新建空画布没有待恢复的文件，首个编辑仍按两秒窗口同步', async () => {
    useAppStore.setState({ currentProjectId: null, nodes: [] });
    mount();
    useAppStore.setState({ isCreatingProject: true });
    useAppStore.setState({ currentProjectId: 'p1', projectExecutionContext: context });
    useAppStore.setState({ isCreatingProject: false });
    useAppStore.setState({ nodes: [mediaNode()] });
    await vi.advanceTimersByTimeAsync(1999);
    expect(driver.pending).not.toHaveBeenCalled();
    expect(useAppStore.getState().saveCurrentProjectSilent).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(driver.pending).toHaveBeenCalledExactlyOnceWith('p1');
    expect(useAppStore.getState().saveCurrentProjectSilent).toHaveBeenCalledOnce();
  });

  it('快速切换只为最后打开的画布恢复文件，等待期间的编辑仍需保存', async () => {
    useAppStore.setState({ currentProjectId: null, nodes: [] });
    mount();
    useAppStore.setState({ currentProjectId: 'p2', switchingProjectName: '项目二' });
    useAppStore.setState({ currentProjectId: 'p1', switchingProjectName: '项目一', nodes: [mediaNode()] });
    useAppStore.getState().updateNodeDataTransient('a', { output: '新内容' });
    useAppStore.setState({ switchingProjectName: null });
    await vi.advanceTimersByTimeAsync(0);
    expect(driver.pending).toHaveBeenCalledExactlyOnceWith('p1');
    expect(useAppStore.getState().saveCurrentProjectSilent).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(2000);
    expect(useAppStore.getState().saveCurrentProjectSilent).toHaveBeenCalledOnce();
  });

  it.each(['readonly', 'error', 'home'] as const)('打开时进入 %s 不执行尚未开始的文件补写', async (reason) => {
    const syncGroupFiles = vi.fn(async () => {});
    useAppStore.setState({ currentProjectId: null, syncGroupFiles });
    mount();
    useAppStore.setState({ currentProjectId: 'p1', switchingProjectName: '项目一' });
    if (reason === 'home') useAppStore.setState({ currentProjectId: null });
    else useAppStore.setState({ projectLoadStatus: reason, projectExecutionContext: null });
    useAppStore.setState({ switchingProjectName: null });
    await vi.advanceTimersByTimeAsync(4000);
    expect(syncGroupFiles).not.toHaveBeenCalled();
    expect(useAppStore.getState().saveCurrentProjectSilent).not.toHaveBeenCalled();
  });

  it('普通附件回收核验全部结束后，才合并保存新编辑和磁盘变化', async () => {
    useAppStore.setState({ projectExecutionContext: context });
    const save = vi.mocked(useAppStore.getState().saveCurrentProjectSilent);
    mount();
    vi.spyOn(fsCore, 'getNativeProjectOwner').mockReturnValue('owner');
    vi.spyOn(fsCore, 'getProjectDataDir').mockResolvedValue('D:/data/p1');
    const first = startAttachmentCheck(mediaNode());
    const second = startAttachmentCheck({ ...mediaNode(), id: 'b' }, true);
    useAppStore.setState({ nodes: [{ ...mediaNode(), id: 'kept' }] });
    window.dispatchEvent(new Event(PROJECT_DISK_CHANGED_EVENT));
    try {
      await vi.advanceTimersByTimeAsync(2000);
      expect(nativeTrash.createNativeNodeTrashGuard).toHaveBeenCalledTimes(2);
      expect(save).not.toHaveBeenCalled();
      await expect(flushPendingAutoSave('p1')).resolves.toBe(false);
      await second();
      useAppStore.getState().updateNodeDataTransient('kept', { output: '最终稿' });
      await vi.advanceTimersByTimeAsync(2000);
      expect(save).not.toHaveBeenCalled();
    } finally {
      await Promise.all([first(), second()]);
    }
    await vi.advanceTimersByTimeAsync(4000);
    expect(save).toHaveBeenCalledOnce();
    expect(useAppStore.getState().nodes[0].data.output).toBe('最终稿');
  });

  it('普通附件回收核验不阻塞重开后的同一画布保存', async () => {
    useAppStore.setState({ projectExecutionContext: context });
    const save = vi.mocked(useAppStore.getState().saveCurrentProjectSilent);
    mount();
    vi.spyOn(fsCore, 'getNativeProjectOwner').mockReturnValue('owner');
    vi.spyOn(fsCore, 'getProjectDataDir').mockResolvedValue('D:/data/p1');
    const finish = startAttachmentCheck(mediaNode());
    try {
      await expect(flushPendingAutoSave('p1')).resolves.toBe(false);
      useAppStore.setState({ projectExecutionContext: { ...context, runtimeEpoch: 'reopened' }, nodes: [] });
      await vi.advanceTimersByTimeAsync(2000);
      expect(save).toHaveBeenCalledOnce();
    } finally {
      await finish();
    }
  });

  it('无自有文件的删除无需等普通附件回收核验', async () => {
    useAppStore.setState({ projectExecutionContext: context });
    const save = vi.mocked(useAppStore.getState().saveCurrentProjectSilent);
    mount();
    vi.spyOn(fsCore, 'getNativeProjectOwner').mockReturnValue('owner');
    const guard = vi.spyOn(nativeTrash, 'createNativeNodeTrashGuard');
    const scope = createNodeFileDeletionContext(useAppStore.getState, [], new Set(['note']), 'p1');
    const deletion = deleteNodeFiles([{}], new Set(), 'p1', [], scope);
    useAppStore.setState({ nodes: [] });
    await expect(flushPendingAutoSave('p1')).resolves.toBe(true);
    await deletion;
    expect(guard).not.toHaveBeenCalled();
    expect(save).toHaveBeenCalledOnce();
  });

  it('文件移动中不竞争写库，结束后保存合并的编辑和磁盘通知', async () => {
    useAppStore.setState({ projectExecutionContext: context });
    const save = vi.mocked(useAppStore.getState().saveCurrentProjectSilent);
    mount();
    useAppStore.getState().updateNodeDataTransient('a', { output: '待保存' });
    await expect(withLiveNamedImageMoveFence(useAppStore.getState, 'owner', async () => {
      window.dispatchEvent(new Event(PROJECT_DISK_CHANGED_EVENT));
      await vi.advanceTimersByTimeAsync(2000);
      expect(save).not.toHaveBeenCalled();
      await expect(flushPendingAutoSave('p1')).resolves.toBe(false);
      return true;
    })).resolves.toBe(true);
    useAppStore.getState().updateNodeDataTransient('a', { output: '最终稿' });
    await vi.advanceTimersByTimeAsync(4000);
    expect(save).toHaveBeenCalledOnce();
    expect(useAppStore.getState().nodes[0].data.output).toBe('最终稿');
  });

  it('重叠的原图回收核验均结束才允许保存，核验失败也会恢复计时', async () => {
    useAppStore.setState({ projectExecutionContext: context });
    const save = vi.mocked(useAppStore.getState().saveCurrentProjectSilent);
    mount();
    await vi.advanceTimersByTimeAsync(0);
    vi.spyOn(fsCore, 'isTauriEnv').mockReturnValue(true);
    vi.spyOn(fsCore, 'getNativeProjectOwner').mockReturnValue('owner');
    let finish = () => {};
    vi.spyOn(fsCore, 'getProjectDataDir').mockImplementationOnce(() =>
      new Promise<string | null>((resolve) => { finish = () => resolve(null); }))
      .mockRejectedValueOnce(new Error('目录离线'));
    const node = mediaNode();
    node.data = { ...node.data, status: 'success', artifactId: 'native-media-' + crypto.randomUUID(),
      relativePath: 'generated.png', nativeRootImage: { sha256: 'a'.repeat(64), bytes: 1024 } };
    useAppStore.setState({ nodes: [] });
    const first = stageDeletedNativeGeneratedMedia(useAppStore.getState, node, () => true);
    await expect(stageDeletedNativeGeneratedMedia(useAppStore.getState, node, () => true)).resolves.toBe(false);
    expect(fsCore.getProjectDataDir).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(2000);
    expect(save).not.toHaveBeenCalled();
    await expect(flushPendingAutoSave('p1')).resolves.toBe(false);
    finish();
    await expect(first).resolves.toBe(false);
    await vi.advanceTimersByTimeAsync(4000);
    expect(save).toHaveBeenCalledOnce();
  });

  it('等待已有保存时开始移动文件，提前刷新不能误报完成', async () => {
    useAppStore.setState({ projectExecutionContext: context });
    mount();
    let finish!: (saved: boolean) => void;
    driver.waitForSaves.mockImplementationOnce(() => new Promise<boolean>((resolve) => { finish = resolve; }));
    const flushing = flushPendingAutoSave('p1');
    await vi.advanceTimersByTimeAsync(0);
    await expect(withLiveNamedImageMoveFence(useAppStore.getState, 'owner', async () => {
      finish(true);
      return flushing;
    })).resolves.toBe(false);
    await expect(flushPendingAutoSave('p1')).resolves.toBe(true);
    expect(useAppStore.getState().saveCurrentProjectSilent).not.toHaveBeenCalled();
  });

  it('分集结构更新期间暂缓自动保存，解除遮罩后仍提交迟到编辑', async () => {
    const save = vi.mocked(useAppStore.getState().saveCurrentProjectSilent);
    mount();
    useAppStore.setState({ switchingProjectName: '正在更新分集' });
    useAppStore.getState().updateNodeDataTransient('a', { output: '迟到编辑' });
    await vi.advanceTimersByTimeAsync(2000);
    expect(save).not.toHaveBeenCalled();
    await expect(flushPendingAutoSave('p1')).resolves.toBe(false);
    useAppStore.setState({ switchingProjectName: null });
    await vi.advanceTimersByTimeAsync(2000);
    expect(save).toHaveBeenCalledOnce();
  });

  it('does not sync or save during continuous pure selection and position changes', async () => {
    mount();
    await vi.advanceTimersByTimeAsync(0);
    vi.clearAllMocks();
    for (let step = 0; step < 8; step++) {
      useAppStore.setState({ nodes: [{ ...useAppStore.getState().nodes[0], selected: step % 2 === 0, position: { x: step, y: step } }] });
      await vi.advanceTimersByTimeAsync(500);
    }
    expect(driver.pending).not.toHaveBeenCalled();
    expect(driver.directory).not.toHaveBeenCalled();
    expect(driver.move).not.toHaveBeenCalled();
    expect(useAppStore.getState().saveCurrentProjectSilent).not.toHaveBeenCalled();
  });

  it('saves body edits once without rescanning unrelated group media', async () => {
    mount();
    await vi.advanceTimersByTimeAsync(0);
    vi.clearAllMocks();
    useAppStore.getState().updateNodeDataTransient('a', { output: '修改后的正文' });
    await vi.advanceTimersByTimeAsync(2000);
    expect(driver.directory).not.toHaveBeenCalled();
    expect(driver.move).not.toHaveBeenCalled();
    expect(useAppStore.getState().saveCurrentProjectSilent).toHaveBeenCalledOnce();
  });

  it.each(['selection', 'drag'])('saves a body edit within its first window despite continuous %s changes', async (change) => {
    mount();
    await vi.advanceTimersByTimeAsync(0);
    vi.clearAllMocks();
    useAppStore.getState().updateNodeDataTransient('a', { output: '尚未保存的正文' });
    for (let step = 1; step < 4; step++) {
      await vi.advanceTimersByTimeAsync(500);
      useAppStore.setState({ nodes: [{ ...useAppStore.getState().nodes[0], ...(change === 'selection'
        ? { selected: step % 2 === 0 } : { position: { x: step * 10, y: step * 20 }, dragging: true }) }] });
    }
    await vi.advanceTimersByTimeAsync(499);
    expect(useAppStore.getState().saveCurrentProjectSilent).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(useAppStore.getState().saveCurrentProjectSilent).toHaveBeenCalledOnce();
    expect(useAppStore.getState().nodes[0].data.output).toBe('尚未保存的正文');
  });

  it('merges continuous body and disk updates into the latest state at the original deadline', async () => {
    const saved: Array<{ output: string | undefined; diskWrites: number }> = [];
    let diskWrites = 0;
    vi.mocked(useAppStore.getState().saveCurrentProjectSilent).mockImplementation(async () => {
      saved.push({ output: useAppStore.getState().nodes[0].data.output, diskWrites });
      return 'p1';
    });
    mount();
    await vi.advanceTimersByTimeAsync(0);
    vi.clearAllMocks();
    for (let version = 0; version < 5; version++) {
      if (version > 0) await vi.advanceTimersByTimeAsync(400);
      useAppStore.getState().updateNodeDataTransient('a', { output: `正文版本 ${version}` });
      diskWrites++;
      window.dispatchEvent(new Event(PROJECT_DISK_CHANGED_EVENT));
    }
    await vi.advanceTimersByTimeAsync(399);
    expect(saved).toEqual([]);
    await vi.advanceTimersByTimeAsync(1);
    expect(saved).toEqual([{ output: '正文版本 4', diskWrites: 5 }]);
    expect(useAppStore.getState().saveCurrentProjectSilent).toHaveBeenCalledOnce();
  });

  it('clears the old project timer and opens a fresh window after a direct project switch', async () => {
    const saved: Array<{ projectId: string | null; output: string | undefined }> = [];
    vi.mocked(useAppStore.getState().saveCurrentProjectSilent).mockImplementation(async () => {
      const state = useAppStore.getState();
      saved.push({ projectId: state.currentProjectId, output: state.nodes[0].data.output });
      return state.currentProjectId ?? undefined;
    });
    mount();
    await vi.advanceTimersByTimeAsync(0);
    useAppStore.getState().updateNodeDataTransient('a', { output: '旧项目待保存' });
    await vi.advanceTimersByTimeAsync(500);
    useAppStore.setState({ currentProjectId: 'p2', nodes: [{ id: 'b', type: 'ai-text', position: { x: 0, y: 0 },
      data: { label: 'b', type: 'ai-text', output: '新项目原文' } }] });
    await vi.advanceTimersByTimeAsync(500);
    useAppStore.getState().updateNodeDataTransient('b', { output: '新项目改动' });
    await vi.advanceTimersByTimeAsync(1000);
    expect(saved).toEqual([]);
    await vi.advanceTimersByTimeAsync(999);
    expect(saved).toEqual([]);
    await vi.advanceTimersByTimeAsync(1);
    expect(saved).toEqual([{ projectId: 'p2', output: '新项目改动' }]);
  });

  it.each(['startup-page', 'unmount'])('cancels a pending merge window on %s', async (change) => {
    mount();
    await vi.advanceTimersByTimeAsync(0);
    vi.clearAllMocks();
    useAppStore.getState().updateNodeDataTransient('a', { output: '待保存的正文' });
    await vi.advanceTimersByTimeAsync(500);
    if (change === 'startup-page') useAppStore.setState({ currentProjectId: null });
    else { cleanup?.(); cleanup = undefined; }
    await vi.advanceTimersByTimeAsync(5000);
    expect(useAppStore.getState().saveCurrentProjectSilent).not.toHaveBeenCalled();
  });

  it('pauses after three consecutive automatic failures despite new node data and disk events', async () => {
    const toast = vi.fn();
    useAppStore.setState({ showToast: toast });
    let count = 0;
    const save = vi.mocked(useAppStore.getState().saveCurrentProjectSilent).mockImplementation(async () => {
      useAppStore.setState({ autoSaveFailure: { kind: 'unknown', reason: '临时写入失败', count: ++count,
        firstAt: 0, lastAt: Date.now(), lastNotifiedAt: 0 } });
      window.dispatchEvent(new Event(PROJECT_DISK_CHANGED_EVENT));
      return undefined;
    });
    mount();
    await vi.advanceTimersByTimeAsync(0);
    useAppStore.getState().updateNodeDataTransient('a', { output: '待重试的正文' });
    await vi.advanceTimersByTimeAsync(2000);
    expect(save).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(4999);
    useAppStore.getState().updateNodeDataTransient('a', { output: '生成进度变化' });
    window.dispatchEvent(new Event(PROJECT_DISK_CHANGED_EVENT));
    expect(save).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(1);
    expect(save).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(9999);
    useAppStore.getState().updateNodeDataTransient('a', { output: '又一次内容变化' });
    expect(save).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(1);
    expect(save).toHaveBeenCalledTimes(3);
    for (let index = 0; index < 5; index++) {
      useAppStore.getState().updateNodeDataTransient('a', { output: `暂停后新编辑 ${index}` });
      useAppStore.setState({ nodes: [{ ...useAppStore.getState().nodes[0], selected: true, position: { x: index, y: index } }] });
      window.dispatchEvent(new Event(PROJECT_DISK_CHANGED_EVENT));
      await vi.advanceTimersByTimeAsync(60_000);
    }
    expect(save).toHaveBeenCalledTimes(3);
    expect(toast).toHaveBeenCalledExactlyOnceWith('自动保存已暂停，未保存内容已保留。请修复保存问题后按 Ctrl+S 重试', 'error');
    expect(await flushPendingAutoSave('p1')).toBe(false);
  });

  it.each([
    ['quota', '浏览器存储配额已用尽'], ['disk-full', '磁盘已满'], ['load-error', '项目加载失败'],
    ['unknown', '新项目素材目录不可用或归属未能确认，原有文件已保留'],
  ] as const)('immediately pauses %s failures and retains edits until a manual save succeeds', async (kind, reason) => {
    const save = vi.mocked(useAppStore.getState().saveCurrentProjectSilent).mockImplementation(async () => {
      useAppStore.setState({ autoSaveFailure: { kind, reason, count: 39, firstAt: 0, lastAt: Date.now(), lastNotifiedAt: 0 } });
      window.dispatchEvent(new Event(PROJECT_DISK_CHANGED_EVENT));
      return undefined;
    });
    mount();
    await vi.advanceTimersByTimeAsync(0);
    useAppStore.getState().updateNodeDataTransient('a', { output: '第一次保存的正文' });
    await vi.advanceTimersByTimeAsync(2000);
    expect(save).toHaveBeenCalledOnce();
    useAppStore.getState().updateNodeDataTransient('a', { output: '手动保存期间又新增的正文' });
    window.dispatchEvent(new Event(PROJECT_DISK_CHANGED_EVENT));
    await vi.advanceTimersByTimeAsync(600_000);
    expect(save).toHaveBeenCalledOnce();
    expect(await flushPendingAutoSave('p1')).toBe(false);
    // 普通成功状态变化本身不能冒充手动保存成功。
    useAppStore.setState({ autoSaveFailure: null });
    await vi.advanceTimersByTimeAsync(10_000);
    expect(save).toHaveBeenCalledOnce();
    const saved: Array<string | undefined> = [];
    save.mockImplementation(async () => {
      saved.push(useAppStore.getState().nodes[0].data.output);
      return 'p1';
    });
    driver.manualSaveListeners.forEach((listener) => listener('other-project'));
    await vi.advanceTimersByTimeAsync(2000);
    expect(save).toHaveBeenCalledOnce();
    driver.manualSaveListeners.forEach((listener) => listener('p1'));
    await vi.advanceTimersByTimeAsync(1999);
    expect(save).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(1);
    expect(saved).toEqual(['手动保存期间又新增的正文']);
    expect(await flushPendingAutoSave('p1')).toBe(true);
  });

  it('archives a parentId change even when the group member array is unchanged', async () => {
    useAppStore.setState({ groups: [{ id: 'g', name: '镜头', nodeIds: [], color: '#888', createdAt: 0 }] });
    mount();
    await vi.advanceTimersByTimeAsync(0);
    vi.clearAllMocks();
    useAppStore.setState({ nodes: [{ ...mediaNode(), parentId: 'g' }] });
    await vi.advanceTimersByTimeAsync(2000);
    expect(useAppStore.getState().nodes[0].data.filePath).toBe('D:/data/p1/镜头/a.png');
    expect(driver.finish).toHaveBeenCalled();
    const save = vi.mocked(useAppStore.getState().saveCurrentProjectSilent);
    expect(save.mock.invocationCallOrder[0]).toBeLessThan(driver.finish.mock.invocationCallOrder[0]);
  });

  it('archives a group name change without relying on a group node data update', async () => {
    useAppStore.setState({
      nodes: [{ ...mediaNode(), parentId: 'g', data: { ...mediaNode().data, filePath: 'D:/data/p1/旧镜头/a.png' } }],
      groups: [{ id: 'g', name: '旧镜头', nodeIds: ['a'], color: '#888', createdAt: 0 }],
    });
    mount();
    await vi.advanceTimersByTimeAsync(0);
    useAppStore.setState({ groups: [{ ...useAppStore.getState().groups[0], name: '新镜头' }] });
    await vi.advanceTimersByTimeAsync(2000);
    expect(useAppStore.getState().nodes[0].data.filePath).toBe('D:/data/p1/新镜头/a.png');
  });

  it('checks initial and reopened projects without writing a clean project', async () => {
    mount();
    await vi.advanceTimersByTimeAsync(0);
    expect(driver.pending).toHaveBeenCalledWith('p1');
    driver.pending.mockClear();
    useAppStore.setState({ currentProjectId: null });
    useAppStore.setState({ currentProjectId: 'p1' });
    await vi.advanceTimersByTimeAsync(0);
    expect(driver.pending).toHaveBeenCalledWith('p1');
    expect(useAppStore.getState().saveCurrentProjectSilent).not.toHaveBeenCalled();
  });

  it('recovers a switched project after the previous project releases its IO slot', async () => {
    let release!: (moves: []) => void;
    driver.pending.mockImplementationOnce(() => new Promise<[]>((resolve) => { release = resolve; }));
    mount();
    await vi.advanceTimersByTimeAsync(0);
    expect(driver.pending).toHaveBeenCalledExactlyOnceWith('p1');
    const oldPath = 'D:/data/p2/old.png';
    const newPath = 'D:/data/p2/new.png';
    driver.pending.mockResolvedValueOnce([{ oldPath, newPath, projectId: 'p2', assetUrl: `asset://${newPath}`, relativePath: 'new.png' }]);
    vi.mocked(useAppStore.getState().saveCurrentProjectSilent).mockResolvedValue('p2');
    useAppStore.setState({ currentProjectId: 'p2', nodes: [] });
    release([]);
    await vi.advanceTimersByTimeAsync(0);
    expect(driver.pending).toHaveBeenCalledWith('p2');
    expect(driver.finish).toHaveBeenCalledWith(oldPath, newPath, 'D:/data/p2');
  });

  it('still saves disk changes when the canvas signatures are unchanged', async () => {
    mount();
    await vi.advanceTimersByTimeAsync(0);
    vi.clearAllMocks();
    window.dispatchEvent(new Event(PROJECT_DISK_CHANGED_EVENT));
    await vi.advanceTimersByTimeAsync(2000);
    expect(driver.move).not.toHaveBeenCalled();
    expect(useAppStore.getState().saveCurrentProjectSilent).toHaveBeenCalledOnce();
  });
});

describe('flushPendingAutoSave', () => {
  it('does not create a save or snapshot for a clean canvas', async () => {
    mount();
    await vi.advanceTimersByTimeAsync(0);
    vi.clearAllMocks();
    const snapshot = vi.spyOn(useAppStore.getState(), 'captureCurrentProjectSnapshot');
    expect(await flushPendingAutoSave('p1')).toBe(true);
    expect(useAppStore.getState().saveCurrentProjectSilent).not.toHaveBeenCalled();
    expect(driver.pending).not.toHaveBeenCalled();
    expect(snapshot).not.toHaveBeenCalled();
    expect(driver.waitForSaves).toHaveBeenCalledWith('p1');
  });

  it('shares one immediate commit among concurrent callers instead of waiting for the merge timer', async () => {
    mount();
    await vi.advanceTimersByTimeAsync(0);
    let finish!: (id: string) => void;
    const save = vi.mocked(useAppStore.getState().saveCurrentProjectSilent)
      .mockImplementationOnce(() => new Promise<string>((resolve) => { finish = resolve; }));
    useAppStore.getState().updateNodeDataTransient('a', { output: '全屏前的新正文' });
    const first = flushPendingAutoSave('p1');
    expect(flushPendingAutoSave('p1')).toBe(first);
    let settled = false;
    void first.then(() => { settled = true; });
    await vi.advanceTimersByTimeAsync(0);
    expect(save).toHaveBeenCalledOnce();
    expect(settled).toBe(false);
    finish('p1');
    expect(await first).toBe(true);
    await vi.advanceTimersByTimeAsync(2000);
    expect(save).toHaveBeenCalledOnce();
  });

  it.each(['merge-pending', 'already-queued'])('waits for old and newer commits when the newer state is %s', async (stage) => {
    mount();
    await vi.advanceTimersByTimeAsync(0);
    let finishOld!: (id: string) => void;
    let finishNew!: (id: string) => void;
    const oldCommit = new Promise<string>((resolve) => { finishOld = resolve; });
    const newCommit = new Promise<string>((resolve) => { finishNew = resolve; });
    const save = vi.mocked(useAppStore.getState().saveCurrentProjectSilent)
      .mockReturnValueOnce(oldCommit).mockReturnValueOnce(newCommit);
    driver.waitForSaves.mockImplementationOnce(async () => (await Promise.all([oldCommit, newCommit])).every((id) => id === 'p1'));
    useAppStore.getState().updateNodeDataTransient('a', { output: '旧正文' });
    await vi.advanceTimersByTimeAsync(2000);
    useAppStore.getState().updateNodeDataTransient('a', { output: '新正文' });
    if (stage === 'already-queued') await vi.advanceTimersByTimeAsync(2000);
    const flushing = flushPendingAutoSave('p1');
    let settled = false;
    void flushing.then(() => { settled = true; });
    await vi.advanceTimersByTimeAsync(0);
    expect(save).toHaveBeenCalledOnce();
    finishOld('p1');
    await vi.advanceTimersByTimeAsync(0);
    expect(save).toHaveBeenCalledTimes(2);
    expect(settled).toBe(false);
    finishNew('p1');
    expect(await flushing).toBe(true);
    expect(save).toHaveBeenCalledTimes(2);
  });

  it('waits for a manual save even when the automatic-save baseline is clean', async () => {
    mount();
    await vi.advanceTimersByTimeAsync(0);
    let finish!: (saved: boolean) => void;
    driver.waitForSaves.mockImplementationOnce(() => new Promise<boolean>((resolve) => { finish = resolve; }));
    const flushing = flushPendingAutoSave('p1');
    let settled = false;
    void flushing.then(() => { settled = true; });
    await vi.advanceTimersByTimeAsync(0);
    expect(settled).toBe(false);
    expect(useAppStore.getState().saveCurrentProjectSilent).not.toHaveBeenCalled();
    finish(false);
    expect(await flushing).toBe(false);
  });

  it('does not consume the failure backoff when a preview requests a flush', async () => {
    mount();
    await vi.advanceTimersByTimeAsync(0);
    const save = vi.mocked(useAppStore.getState().saveCurrentProjectSilent).mockImplementationOnce(async () => {
      useAppStore.setState({ autoSaveFailure: { kind: 'unknown', reason: '临时写入失败', count: 1,
        firstAt: Date.now(), lastAt: Date.now(), lastNotifiedAt: Date.now() } });
      return undefined;
    });
    useAppStore.getState().updateNodeDataTransient('a', { output: '保存失败的正文' });
    expect(await flushPendingAutoSave('p1')).toBe(false);
    expect(await flushPendingAutoSave('p1')).toBe(false);
    await vi.advanceTimersByTimeAsync(4999);
    expect(save).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(1);
    expect(save).toHaveBeenCalledTimes(2);
  });

  it.each(['body', 'disk'])('leaves %s changes arriving during a flush on their existing timer', async (change) => {
    mount();
    await vi.advanceTimersByTimeAsync(0);
    let finish!: (id: string) => void;
    const save = vi.mocked(useAppStore.getState().saveCurrentProjectSilent)
      .mockImplementationOnce(() => new Promise<string>((resolve) => { finish = resolve; }));
    useAppStore.getState().updateNodeDataTransient('a', { output: '刷新开始时的正文' });
    const flushing = flushPendingAutoSave('p1');
    await vi.advanceTimersByTimeAsync(0);
    if (change === 'body') useAppStore.getState().updateNodeDataTransient('a', { output: '等待时新增的正文' });
    else window.dispatchEvent(new Event(PROJECT_DISK_CHANGED_EVENT));
    finish('p1');
    expect(await flushing).toBe(false);
    await vi.advanceTimersByTimeAsync(1999);
    expect(save).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(1);
    expect(save).toHaveBeenCalledTimes(2);
  });

  it.each(['project-switch', 'unmount'])('does not approve a preview after %s during commit', async (change) => {
    mount();
    await vi.advanceTimersByTimeAsync(0);
    let finish!: (id: string) => void;
    vi.mocked(useAppStore.getState().saveCurrentProjectSilent)
      .mockImplementationOnce(() => new Promise<string>((resolve) => { finish = resolve; }));
    useAppStore.getState().updateNodeDataTransient('a', { output: '待提交正文' });
    const flushing = flushPendingAutoSave('p1');
    await vi.advanceTimersByTimeAsync(0);
    if (change === 'project-switch') useAppStore.setState({ currentProjectId: 'p2' });
    else { cleanup?.(); cleanup = undefined; }
    finish('p1');
    expect(await flushing).toBe(false);
  });

  it('preserves a dirty baseline when the same effect is replayed', async () => {
    mountAutoSave();
    const effect = driver.effects.pop()!;
    cleanup = effect() || undefined;
    await vi.advanceTimersByTimeAsync(0);
    useAppStore.getState().updateNodeDataTransient('a', { output: '重放前未保存的正文' });
    cleanup?.();
    cleanup = effect() || undefined;
    expect(await flushPendingAutoSave('p1')).toBe(true);
    expect(useAppStore.getState().saveCurrentProjectSilent).toHaveBeenCalledOnce();
  });

  it('coalesces disk events and newer data behind one in-flight automatic save', async () => {
    let finish!: (id: string) => void;
    const save = vi.mocked(useAppStore.getState().saveCurrentProjectSilent)
      .mockImplementationOnce(() => new Promise<string>((resolve) => { finish = resolve; }));
    mount();
    await vi.advanceTimersByTimeAsync(0);
    useAppStore.getState().updateNodeDataTransient('a', { output: '旧正文' });
    await vi.advanceTimersByTimeAsync(2000);
    for (let version = 0; version < 4; version++) {
      useAppStore.getState().updateNodeDataTransient('a', { output: `新正文 ${version}` });
      window.dispatchEvent(new Event(PROJECT_DISK_CHANGED_EVENT));
      await vi.advanceTimersByTimeAsync(2000);
    }
    expect(save).toHaveBeenCalledOnce();
    finish('p1');
    await vi.advanceTimersByTimeAsync(0);
    await vi.advanceTimersByTimeAsync(1999);
    expect(save).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(1);
    expect(save).toHaveBeenCalledTimes(2);
    expect(useAppStore.getState().nodes[0].data.output).toBe('新正文 3');
  });

  it.each(['none', 'body', 'disk'] as const)('does not loop on real inline-mask materialization and retains concurrent %s input', async (change) => {
    const core = await import('../../src/services/fs/core');
    const { serializeProjectRecord } = await import('../../src/services/storageService');
    const sha256 = '039058c6f2c0cb492c533b0a4d14ef77cc0f78abccced5287d84a1a2011cfb81';
    vi.spyOn(core, 'getNativeProjectOwner').mockReturnValue('native-owner');
    vi.spyOn(core, 'getProjectDataDir').mockResolvedValue('D:/data/p1');
    vi.spyOn(core, 'getAssetUrlFromPath').mockImplementation(async (path) => `asset://localhost/${path}`);
    const write = driver.invoke.mockResolvedValue({ relativePath: `media/${sha256}.png`, sha256, bytes: 3, mimeType: 'image/png' });
    useAppStore.setState({ nodes: [{ id: 'a', type: 'ai-image', position: { x: 0, y: 0 },
      data: { type: 'ai-image', label: '真实序列化遮罩', imageUrl: 'https://example.invalid/source.png', output: '原正文' } }] });
    const directoryRefreshes: unknown[] = [];
    window.addEventListener(PROJECT_DISK_CHANGED_EVENT, (event) => {
      directoryRefreshes.push((event as CustomEvent).detail);
    });
    let releaseFirst!: () => void;
    const firstGate = new Promise<void>((resolve) => { releaseFirst = resolve; });
    let completedSerializations = 0;
    let serializationFailure: { error: unknown } | undefined;
    const savedInputs: Array<{ mask: string | undefined; output: string | undefined }> = [];
    const save = vi.mocked(useAppStore.getState().saveCurrentProjectSilent).mockImplementation(async () => {
      const state = useAppStore.getState();
      savedInputs.push({ mask: state.nodes[0].data.mattingMask, output: state.nodes[0].data.output });
      // Only the native write is a fixture: serialization, notification and Hook are production code.
      try {
        await serializeProjectRecord({ id: 'p1', name: '遮罩保存', createdAt: 1, updatedAt: 2,
          nodes: state.nodes, edges: state.edges, groups: state.groups });
      } catch (error) { serializationFailure = { error }; throw error; }
      completedSerializations += 1;
      if (completedSerializations === 1) await firstGate;
      return 'p1';
    });
    mount();
    try {
      useAppStore.getState().updateNodeDataTransient('a', { mattingMask: 'data:image/png;base64,AQID' });
      await vi.advanceTimersByTimeAsync(2000);
      expect(save, 'the original merge timer must start the first save').toHaveBeenCalledOnce();
      // The real decoder yields through setTimeout(0); bounded polling must also drive that fake timer.
      await vi.waitFor(() => {
        if (serializationFailure) throw serializationFailure.error;
        expect(write, 'inline decoding and hashing must reach the native write').toHaveBeenCalledOnce();
        expect(completedSerializations, 'the first real serializer must complete before opening its gate').toBe(1);
      });
      if (change === 'body') useAppStore.getState().updateNodeDataTransient('a', { output: '在途新正文' });
      else if (change === 'disk') core.notifyProjectDiskChanged();
      releaseFirst();
      await vi.advanceTimersByTimeAsync(0);
      await vi.advanceTimersByTimeAsync(2000);
      if (change !== 'none') {
        await vi.waitFor(() => {
          if (serializationFailure) throw serializationFailure.error;
          expect(write, 'the retained concurrent input must reach a second native write').toHaveBeenCalledTimes(2);
          expect(completedSerializations, 'the second real serializer must finish').toBe(2);
        });
        await vi.advanceTimersByTimeAsync(0);
      }
      const expectedSaves = change === 'none' ? 1 : 2;
      await vi.advanceTimersByTimeAsync(60_000);
      if (serializationFailure) throw serializationFailure.error;
      expect(save).toHaveBeenCalledTimes(expectedSaves);
      expect(write).toHaveBeenCalledTimes(expectedSaves);
      expect(directoryRefreshes.filter((detail) => detail !== null)).toEqual(
        Array.from({ length: expectedSaves }, () => ({ source: 'save-materialization', projectId: 'p1' })),
      );
      expect(savedInputs.every((input) => input.mask === 'data:image/png;base64,AQID')).toBe(true);
      if (change === 'body') expect(savedInputs[1].output).toBe('在途新正文');
      expect(useAppStore.getState().nodes[0].data.mattingMask).toBe('data:image/png;base64,AQID');
    } finally { releaseFirst(); }
  });

  it('replays a failure settled without an owner and keeps its pause and dirty data across effect replays', async () => {
    let finish!: () => void;
    const save = vi.mocked(useAppStore.getState().saveCurrentProjectSilent).mockImplementationOnce(() => new Promise<undefined>((resolve) => {
      finish = () => {
        useAppStore.setState({ autoSaveFailure: { kind: 'unknown', reason: '新项目素材目录不可用或归属未能确认，原有文件已保留',
          count: 1, firstAt: 0, lastAt: Date.now(), lastNotifiedAt: 0 } });
        resolve(undefined);
      };
    }));
    mountAutoSave();
    const effect = driver.effects.pop()!;
    cleanup = effect() || undefined;
    await vi.advanceTimersByTimeAsync(0);
    useAppStore.getState().updateNodeDataTransient('a', { output: '保存开始时的正文' });
    await vi.advanceTimersByTimeAsync(2000);
    useAppStore.getState().updateNodeDataTransient('a', { output: '在途保存后新增的正文' });
    cleanup?.(); cleanup = undefined;
    finish();
    await vi.advanceTimersByTimeAsync(0);
    cleanup = effect() || undefined;
    await vi.advanceTimersByTimeAsync(600_000);
    expect(save).toHaveBeenCalledOnce();
    expect(await flushPendingAutoSave('p1')).toBe(false);
    cleanup?.();
    cleanup = effect() || undefined;
    window.dispatchEvent(new Event(PROJECT_DISK_CHANGED_EVENT));
    await vi.advanceTimersByTimeAsync(600_000);
    expect(save).toHaveBeenCalledOnce();
    useAppStore.setState({ autoSaveFailure: null });
    driver.manualSaveListeners.forEach((listener) => listener('p1'));
    expect(await flushPendingAutoSave('p1')).toBe(true);
    expect(save).toHaveBeenCalledTimes(2);
    expect(useAppStore.getState().nodes[0].data.output).toBe('在途保存后新增的正文');
  });

  it('does not carry an old project failure or pause into the next project', async () => {
    let finish!: () => void;
    const save = vi.mocked(useAppStore.getState().saveCurrentProjectSilent).mockImplementationOnce(() => new Promise<undefined>((resolve) => {
      finish = () => {
        useAppStore.setState({ autoSaveFailure: { kind: 'disk-full', reason: '旧项目写入失败', count: 1,
          firstAt: 0, lastAt: Date.now(), lastNotifiedAt: 0 } });
        resolve(undefined);
      };
    })).mockImplementation(async () => {
      useAppStore.setState({ autoSaveFailure: null });
      return useAppStore.getState().currentProjectId ?? undefined;
    });
    mount();
    await vi.advanceTimersByTimeAsync(0);
    useAppStore.getState().updateNodeDataTransient('a', { output: '旧项目正文' });
    await vi.advanceTimersByTimeAsync(2000);
    useAppStore.setState({ currentProjectId: 'p2', nodes: [{ id: 'b', type: 'ai-text', position: { x: 0, y: 0 },
      data: { label: 'b', type: 'ai-text', output: '新项目原文' } }] });
    finish();
    await vi.advanceTimersByTimeAsync(0);
    useAppStore.getState().updateNodeDataTransient('b', { output: '新项目编辑' });
    await vi.advanceTimersByTimeAsync(2000);
    expect(save).toHaveBeenCalledTimes(2);
    expect(await flushPendingAutoSave('p2')).toBe(true);
  });

  it('ignores an old in-flight automatic failure after a newer manual save succeeds', async () => {
    let finish!: () => void;
    const save = vi.mocked(useAppStore.getState().saveCurrentProjectSilent).mockImplementationOnce(() => new Promise<undefined>((resolve) => {
      finish = () => {
        useAppStore.setState({ autoSaveFailure: { kind: 'disk-full', reason: '旧自动保存的迟到失败', count: 1,
          firstAt: 0, lastAt: Date.now(), lastNotifiedAt: 0 } });
        resolve(undefined);
      };
    })).mockImplementation(async () => {
      useAppStore.setState({ autoSaveFailure: null });
      return 'p1';
    });
    mount();
    await vi.advanceTimersByTimeAsync(0);
    useAppStore.getState().updateNodeDataTransient('a', { output: '旧自动保存的正文' });
    await vi.advanceTimersByTimeAsync(2000);
    useAppStore.getState().updateNodeDataTransient('a', { output: '手动保存后又编辑的正文' });
    driver.manualSaveListeners.forEach((listener) => listener('p1'));
    finish();
    await vi.advanceTimersByTimeAsync(0);
    await vi.advanceTimersByTimeAsync(2000);
    expect(save).toHaveBeenCalledTimes(2);
    expect(useAppStore.getState().nodes[0].data.output).toBe('手动保存后又编辑的正文');
    expect(await flushPendingAutoSave('p1')).toBe(true);
  });

  it('keeps the current flush owner when an older effect cleans up later', async () => {
    mount();
    const oldCleanup = cleanup;
    mount();
    oldCleanup?.();
    expect(await flushPendingAutoSave('p1')).toBe(true);
  });

  it('fails closed without a live owner or for another project', async () => {
    expect(await flushPendingAutoSave('p1')).toBe(false);
    mount();
    expect(await flushPendingAutoSave('p2')).toBe(false);
    useAppStore.setState({ projectLoadStatus: 'loading' });
    expect(await flushPendingAutoSave('p1')).toBe(false);
    expect(useAppStore.getState().saveCurrentProjectSilent).not.toHaveBeenCalled();
  });
});
